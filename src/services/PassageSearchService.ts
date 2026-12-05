// Retrieval surface for agent clients (the MCP server, and POST
// /api/guides/passages): returns ranked guide passages in full and leaves the
// reasoning to the caller. No synthesis model, and no refusal gate — when the
// game cannot be resolved the search runs across the whole archive and says so.
//
// Game resolution order:
//   1. caller-supplied `game` (an id, or a title resolved via findGames)
//   2. GameExtractionService on the query text
//   3. no game filter (scope = all games)

import { performance } from 'perf_hooks';
import type { IDatabase } from '../interfaces/IDatabase';
import {
  RetrievalService,
  extractGameMatchTokens,
  numeralAliasVariants,
  type Citation,
  type RetrievalFilters,
} from './RetrievalService';
import type { GameExtractionService } from './GameExtractionService';

export interface GameMatch {
  id: string;
  title: string;
  platform: string | null;
  guide_count: number;
}

export interface Passage {
  guide_id: string;
  guide_title: string;
  game_id: string | null;
  game_title: string | null;
  chunk_index: number;
  /** Character offset of this passage in the guide's content, for read_guide.
   *  Null when the passage text could not be located in the guide. */
  offset: number | null;
  content: string;
  score: number;
}

export type PassageScope =
  | { kind: 'game'; source: 'caller' | 'query'; games: GameMatch[] }
  | { kind: 'all_games'; reason: string };

export interface PassageSearchResult {
  passages: Passage[];
  scope: PassageScope;
  timing_ms: { embed: number; retrieve: number; total: number };
}

export interface GuideSearchHit {
  /** Character offset of the start of the excerpt — pass to read_guide. */
  offset: number;
  line: number;
  excerpt: string;
}

export interface GuideSearchResult {
  guide_id: string;
  guide_title: string;
  total_length: number;
  match: 'phrase' | 'all_terms' | 'any_term' | 'none';
  total_hits: number;
  hits: GuideSearchHit[];
}

export class GameNotFoundError extends Error {
  readonly code = 'GAME_NOT_FOUND';
  readonly statusCode = 404;
  constructor(public readonly game: string) {
    super(`No game matches "${game}"`);
  }
}

export interface PassageSearchDeps {
  db: IDatabase;
  retrievalService: RetrievalService;
  extractionService: GameExtractionService;
}

const MAX_SCOPE_GAMES = 10;
const CHUNK_HEADER_RE = /^Game: [^\n]*\n\n/;
const LOCATE_PROBE_CHARS = 60;
const SEARCH_WINDOW_LINES = 6;
const EXCERPT_LINES_BEFORE = 2;
const EXCERPT_LINES_AFTER = 8;

export class PassageSearchService {
  private readonly db: IDatabase;
  private readonly retrieval: RetrievalService;
  private readonly extraction: GameExtractionService;

  constructor(deps: PassageSearchDeps) {
    this.db = deps.db;
    this.retrieval = deps.retrievalService;
    this.extraction = deps.extractionService;
  }

  /**
   * Find games by (partial) title. Handles numeral aliases ("final fantasy 7"
   * → "Final Fantasy VII") and abbreviations through the same games_fts
   * matcher the extraction layer uses, then widens to an all-tokens title
   * match. Exact-title hits rank first, then by number of guides.
   */
  findGames(query: string, limit = 15): GameMatch[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const ids = new Set<string>();

    // "ff7" / "mgs2": split a letters-then-digits token so the abbreviation
    // expander (which needs the numeral as its own token) can see it.
    const split = trimmed.replace(/(\p{L})(\d)/gu, '$1 $2');
    for (const form of new Set([trimmed, split])) {
      for (const id of this.retrieval.matchGamesForLayer1(form).ids) ids.add(id);
    }

    const tokens = extractGameMatchTokens(trimmed);
    // Every token must appear in the title. Whole-token matching runs first;
    // only when it finds nothing is the last token treated as a prefix, so a
    // partially typed title ("chrono trig") still matches without "vii"
    // dragging in "VIII".
    let titleHits = 0;
    for (const prefixLast of [false, true]) {
      if (titleHits > 0 || tokens.length === 0) break;
      for (const variant of numeralAliasVariants(tokens)) {
        const match = variant
          .map((t, i) => (prefixLast && i === variant.length - 1 ? `"${t}"*` : `"${t}"`))
          .join(' AND ');
        try {
          const rows = this.db.query<{ game_id: string }>(
            `SELECT game_id FROM games_fts WHERE games_fts MATCH ? LIMIT 200`,
            [match]
          );
          for (const r of rows) ids.add(r.game_id);
          titleHits += rows.length;
        } catch {
          // Malformed FTS input — fall through to whatever else matched.
        }
      }
    }

    const games = this.loadGames(Array.from(ids));
    const wanted = new Set(numeralAliasVariants(tokens).map(v => v.join(' ')));
    const isExact = (g: GameMatch): boolean => wanted.has(extractGameMatchTokens(g.title).join(' '));
    games.sort((a, b) => {
      const exact = Number(isExact(b)) - Number(isExact(a));
      if (exact !== 0) return exact;
      if (b.guide_count !== a.guide_count) return b.guide_count - a.guide_count;
      return a.title.length - b.title.length;
    });
    return games.slice(0, limit);
  }

