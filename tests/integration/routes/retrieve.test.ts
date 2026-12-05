import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createTestApp, TestAppResult } from '../../helpers/testApp';
import { config } from '../../../src/config';
import type { AnswerService, QuestionRetrieval } from '../../../src/services/AnswerService';

// POST /api/guides/retrieve — the synthesis-free answer pipeline.
//
// Auth contract matches _debug_retrieve: ADMIN_TOKEN unset → open;
// ADMIN_TOKEN set → Bearer header or ?token= required.
describe('POST /api/guides/retrieve', () => {
  let testApp: TestAppResult;
  const originalToken = config.adminToken;

  afterEach(() => {
    testApp.cleanup();
    config.adminToken = originalToken;
  });

  describe('admin gate', () => {
    beforeEach(() => {
      testApp = createTestApp();
    });

    it('allows the request when ADMIN_TOKEN is unset (503 because no answer service)', async () => {
      config.adminToken = undefined;
      const res = await request(testApp.app)
        .post('/api/guides/retrieve')
        .send({ question: 'how do I save?' });
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/answer service not configured/i);
    });

    it('returns 401 when ADMIN_TOKEN is set and no token is supplied', async () => {
      config.adminToken = 'sekret';
      const res = await request(testApp.app)
        .post('/api/guides/retrieve')
        .send({ question: 'how do I save?' });
      expect(res.status).toBe(401);
    });

    it('passes auth with a matching Bearer header', async () => {
      config.adminToken = 'sekret';
      const res = await request(testApp.app)
        .post('/api/guides/retrieve')
        .set('Authorization', 'Bearer sekret')
        .send({ question: 'how do I save?' });
      expect(res.status).toBe(503);
    });
  });

  describe('with a stubbed answer service', () => {
    const canned: QuestionRetrieval = {
      citations: [
        {
          guide_id: 'guide-1',
          guide_title: 'Diablo II — Sashanan',
          game_id: 'game-1',
          game_title: 'Diablo II',
          chunk_id: 'chunk-1',
          chunk_index: 7,
          gamefaqs_id: null,
          content: 'FULL CHUNK BODY — must not appear in the response',
          excerpt: 'The secret cow level…',
          score: 0.042,
        },
      ],
      extraction: { status: 'confident', gameId: 'game-1' } as QuestionRetrieval['extraction'],
      refusal: null,
      game_id_used: 'game-1',
      embedMs: 12.4,
      retrieveMs: 33.6,
    };

    beforeEach(() => {
      config.adminToken = undefined;
      testApp = createTestApp({
        answerService: {
          retrieveForQuestion: async () => canned,
        } as unknown as AnswerService,
      });
    });

    it('returns citations with game linkage and excerpt, but no full content', async () => {
      const res = await request(testApp.app)
        .post('/api/guides/retrieve')
        .send({ question: 'How do I get to the secret cow level in Diablo 2?', top_k: 8 });
      expect(res.status).toBe(200);
      expect(res.body.citations).toHaveLength(1);
      const c = res.body.citations[0];
      expect(c.guide_id).toBe('guide-1');
      expect(c.game_id).toBe('game-1');
      expect(c.game_title).toBe('Diablo II');
      expect(c.excerpt).toMatch(/cow level/);
      expect(c.content).toBeUndefined();
      expect(res.body.game_id_used).toBe('game-1');
      expect(res.body.refusal).toBeNull();
      expect(res.body.timing_ms).toEqual({ embed: 12, retrieve: 34 });
    });

    it('rejects an invalid body before reaching the service', async () => {
      const res = await request(testApp.app).post('/api/guides/retrieve').send({});
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/question is required/);
    });
  });
});
