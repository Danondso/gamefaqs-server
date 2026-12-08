import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createTestApp, TestAppResult } from '../../helpers/testApp';
import {
  GameNotFoundError,
  type PassageSearchService,
  type PassageSearchResult,
} from '../../../src/services/PassageSearchService';

// POST /api/guides/passages, GET /api/guides/:id/search, GET /api/games/find —
// the retrieval surface the MCP server proxies to in remote mode.
describe('passage search routes', () => {
  let testApp: TestAppResult;
  afterEach(() => testApp.cleanup());

  const canned: PassageSearchResult = {
    passages: [
      {
        guide_id: 'guide-1',
        guide_title: 'Diablo II — Sashanan',
        game_id: 'game-1',
        game_title: 'Diablo II',
        chunk_index: 7,
        offset: 1234,
        content: 'FULL PASSAGE BODY about Wirt\'s Leg',
        score: 0.04,
      },
    ],
    scope: { kind: 'game', source: 'caller', games: [{ id: 'game-1', title: 'Diablo II', platform: 'PC', guide_count: 3 }] },
    timing_ms: { embed: 1, retrieve: 2, total: 3 },
  };

  function appWith(stub: Partial<PassageSearchService>) {
    testApp = createTestApp({ passageService: stub as PassageSearchService });
    return testApp.app;
  }

  describe('POST /api/guides/passages', () => {
    it('returns full passage content and passes query, game and top_k through', async () => {
      let seen: unknown;
      const app = appWith({
        searchPassages: async opts => {
          seen = opts;
          return canned;
        },
      });
      const res = await request(app).post('/api/guides/passages').send({ query: 'cow level', game: 'Diablo 2', top_k: 12 });
      expect(res.status).toBe(200);
      expect(seen).toEqual({ query: 'cow level', game: 'Diablo 2', topK: 12 });
      expect(res.body.passages[0].content).toContain("Wirt's Leg");
      expect(res.body.passages[0].offset).toBe(1234);
      expect(res.body.scope.kind).toBe('game');
    });

    it('defaults top_k to 10', async () => {
      let topK = 0;
      const app = appWith({
        searchPassages: async opts => {
          topK = opts.topK;
          return canned;
        },
      });
      await request(app).post('/api/guides/passages').send({ query: 'cow level' });
      expect(topK).toBe(10);
    });

    it.each([
      [{}, /query is required/],
      [{ query: '   ' }, /query is required/],
      [{ query: 'x', game: 5 }, /game must be a string/],
      [{ query: 'x', top_k: 21 }, /top_k/],
      [{ query: 'x', top_k: 1.5 }, /top_k/],
      [{ query: 'x'.repeat(1001) }, /1000 characters/],
    ])('rejects invalid body %j', async (body, message) => {
      const app = appWith({ searchPassages: async () => canned });
      const res = await request(app).post('/api/guides/passages').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(message);
    });

    it('returns 404 with suggestions for an unknown game', async () => {
      const app = appWith({
        searchPassages: async () => {
          throw new GameNotFoundError('Diabloo 2');
        },
        findGames: () => [{ id: 'game-1', title: 'Diablo II', platform: 'PC', guide_count: 3 }],
      });
      const res = await request(app).post('/api/guides/passages').send({ query: 'cow level', game: 'Diabloo 2' });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('GAME_NOT_FOUND');
      expect(res.body.suggestions[0].title).toBe('Diablo II');
    });

    it('returns 503 when the embedding service is down', async () => {
      const app = appWith({
        searchPassages: async () => {
          throw new Error('Embedding API error: 500 Internal Server Error');
        },
      });
      const res = await request(app).post('/api/guides/passages').send({ query: 'cow level' });
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/embedding service unavailable/i);
    });

    it('returns 503 when passage search is not configured', async () => {
      testApp = createTestApp();
      const res = await request(testApp.app).post('/api/guides/passages').send({ query: 'cow level' });
      expect(res.status).toBe(503);
    });
  });

  describe('GET /api/guides/:id/search', () => {
    it('returns hits for the guide', async () => {
      let seen: unknown[] = [];
      const app = appWith({
        searchInGuide: (...args) => {
          seen = args;
          return {
            guide_id: 'guide-1',
            guide_title: 'Diablo II — Sashanan',
            total_length: 5000,
            match: 'phrase',
            total_hits: 1,
            hits: [{ offset: 100, line: 4, excerpt: "Wirt's Leg" }],
          };
        },
      });
      const res = await request(app).get('/api/guides/guide-1/search').query({ q: "wirt's leg", limit: 3 });
      expect(res.status).toBe(200);
      expect(seen).toEqual(['guide-1', "wirt's leg", 3]);
      expect(res.body.hits[0].offset).toBe(100);
    });

    it('returns 404 for an unknown guide and 400 without a query', async () => {
      const app = appWith({ searchInGuide: () => null });
      expect((await request(app).get('/api/guides/nope/search').query({ q: 'x' })).status).toBe(404);
      expect((await request(app).get('/api/guides/nope/search')).status).toBe(400);
    });
  });

  describe('GET /api/guides/keyword-search', () => {
    it('searches a game by keyword and is not captured by /:id', async () => {
      let seen: unknown[] = [];
      const app = appWith({
        searchInGame: (...args) => {
          seen = args;
          return {
            games: [{ id: 'game-1', title: 'Diablo II', platform: 'PC', guide_count: 3 }],
            match: 'all_terms',
            not_found: [],
            total_hits: 1,
            hits: [{ guide_id: 'guide-1', guide_title: 'Diablo II — Sashanan', offset: 42, excerpt: "Wirt's Leg", matched_terms: ['wirt'] }],
          };
        },
      });
      const res = await request(app).get('/api/guides/keyword-search').query({ game: 'diablo 2', q: 'wirt leg', limit: 4 });
      expect(res.status).toBe(200);
      expect(seen).toEqual(['diablo 2', 'wirt leg', 4]);
      expect(res.body.hits[0].offset).toBe(42);
    });

    it('requires both q and game, and reports an unknown game with suggestions', async () => {
      const app = appWith({
        searchInGame: () => {
          throw new GameNotFoundError('Diabloo');
        },
        findGames: () => [{ id: 'game-1', title: 'Diablo II', platform: 'PC', guide_count: 3 }],
      });
      expect((await request(app).get('/api/guides/keyword-search').query({ game: 'x' })).status).toBe(400);
      expect((await request(app).get('/api/guides/keyword-search').query({ q: 'x' })).status).toBe(400);
      const res = await request(app).get('/api/guides/keyword-search').query({ game: 'Diabloo', q: 'x' });
      expect(res.status).toBe(404);
      expect(res.body.suggestions[0].title).toBe('Diablo II');
    });
  });

  describe('GET /api/guides/:id/read', () => {
    const content = 'line one\nline two is longer\nline three\n';
    function appWithGuide() {
      testApp = createTestApp();
      const guide = testApp.deps.guideModel.create({ title: 'Test Guide', content, format: 'txt', file_path: '/tmp/t.txt' });
      return { app: testApp.app, id: guide.id };
    }

    it('returns a window extended to the end of its line, with next_offset', async () => {
      const { app, id } = appWithGuide();
      const res = await request(app).get(`/api/guides/${id}/read`).query({ offset: 9, length: 4 });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        guide_id: id,
        offset: 9,
        end: 28,
        total_length: content.length,
        next_offset: 28,
        content: 'line two is longer\n',
      });
    });

    it('reads to the end and reports next_offset null', async () => {
      const { app, id } = appWithGuide();
      const res = await request(app).get(`/api/guides/${id}/read`).query({ offset: 28 });
      expect(res.body.content).toBe('line three\n');
      expect(res.body.next_offset).toBeNull();
    });

    it('rejects bad ranges and unknown guides', async () => {
      const { app, id } = appWithGuide();
      expect((await request(app).get(`/api/guides/${id}/read`).query({ offset: -1 })).status).toBe(400);
      expect((await request(app).get(`/api/guides/${id}/read`).query({ length: 50001 })).status).toBe(400);
      expect((await request(app).get(`/api/guides/${id}/read`).query({ offset: 9999 })).status).toBe(400);
      expect((await request(app).get('/api/guides/nope/read')).status).toBe(404);
    });
  });

  describe('OpenAPI spec', () => {
    it('documents every retrieval endpoint with an operationId and resolvable schema refs', async () => {
      const { openApiSpec } = await import('../../../src/openapi');
      const paths = openApiSpec.paths as Record<string, Record<string, { operationId?: string }>>;
      expect(paths['/api/guides/passages'].post.operationId).toBe('searchPassages');
      expect(paths['/api/guides/{id}/search'].get.operationId).toBe('searchInGuide');
      expect(paths['/api/guides/{id}/read'].get.operationId).toBe('readGuide');
      expect(paths['/api/games/find'].get.operationId).toBe('findGames');
      expect(paths['/api/guides/keyword-search'].get.operationId).toBe('searchInGame');
      const schemas = openApiSpec.components.schemas as Record<string, unknown>;
      const refs = JSON.stringify(openApiSpec).match(/#\/components\/schemas\/(\w+)/g) ?? [];
      for (const ref of refs) expect(schemas[ref.split('/').pop()!], ref).toBeDefined();
    });
  });

  describe('GET /api/games/find', () => {
    it('returns matches with guide counts and is not captured by /:id', async () => {
      const app = appWith({
        findGames: (q, limit) => [{ id: 'game-1', title: `Diablo II [${q}/${limit}]`, platform: 'PC', guide_count: 3 }],
      });
      const res = await request(app).get('/api/games/find').query({ q: 'diablo 2' });
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).toMatchObject({ title: 'Diablo II [diablo 2/15]', guide_count: 3 });
    });

    it('requires a query', async () => {
      const app = appWith({ findGames: () => [] });
      expect((await request(app).get('/api/games/find')).status).toBe(400);
    });
  });
});