  /**
   * Resolve a caller-supplied game reference to the game rows to search.
   * An exact id wins; otherwise the reference is treated as a title. Every
   * exact-title row is returned (the same game is often catalogued once per
   * platform); when nothing matches exactly, the best partial match is used.
   */
  resolveGame(game: string): GameMatch[] {
    const ref = game.trim();
    if (!ref) throw new GameNotFoundError(game);
    const byId = this.loadGames([ref]);
    if (byId.length > 0) return byId;

    const candidates = this.findGames(ref, 50);
    if (candidates.length === 0) throw new GameNotFoundError(game);
    const wanted = new Set(numeralAliasVariants(extractGameMatchTokens(ref)).map(v => v.join(' ')));
    const exact = candidates.filter(g => wanted.has(extractGameMatchTokens(g.title).join(' ')));
    return (exact.length > 0 ? exact : [candidates[0]]).slice(0, MAX_SCOPE_GAMES);
  }

  async searchPassages(opts: { query: string; game?: string; topK: number }): Promise<PassageSearchResult> {
    const startedAt = performance.now();
    const query = opts.query.trim();
    let scope: PassageScope;

    if (opts.game && opts.game.trim()) {
      scope = { kind: 'game', source: 'caller', games: this.resolveGame(opts.game) };
    } else {
      const extraction = this.extraction.extract(query);
      const ids = extraction.status === 'confident'
        ? [extraction.gameId]
        : extraction.status === 'ambiguous'
          ? extraction.gameIds
          : [];
      const games = this.loadGames(ids);
      scope = games.length > 0
        ? { kind: 'game', source: 'query', games }
        : { kind: 'all_games', reason: extraction.reason };
    }

    let embedMs = 0;
    let retrieveMs = 0;
    const run = async (filters: RetrievalFilters): Promise<Citation[]> => {
      const r = await this.retrieval.retrieveWithTimings(query, filters, opts.topK);
      embedMs += r.embedMs;
      retrieveMs += r.retrieveMs;
      return r.citations;
    };

    let citations: Citation[];
    if (scope.kind === 'game') {
      const ids = scope.games.map(g => g.id);
      citations = await run(ids.length === 1 ? { gameId: ids[0] } : { gameIds: ids });
      if (citations.length === 0) {
        // The resolved row may be a catalogue entry whose guides sit under
        // platform-variant siblings ("Final Fantasy VII (PS1)").
        const seen = new Set(ids);
        const siblings = ids
          .flatMap(id => this.retrieval.findGameIdVariants(id))
          .filter(id => !seen.has(id) && !!seen.add(id));
        if (siblings.length > 0) {
          citations = await run({ gameIds: siblings });
          if (citations.length > 0) {
            scope = { ...scope, games: [...scope.games, ...this.loadGames(siblings)].slice(0, MAX_SCOPE_GAMES) };
          }
        }
      }
    } else {
      citations = await run({});
    }

    return {
      passages: citations.map(c => ({
        guide_id: c.guide_id,
        guide_title: c.guide_title,
        game_id: c.game_id,
        game_title: c.game_title,
        chunk_index: c.chunk_index,
        offset: this.locateInGuide(c.guide_id, c.content),
        content: c.content,
        score: c.score,
      })),
      scope,
      timing_ms: {
        embed: Math.round(embedMs),
        retrieve: Math.round(retrieveMs),
        total: Math.round(performance.now() - startedAt),
      },
    };
  }

