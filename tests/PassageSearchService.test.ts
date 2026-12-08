import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDatabase } from './helpers/testDb';
import type { IDatabase } from '../src/interfaces/IDatabase';
import { RetrievalService, type Citation, type RetrievalFilters } from '../src/services/RetrievalService';
import { GameExtractionService } from '../src/services/GameExtractionService';
import { PassageSearchService, GameNotFoundError } from '../src/services/PassageSearchService';
import type { EmbeddingService } from '../src/services/EmbeddingService';

const mockEmbedder = {
  embed: async (_text: string) => new Float32Array(8).fill(0.1),
} as unknown as EmbeddingService;

const GUIDE_TEXT = [
  'Final Fantasy VII walkthrough',
  '',
  'Table of contents',
  '1. Midgar',
  '2. Kalm',
  '',
  '== 1. Midgar ==',
  'Cloud starts the game with the Buster Sword equipped.',
  'Head north from the train platform.',
  '',
  '== 2. Kalm ==',
  'In Kalm, Cloud tells the story of Nibelheim.',
  'Buy a Mythril Saber here; it beats the',
  'starting sword by a wide margin.',
  '',
].join('\r\n');

function citation(overrides: Partial<Citation>): Citation {
  return {
    guide_id: 'g-ff7',
    guide_title: 'Final Fantasy VII — Tester',
    game_id: 'ff7',
    game_title: 'Final Fantasy VII',
    chunk_id: 'c1',
    chunk_index: 3,
    gamefaqs_id: null,
    content: 'Game: Final Fantasy VII\n\nCloud starts the game with the Buster Sword equipped.\r\nHead north',
    excerpt: 'Cloud starts',
    score: 0.03,
    ...overrides,
  };
}

