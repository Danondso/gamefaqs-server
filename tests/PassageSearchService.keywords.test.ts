import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDatabase } from './helpers/testDb';
import type { IDatabase } from '../src/interfaces/IDatabase';
import { RetrievalService } from '../src/services/RetrievalService';
import { GameExtractionService } from '../src/services/GameExtractionService';
import { PassageSearchService } from '../src/services/PassageSearchService';
import type { EmbeddingService } from '../src/services/EmbeddingService';

// Keyword-anchored search: a query word that is rare in the corpus decides
// which passages are candidates at all.

const embedder = { embed: async () => new Float32Array(768).fill(0.1) } as unknown as EmbeddingService;
const downEmbedder = {
  embed: async () => {
    throw new Error('Embedding API error: 500');
  },
} as unknown as EmbeddingService;

const pad = (s: string, n = 12) => `${'Walk north past the gate and keep going along the road. '.repeat(n)}\n${s}\n${'Then rest at the inn before heading out again tomorrow. '.repeat(n)}`;

const WAREHOUSE = "Before you're finished in Seyda Neen you'll probably have a bunch of Moon Sugar and Skooma that Arille won't touch. Don't worry, Ajira at the Balmora Mage's Guild will happily buy it all.";
const PIPE = "Speak with Ibarnadad and loot the shop. You should buy the Journeyman's Alembic, selling off the Good Skooma Pipe from before. You will find more gear upstairs.";
const BOOK = '"Sheggorath, you are the Skooma Cat, for what is crazier than a cat on skooma?"\n"Merrunz, you are the Ja\'Khajiit, for what is more destructive than a kitten?"\n"Mafala, you are the Clan Mother."\n"Sangiin, you are the Blood Cat."';
const ILLEGAL = 'You will find a few illegal items in the game: skooma and moon sugar. Most merchants refuse to barter while you carry them, so drop them first and pick them up when you leave.';
const TRAVEL = 'To find the best locations, take the silt strider from Balmora to Ald-ruhn, where you can find a boat. Locations are listed where you find them on the map.';