  /**
   * Find where a query occurs inside one guide. Tries, in order: the exact
   * phrase; every term within a few consecutive lines; any term (ranked by how
   * many distinct terms the window holds). Returns excerpts with offsets
   * usable by read_guide. Null when the guide does not exist.
   */
  searchInGuide(guideId: string, query: string, maxHits = 8): GuideSearchResult | null {
    const guide = this.db.get<{ id: string; title: string; content: string }>(
      `SELECT id, title, content FROM guides WHERE id = ?`,
      [guideId]
    );
    if (!guide) return null;

    const content = guide.content;
    const lines = content.split('\n');
    const lineStarts: number[] = new Array(lines.length);
    for (let i = 0, pos = 0; i < lines.length; i++) {
      lineStarts[i] = pos;
      pos += lines[i].length + 1;
    }
    const lower = lines.map(l => l.toLowerCase());
    const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
    const terms = Array.from(new Set(phrase.split(/[^\p{L}\p{N}'+-]+/u).filter(t => t.length > 1)));

    const empty: GuideSearchResult = {
      guide_id: guide.id,
      guide_title: guide.title,
      total_length: content.length,
      match: 'none',
      total_hits: 0,
      hits: [],
    };
    if (!phrase) return empty;

    let match: GuideSearchResult['match'] = 'phrase';
    let hitLines: number[] = [];

    // 1. Exact phrase (whitespace-insensitive within a line).
    for (let i = 0; i < lower.length; i++) {
      if (lower[i].replace(/\s+/g, ' ').includes(phrase)) hitLines.push(i);
    }

    // 2. Every term within a short window of lines.
    // 3. Any term, best windows first.
    if (hitLines.length === 0 && terms.length > 0) {
      const scored: Array<{ line: number; n: number }> = [];
      for (let i = 0; i < lower.length; i++) {
        if (!terms.some(t => lower[i].includes(t))) continue;
        const window = lower.slice(i, i + SEARCH_WINDOW_LINES).join('\n');
        scored.push({ line: i, n: terms.filter(t => window.includes(t)).length });
      }
      const all = scored.filter(s => s.n === terms.length);
      if (all.length > 0) {
        match = 'all_terms';
        hitLines = all.map(s => s.line);
      } else if (scored.length > 0) {
        match = 'any_term';
        const best = Math.max(...scored.map(s => s.n));
        hitLines = scored.filter(s => s.n === best).map(s => s.line);
      }
    }
    if (hitLines.length === 0) return empty;

    // Collapse hits whose excerpts would overlap, so one dense section of the
    // guide yields one excerpt instead of eight near-identical ones.
    const distinct: number[] = [];
    for (const line of hitLines) {
      if (distinct.length === 0 || line - distinct[distinct.length - 1] > EXCERPT_LINES_AFTER) distinct.push(line);
    }

    return {
      guide_id: guide.id,
      guide_title: guide.title,
      total_length: content.length,
      match,
      total_hits: distinct.length,
      hits: distinct.slice(0, maxHits).map(line => {
        const from = Math.max(0, line - EXCERPT_LINES_BEFORE);
        const to = Math.min(lines.length, line + EXCERPT_LINES_AFTER + 1);
        return {
          offset: lineStarts[from],
          line: line + 1,
          excerpt: lines.slice(from, to).join('\n').replace(/\r/g, ''),
        };
      }),
    };
  }

  // Chunk text is a verbatim slice of the guide behind a "Game: …" header the
  // indexer prepends, so the passage is located by searching for its opening
  // characters. (chunks.char_start is not used: it does not line up with
  // guides.content on the live corpus.)
  private locateInGuide(guideId: string, chunkContent: string): number | null {
    const body = chunkContent.replace(CHUNK_HEADER_RE, '');
    const probe = body.slice(0, LOCATE_PROBE_CHARS);
    if (probe.trim().length < 8) return null;
    const row = this.db.get<{ pos: number }>(
      `SELECT instr(content, ?) AS pos FROM guides WHERE id = ?`,
      [probe, guideId]
    );
    return row && row.pos > 0 ? row.pos - 1 : null;
  }

  private loadGames(ids: string[]): GameMatch[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.query<GameMatch>(
      `SELECT g.id, g.title, g.platform,
              (SELECT COUNT(*) FROM guides WHERE guides.game_id = g.id) AS guide_count
       FROM games g WHERE g.id IN (${placeholders})`,
      ids
    );
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }
}
