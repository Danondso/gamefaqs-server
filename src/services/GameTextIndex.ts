// In-memory text of one game's passages, for keyword work scoped to a game.
//
// Why not FTS5 for this: `chunks_fts MATCH ? AND <game filter>` has to walk the
// term's whole posting list and join each row back to its guide. For a common
// word ("fast": 153k passages, "level": 537k) that took 12-14 seconds, even
// though the game itself is only a few thousand passages. A game's full text
// is 5-30 MB, so loading it once and scanning it is both simpler and faster
// (tens of milliseconds), and gives exact match positions for excerpts.
//
// Also owns the stemmer: query words are reduced with the same Porter
// tokenizer the FTS index uses, by running them through a scratch FTS5 table,
// so "sells" and "locations" match what the corpus stores ("sell", "locat").

import SqliteDatabase from 'better-sqlite3';
import type { IDatabase } from '../interfaces/IDatabase';
import { stemRegex } from './textMatch';

export interface GamePassage {
  rowid: number;
  chunkId: string;
  guideId: string;
  chunkIndex: number;
  content: string;
  /** Lower-cased content, for matching. */
  lower: string;
}

interface CacheEntry {
  passages: GamePassage[];
  bytes: number;
  at: number;
  /** Distinct words of the game's text with their passage counts; built on demand. */
  vocabulary?: Map<string, number>;
}

const CACHE_TTL_MS = 10 * 60_000;
// Total text kept across cached games. The largest game is ~30 MB of text
// (twice that in memory with the lower-cased copy).
const CACHE_MAX_BYTES = 160 * 1024 * 1024;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export class GameTextIndex {
  private readonly cache = new Map<string, CacheEntry>();
  private stemDb: SqliteDatabase.Database | null = null;
  private readonly stemCache = new Map<string, string>();

  constructor(private readonly db: IDatabase) {}

  /** Every passage of the given games, in guide order. Cached per game. */
  passages(gameIds: string[]): GamePassage[] {
    const out: GamePassage[] = [];
    for (const gameId of gameIds) {
      for (const p of this.load(gameId)) out.push(p);
    }
    return out;
  }

  /** Porter stem of each word, exactly as the FTS index would store it. */
  stems(words: string[]): string[] {
    const missing = words.filter(w => !this.stemCache.has(w));
    if (missing.length > 0) {
      if (!this.stemDb) {
        this.stemDb = new SqliteDatabase(':memory:');
        this.stemDb.exec(
          `CREATE VIRTUAL TABLE s USING fts5(t, tokenize='porter unicode61');
           CREATE VIRTUAL TABLE sv USING fts5vocab(s, 'instance');`
        );
      }
      const insert = this.stemDb.prepare('INSERT INTO s(rowid, t) VALUES (?, ?)');
      const read = this.stemDb.prepare('SELECT term FROM sv WHERE doc = ? ORDER BY "offset" LIMIT 1');
      this.stemDb.exec('DELETE FROM s');
      missing.forEach((word, i) => {
        insert.run(i + 1, word);
        const row = read.get(i + 1) as { term: string } | undefined;
        this.stemCache.set(word, row?.term ?? word.toLowerCase());
      });
      if (this.stemCache.size > 5000) this.stemCache.clear();
    }
    return words.map(w => this.stemCache.get(w) ?? w.toLowerCase());
  }

  /**
   * BM25 over the games' passages for the given query words (OR semantics),
   * best first. Stands in for a game-scoped FTS query.
   */
  bm25(gameIds: string[], words: string[], limit: number): Array<{ chunk_id: string; rank: number }> {
    const passages = this.passages(gameIds);
    if (passages.length === 0 || words.length === 0) return [];
    const stems = Array.from(new Set(this.stems(words)));
    const avgLen = passages.reduce((sum, p) => sum + p.content.length, 0) / passages.length;
    const scores = new Float64Array(passages.length);
    for (const stem of stems) {
      const re = stemRegex(stem);
      const tf = new Uint16Array(passages.length);
      let df = 0;
      for (let i = 0; i < passages.length; i++) {
        const n = passages[i].lower.match(re)?.length ?? 0;
        if (n > 0) {
          tf[i] = Math.min(n, 65535);
          df++;
        }
      }
      if (df === 0) continue;
      const idf = Math.log(1 + (passages.length - df + 0.5) / (df + 0.5));
      for (let i = 0; i < passages.length; i++) {
        if (tf[i] === 0) continue;
        const norm = 1 - BM25_B + BM25_B * (passages[i].content.length / avgLen);
        scores[i] += (idf * tf[i] * (BM25_K1 + 1)) / (tf[i] + BM25_K1 * norm);
      }
    }
    const ranked: Array<{ i: number; s: number }> = [];
    for (let i = 0; i < passages.length; i++) if (scores[i] > 0) ranked.push({ i, s: scores[i] });
    ranked.sort((a, b) => b.s - a.s);
    // `rank` follows the FTS5 convention: more negative is better.
    return ranked.slice(0, limit).map(r => ({ chunk_id: passages[r.i].chunkId, rank: -r.s }));
  }

  /**
   * Every distinct word (4+ letters) used in the games' guides, with the
   * number of passages it occurs in. Used to correct a misheard query word
   * against words these guides actually contain.
   */
  vocabulary(gameIds: string[]): Map<string, number> {
    const merged = new Map<string, number>();
    for (const gameId of gameIds) {
      this.load(gameId);
      const entry = this.cache.get(gameId)!;
      if (!entry.vocabulary) {
        const vocab = new Map<string, number>();
        for (const p of entry.passages) {
          for (const word of new Set(p.lower.match(/[a-z]{4,20}/g) ?? [])) {
            vocab.set(word, (vocab.get(word) ?? 0) + 1);
          }
        }
        entry.vocabulary = vocab;
      }
      for (const [word, n] of entry.vocabulary) merged.set(word, (merged.get(word) ?? 0) + n);
    }
    return merged;
  }

  private load(gameId: string): GamePassage[] {
    const cached = this.cache.get(gameId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      // Refresh recency (Map keeps insertion order; re-insert moves it last).
      this.cache.delete(gameId);
      this.cache.set(gameId, cached);
      return cached.passages;
    }
    const rows = this.db.query<{ rid: number; id: string; guide_id: string; chunk_index: number; content: string }>(
      `SELECT c.rowid AS rid, c.id, c.guide_id, c.chunk_index, c.content
       FROM chunks c JOIN guides g ON g.id = c.guide_id
       WHERE g.game_id = ?
       ORDER BY c.guide_id, c.chunk_index`,
      [gameId]
    );
    let bytes = 0;
    const passages = rows.map(r => {
      bytes += r.content.length * 2;
      return {
        rowid: r.rid,
        chunkId: r.id,
        guideId: r.guide_id,
        chunkIndex: r.chunk_index,
        content: r.content,
        lower: r.content.toLowerCase(),
      };
    });
    this.cache.set(gameId, { passages, bytes, at: Date.now() });
    this.evict();
    return passages;
  }

  private evict(): void {
    let total = 0;
    for (const e of this.cache.values()) total += e.bytes;
    for (const [key, e] of this.cache) {
      if (total <= CACHE_MAX_BYTES || this.cache.size <= 1) break;
      this.cache.delete(key);
      total -= e.bytes;
    }
  }
}