describe('PassageSearchService keyword anchoring', () => {
  let db: IDatabase;
  let retrieval: RetrievalService;
  let svc: PassageSearchService;
  let chunkSeq = 0;

  const addGame = (id: string, title: string, platform: string | null = null) => {
    const now = Date.now();
    db.run(
      `INSERT INTO games (id, title, platform, completion_percentage, status, created_at, updated_at) VALUES (?, ?, ?, 0, 'not_started', ?, ?)`,
      [id, title, platform, now, now]
    );
  };
  const addGuide = (id: string, gameId: string, title: string, passages: string[]) => {
    const now = Date.now();
    const bodies = passages.map(p => pad(p));
    db.run(
      `INSERT INTO guides (id, title, content, format, file_path, game_id, created_at, updated_at) VALUES (?, ?, ?, 'txt', ?, ?, ?, ?)`,
      [id, title, bodies.join('\n\n'), `/${id}`, gameId, now, now]
    );
    bodies.forEach((body, i) => {
      db.run(
        `INSERT INTO chunks (id, guide_id, chunk_index, content, char_start, char_end, token_count, created_at) VALUES (?, ?, ?, ?, 0, 1, 1, ?)`,
        [`c${++chunkSeq}`, id, i, `Game: Morrowind\n\n${body}`, now]
      );
    });
  };
  // In the real corpus these stems occur in hundreds of thousands of passages;
  // in this tiny fixture every word would otherwise look rare.
  const COMMON = new Set(['find', 'locat', 'sell', 'get', 'buy', 'best', 'take', 'silt', 'strider', 'boat']);
  const build = (embeddingService: EmbeddingService) => {
    retrieval = new RetrievalService({ db, embeddingService });
    svc = new PassageSearchService({ db, retrievalService: retrieval, extractionService: new GameExtractionService(db, retrieval) });
    vi.spyOn(svc as any, 'corpusDf').mockImplementation(((stem: string) => (COMMON.has(stem) ? 500_000 : 3)) as any);
  };

  beforeEach(() => {
    chunkSeq = 0;
    db = createTestDatabase();
    addGame('mw', 'The Elder Scrolls III Morrowind', 'Xbox');
    addGame('mw-pc', 'The Elder Scrolls III Morrowind', 'PC');
    addGame('mw-goty', 'The Elder Scrolls III Morrowind Game of the Year Edition', 'Xbox');
    addGame('trib', 'The Elder Scrolls III Tribunal', 'PC');
    addGuide('g-official', 'mw', 'Morrowind — Bethesda', [WAREHOUSE, TRAVEL]);
    addGuide('g-walk', 'mw', 'Morrowind — tarvis', [PIPE, ILLEGAL, TRAVEL.replace('Ald-ruhn', 'Vivec')]);
    addGuide('g-books', 'mw', 'Morrowind — Stevmill', [BOOK]);
    // The same official guide filed again under the PC entry.
    addGuide('g-official-pc', 'mw-pc', 'Morrowind — Bethesda', [WAREHOUSE]);
    addGuide('g-goty', 'mw-goty', 'Morrowind GOTY — Karpah', ['Pick the level 75 lock and take the skooma and the book, then return them to Aengoth for your reward.']);
    addGuide('g-trib', 'trib', 'Tribunal — someone', ['Skooma is also sold in Mournhold if you ask around the bazaar.']);
    build(embedder);
  });

  afterEach(() => db.close());

  describe('game resolution', () => {
    it.each([
      'The Elder Scrolls III: Morrowind',
      'The Elder Scrolls III Morrowind',
      'Elder Scrolls III Morrowind',
      'Morrowind',
      'elder scrolls 3 morrowind',
    ])('resolves "%s" to the game across platforms and editions, not its expansions', name => {
      expect(svc.resolveGame(name).map(g => g.id).sort()).toEqual(['mw', 'mw-goty', 'mw-pc']);
    });
  });

  describe('searchPassages', () => {
    it('returns only passages containing the rare word, never the similar-looking ones without it', async () => {
      const out = await svc.searchPassages({ query: 'where to find skooma locations', game: 'Morrowind', topK: 5 });
      expect(out.passages.length).toBeGreaterThan(2);
      for (const p of out.passages) expect(p.excerpt.toLowerCase()).toContain('skooma');
      expect(out.passages.map(p => p.guide_id)).not.toContain('g-trib'); // other game
      expect(out.keywords.anchors).toEqual(['skooma']);
      expect(out.note).toMatch(/^Searched The Elder Scrolls III Morrowind \(3 editions\/platforms\)\. Every passage below contains "skooma"/);
    });

    it('ranks the passage holding both rare words first', async () => {
      const out = await svc.searchPassages({ query: 'who sells skooma in Balmora', game: 'Morrowind', topK: 5 });
      expect(out.passages[0].guide_id).toMatch(/^g-official/);
      expect(out.passages[0].excerpt).toContain('Ajira at the Balmora');
      expect(out.passages[0].matched_terms.sort()).toEqual(['balmora', 'skooma']);
    });

    it('puts gameplay prose above in-game book text and above a mention inside another item\'s name', async () => {
      const out = await svc.searchPassages({ query: 'skooma', game: 'Morrowind', topK: 6 });
      const order = out.passages.map(p => p.guide_id);
      const rank = (id: string) => order.findIndex(g => g.startsWith(id));
      expect(rank('g-books')).toBeGreaterThan(rank('g-official'));
      expect(rank('g-books')).toBeGreaterThan(rank('g-goty'));
      expect(order.indexOf('g-walk')).toBeGreaterThan(-1);
      // First g-walk hit is the "illegal items" passage, not the Skooma Pipe one.
      expect(out.passages.find(p => p.guide_id === 'g-walk')!.excerpt).toContain('illegal items');
    });

    it('returns the same passage once when a guide is filed under two platforms', async () => {
      const out = await svc.searchPassages({ query: 'skooma Balmora', game: 'Morrowind', topK: 6 });
      expect(out.passages.filter(p => p.excerpt.includes('Ajira at the Balmora'))).toHaveLength(1);
    });

    it('trims each passage to an excerpt around the hit and locates it in the guide', async () => {
      const out = await svc.searchPassages({ query: 'where to find skooma', game: 'Morrowind', topK: 3 });
      for (const p of out.passages) {
        expect(p.excerpt.length).toBeLessThanOrEqual(820);
        expect(p.content.length).toBeGreaterThan(p.excerpt.length);
        expect(p.excerpt).not.toMatch(/^Game: /);
        const guide = db.get<{ content: string }>('SELECT content FROM guides WHERE id = ?', [p.guide_id])!;
        expect(guide.content.slice(p.excerpt_offset!, p.excerpt_offset! + 30)).toBe(p.excerpt.slice(0, 30));
      }
    });

    it('corrects a misheard word to one the guides contain, and says so', async () => {
      const out = await svc.searchPassages({ query: 'where to find scuma', game: 'Morrowind', topK: 3 });
      expect(out.keywords.corrected).toEqual([{ from: 'scuma', to: 'skooma' }]);
      expect(out.note).toContain('No guide mentions "scuma"; searched for "skooma" instead.');
      for (const p of out.passages) expect(p.excerpt.toLowerCase()).toContain('skooma');
    });

    it('says so, and returns nothing, when no guide of the game contains the word', async () => {
      const out = await svc.searchPassages({ query: 'where to find zorblax', game: 'Morrowind', topK: 3 });
      expect(out.passages).toEqual([]);
      expect(out.keywords.not_found).toEqual(['zorblax']);
      expect(out.note).toMatch(/^No guide for The Elder Scrolls III Morrowind mentions "zorblax"\./);
    });

    it('searches on the word that exists and names the one that does not', async () => {
      const out = await svc.searchPassages({ query: 'skooma zorblax', game: 'Morrowind', topK: 3 });
      expect(out.passages.length).toBeGreaterThan(0);
      expect(out.note).toContain('mentions "zorblax"; results are for "skooma"');
    });

    it('still ranks by keywords when the embedding service is down', async () => {
      build(downEmbedder);
      const out = await svc.searchPassages({ query: 'who sells skooma in Balmora', game: 'Morrowind', topK: 3 });
      expect(out.passages[0].excerpt).toContain('Ajira at the Balmora');
    });

    it('uses ordinary retrieval when the query has no rare word', async () => {
      const retrieve = vi.spyOn(retrieval, 'retrieveWithTimings').mockResolvedValue({ citations: [], embedMs: 1, retrieveMs: 1 });
      const out = await svc.searchPassages({ query: 'where to find locations', game: 'Morrowind', topK: 3 });
      expect(retrieve).toHaveBeenCalled();
      expect(out.keywords.anchors).toEqual([]);
    });

    it('falls back to keyword ranking for an ordinary query when the embedding service is down', async () => {
      build(downEmbedder);
      const out = await svc.searchPassages({ query: 'silt strider boat', game: 'Morrowind', topK: 3 });
      expect(out.passages.length).toBeGreaterThan(0);
      expect(out.passages[0].excerpt).toContain('silt strider');
    });
  });

  describe('searchInGame', () => {
    it('finds a word across every guide of the game, with guide and offset', () => {
      const out = svc.searchInGame('Morrowind', 'skooma', 10);
      expect(out.match).toBe('all_terms');
      expect(new Set(out.hits.map(h => h.guide_id)).size).toBeGreaterThanOrEqual(4);
      for (const h of out.hits) {
        expect(h.excerpt.toLowerCase()).toContain('skooma');
        const guide = db.get<{ content: string }>('SELECT content FROM guides WHERE id = ?', [h.guide_id])!;
        expect(guide.content.slice(h.offset!, h.offset! + 25)).toBe(h.excerpt.slice(0, 25));
      }
    });

    it('puts places holding all the words first and drops the duplicate guide', () => {
      const out = svc.searchInGame('Morrowind', 'skooma Balmora', 5);
      expect(out.match).toBe('all_terms');
      expect(out.hits).toHaveLength(1);
      expect(out.hits[0].excerpt).toContain('Ajira at the Balmora');
    });

    it('reports words no guide contains', () => {
      expect(svc.searchInGame('Morrowind', 'zorblax', 5)).toMatchObject({ match: 'none', not_found: ['zorblax'], hits: [] });
      const partial = svc.searchInGame('Morrowind', 'skooma zorblax', 5);
      expect(partial.match).toBe('some_terms');
      expect(partial.not_found).toEqual(['zorblax']);
      expect(partial.hits.length).toBeGreaterThan(0);
    });
  });
});