describe('PassageSearchService', () => {
  let db: IDatabase;
  let retrieval: RetrievalService;
  let svc: PassageSearchService;

  const addGame = (id: string, title: string, platform: string | null = null) => {
    const now = Date.now();
    db.run(
      `INSERT INTO games (id, title, platform, completion_percentage, status, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'not_started', ?, ?)`,
      [id, title, platform, now, now]
    );
  };
  const addGuide = (id: string, gameId: string, title: string, content: string) => {
    const now = Date.now();
    db.run(
      `INSERT INTO guides (id, title, content, format, file_path, game_id, created_at, updated_at)
       VALUES (?, ?, ?, 'txt', ?, ?, ?, ?)`,
      [id, title, content, `/tmp/${id}.txt`, gameId, now, now]
    );
  };

  beforeEach(() => {
    db = createTestDatabase();
    retrieval = new RetrievalService({ db, embeddingService: mockEmbedder });
    svc = new PassageSearchService({
      db,
      retrievalService: retrieval,
      extractionService: new GameExtractionService(db, retrieval),
    });
    addGame('ff7', 'Final Fantasy VII');
    addGame('ff7-pc', 'Final Fantasy VII', 'PC');
    addGame('ff8', 'Final Fantasy VIII');
    addGame('cc', 'Crisis Core Final Fantasy VII', 'PSP');
    addGame('ct', 'Chrono Trigger', 'SNES');
    addGuide('g-ff7', 'ff7', 'Final Fantasy VII — Tester', GUIDE_TEXT);
    addGuide('g-ff7b', 'ff7', 'Final Fantasy VII — Other', 'short guide');
    addGuide('g-ct', 'ct', 'Chrono Trigger — Tester', 'Lavos is the final boss.');
  });

  afterEach(() => db.close());

  describe('findGames', () => {
    it('matches Arabic numerals against Roman-numeral titles, exact titles first', () => {
      const games = svc.findGames('final fantasy 7');
      expect(games.map(g => g.id).slice(0, 2).sort()).toEqual(['ff7', 'ff7-pc']);
      expect(games.map(g => g.id)).toContain('cc');
      expect(games.map(g => g.id)).not.toContain('ff8');
    });

    it('ranks the row with more guides first among exact matches and reports counts', () => {
      const games = svc.findGames('Final Fantasy VII');
      expect(games[0]).toMatchObject({ id: 'ff7', guide_count: 2, platform: null });
      expect(games[1]).toMatchObject({ id: 'ff7-pc', guide_count: 0, platform: 'PC' });
    });

    it('expands a glued abbreviation and numeral ("ff7")', () => {
      expect(svc.findGames('ff7').map(g => g.id).sort()).toEqual(['ff7', 'ff7-pc']);
    });

    it('expands an abbreviation glued to a Roman numeral ("ffvii", "FFVIII")', () => {
      expect(svc.findGames('ffvii').map(g => g.id).sort()).toEqual(['ff7', 'ff7-pc']);
      expect(svc.findGames('FFVIII').map(g => g.id)).toEqual(['ff8']);
      // An ordinary word that merely ends in numeral-like letters is untouched.
      expect(svc.findGames('remix')).toEqual([]);
    });

    it('matches a partially typed title', () => {
      expect(svc.findGames('chrono trig').map(g => g.id)).toEqual(['ct']);
    });

    it('returns nothing for an unknown title or empty query', () => {
      expect(svc.findGames('zzzz nonexistent')).toEqual([]);
      expect(svc.findGames('   ')).toEqual([]);
    });
  });

  describe('resolveGame', () => {
    it('resolves an id to exactly that game', () => {
      expect(svc.resolveGame('ff7-pc').map(g => g.id)).toEqual(['ff7-pc']);
    });

    it('resolves a title to every platform row with that exact title, excluding spinoffs', () => {
      expect(svc.resolveGame('final fantasy 7').map(g => g.id).sort()).toEqual(['ff7', 'ff7-pc']);
    });

    it('falls back to the best partial match', () => {
      expect(svc.resolveGame('crisis core').map(g => g.id)).toEqual(['cc']);
    });

    it('throws GameNotFoundError for an unknown game', () => {
      expect(() => svc.resolveGame('zzzz nonexistent')).toThrow(GameNotFoundError);
    });
  });

  describe('searchPassages', () => {
    let calls: RetrievalFilters[];
    const stubRetrieval = (byCall: (filters: RetrievalFilters) => Citation[]) => {
      calls = [];
      vi.spyOn(retrieval, 'retrieveWithTimings').mockImplementation(async (_q, filters) => {
        calls.push(filters);
        return { citations: byCall(filters), embedMs: 1, retrieveMs: 2 };
      });
    };

    it('scopes to the caller-supplied game and returns full passages with a guide offset', async () => {
      stubRetrieval(() => [citation({})]);
      const out = await svc.searchPassages({ query: 'starting weapon', game: 'Final Fantasy 7', topK: 5 });

      expect(calls).toEqual([{ gameIds: expect.arrayContaining(['ff7', 'ff7-pc']) }]);
      expect(out.scope).toMatchObject({ kind: 'game', source: 'caller' });
      expect(out.passages).toHaveLength(1);
      expect(out.passages[0].content).toContain('Buster Sword');
      expect(out.passages[0].offset).toBe(GUIDE_TEXT.indexOf('Cloud starts the game'));
    });

    it('uses a single gameId filter when the game resolves to one row', async () => {
      stubRetrieval(() => []);
      await svc.searchPassages({ query: 'lavos', game: 'ct', topK: 5 });
      expect(calls[0]).toEqual({ gameId: 'ct' });
    });

    it('recognises the game from the query when none is supplied', async () => {
      stubRetrieval(() => [citation({ guide_id: 'g-ct', game_id: 'ct', content: 'Lavos is the final boss.' })]);
      const out = await svc.searchPassages({ query: 'How do I beat Lavos in Chrono Trigger?', topK: 5 });
      expect(calls[0]).toEqual({ gameId: 'ct' });
      expect(out.scope).toMatchObject({ kind: 'game', source: 'query', games: [{ id: 'ct' }] });
    });

    it('searches all games instead of refusing when no game can be recognised', async () => {
      stubRetrieval(() => [citation({})]);
      const out = await svc.searchPassages({ query: 'How do I beat the second boss?', topK: 5 });
      expect(calls).toEqual([{}]);
      expect(out.scope.kind).toBe('all_games');
      expect(out.passages).toHaveLength(1);
    });

    it('retries platform-variant siblings when the resolved game has no passages', async () => {
      addGame('ff7-ps', 'Final Fantasy VII (PS1)');
      stubRetrieval(filters => (filters.gameIds?.includes('ff7-ps') ? [citation({ game_id: 'ff7-ps' })] : []));
      const out = await svc.searchPassages({ query: 'starting weapon', game: 'ff7-pc', topK: 5 });
      expect(calls).toHaveLength(2);
      expect(out.passages).toHaveLength(1);
      expect(out.scope.kind === 'game' && out.scope.games.map(g => g.id)).toContain('ff7-ps');
    });

    it('throws GameNotFoundError for an unknown caller-supplied game', async () => {
      stubRetrieval(() => []);
      await expect(svc.searchPassages({ query: 'x', game: 'zzzz nonexistent', topK: 5 })).rejects.toThrow(GameNotFoundError);
      expect(calls).toHaveLength(0);
    });

    it('reports a null offset when the passage text is not in the guide', async () => {
      stubRetrieval(() => [citation({ content: 'Game: Final Fantasy VII\n\ntext that is not in the guide at all' })]);
      const out = await svc.searchPassages({ query: 'x', game: 'ff7', topK: 5 });
      expect(out.passages[0].offset).toBeNull();
    });
  });

  describe('searchInGuide', () => {
    it('finds an exact phrase case-insensitively and returns an offset into the guide', () => {
      const out = svc.searchInGuide('g-ff7', 'buster sword')!;
      expect(out.match).toBe('phrase');
      expect(out.total_hits).toBe(1);
      expect(out.hits[0].excerpt).toContain('Buster Sword equipped');
      // The excerpt starts two lines before the hit; the offset points there.
      expect(GUIDE_TEXT.slice(out.hits[0].offset)).toMatch(/^\r?\n== 1\. Midgar ==/);
      expect(out.hits[0].excerpt).not.toContain('\r');
    });

    it('falls back to all terms within a few lines when the phrase is absent', () => {
      const out = svc.searchInGuide('g-ff7', 'mythril starting sword')!;
      expect(out.match).toBe('all_terms');
      expect(out.hits[0].excerpt).toContain('Mythril Saber');
    });

    it('falls back to any term when no place holds all of them', () => {
      const out = svc.searchInGuide('g-ff7', 'nibelheim chocobo')!;
      expect(out.match).toBe('any_term');
      expect(out.hits[0].excerpt).toContain('Nibelheim');
    });

    it('reports no match without hits', () => {
      const out = svc.searchInGuide('g-ff7', 'sephiroth')!;
      expect(out).toMatchObject({ match: 'none', total_hits: 0, hits: [] });
    });

    it('merges adjacent hits into one excerpt and honours the limit', () => {
      const out = svc.searchInGuide('g-ff7', 'cloud', 1)!;
      // "Cloud" is on two lines four apart (one excerpt) — both inside the
      // first excerpt's window — so they collapse to a single place.
      expect(out.total_hits).toBe(1);
      expect(out.hits).toHaveLength(1);
    });

    it('returns null for an unknown guide', () => {
      expect(svc.searchInGuide('nope', 'x')).toBeNull();
    });
  });
});
