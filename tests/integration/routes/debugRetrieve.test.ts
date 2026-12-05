import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createTestApp, TestAppResult } from '../../helpers/testApp';
import { config } from '../../../src/config';

// Auth gate on POST /api/guides/_debug_retrieve.
//
// Behavior contract:
//   - When ADMIN_TOKEN is unset, the middleware is a no-op (any caller passes)
//     and the handler runs. The test app does not wire a retrievalService, so
//     the handler returns 503 — that's the "auth-passed" indicator.
//   - When ADMIN_TOKEN is set, requests without a matching token return 401
//     before the handler runs. With a matching Bearer header or ?token=, the
//     handler runs (503 again here, since no retrievalService).
describe('POST /api/guides/_debug_retrieve admin gate', () => {
  let testApp: TestAppResult;
  const originalToken = config.adminToken;

  beforeEach(() => {
    testApp = createTestApp();
  });

  afterEach(() => {
    testApp.cleanup();
    config.adminToken = originalToken;
  });

  it('allows the request when ADMIN_TOKEN is unset (handler runs, 503 because no retrieval service)', async () => {
    config.adminToken = undefined;
    const res = await request(testApp.app)
      .post('/api/guides/_debug_retrieve')
      .send({ question: 'how do I save?' });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/retrieval service not configured/i);
  });

  it('returns 401 when ADMIN_TOKEN is set and no token is supplied', async () => {
    config.adminToken = 'sekret';
    const res = await request(testApp.app)
      .post('/api/guides/_debug_retrieve')
      .send({ question: 'how do I save?' });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/unauthorized/i);
  });

  it('returns 401 when the Bearer token does not match', async () => {
    config.adminToken = 'sekret';
    const res = await request(testApp.app)
      .post('/api/guides/_debug_retrieve')
      .set('Authorization', 'Bearer wrong')
      .send({ question: 'how do I save?' });
    expect(res.status).toBe(401);
  });

  it('passes auth with a matching Bearer header (handler runs, 503 because no retrieval service)', async () => {
    config.adminToken = 'sekret';
    const res = await request(testApp.app)
      .post('/api/guides/_debug_retrieve')
      .set('Authorization', 'Bearer sekret')
      .send({ question: 'how do I save?' });
    expect(res.status).toBe(503);
  });

  it('passes auth with a matching ?token= query param', async () => {
    config.adminToken = 'sekret';
    const res = await request(testApp.app)
      .post('/api/guides/_debug_retrieve?token=sekret')
      .send({ question: 'how do I save?' });
    expect(res.status).toBe(503);
  });
});
