import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTestDatabase } from './helpers/testDb';
import type { IDatabase } from '../src/interfaces/IDatabase';
import { RetrievalService, type VectorHit } from '../src/services/RetrievalService';
import { VectorStore } from '../src/services/VectorStore';
import { config } from '../src/config';
import type { EmbeddingService } from '../src/services/EmbeddingService';

// Game-scoped vector search: with a game filter, retrieval scores the game's
// own stored vectors exactly instead of post-filtering global ANN results.

const vec = (a: number, b: number): Float32Array => {
  const v = new Float32Array(config.embeddingDim);
  v[0] = a;
  v[1] = b;
  return v;
};
// The question embeds to the x axis; a chunk's cosine is its x component.
const embedder = { embed: async () => vec(1, 0) } as unknown as EmbeddingService;

describe('RetrievalService game-scoped vector search', () => {
  let db: IDatabase;
  let dir: string;
  let store: VectorStore;
  const rowid: Record<string, number> = {};

  const addChunk = (id: string, guideId: string, index: number, v: Float32Array | null) => {
    const r = db.run(
      `INSERT INTO chunks (id, guide_id, chunk_index, content, char_start, char_end, token_count, created_at)
       VALUES (?, ?, ?, ?, 0, 1, 1, ?)`,
      [id, guideId, index, `filler text for ${id}`, Date.now()]
    );
    rowid[id] = Number(r.lastInsertRowid);
    if (v) store.write(rowid[id], v);
  };

  beforeEach(() => {
    db = createTestDatabase();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamevec-'));
    store = new VectorStore({ file: path.join(dir, 'test.vec'), dim: config.embeddingDim });
    store.openReadWrite();
    db.vectorStore = store;
    const now = Date.now();
    for (const [id, title] of [['game-a', 'Alpha Quest'], ['game-b', 'Beta Saga'], ['game-c', 'Gamma Wars']]) {
      db.run(
        `INSERT INTO games (id, title, completion_percentage, status, created_at, updated_at) VALUES (?, ?, 0, 'not_started', ?, ?)`,
        [id, title, now, now]
      );
    }
    for (const [id, gameId] of [['guide-a', 'game-a'], ['guide-b', 'game-b'], ['guide-c', 'game-c']]) {
      db.run(
        `INSERT INTO guides (id, title, content, format, file_path, game_id, created_at, updated_at) VALUES (?, ?, 'x', 'txt', ?, ?, ?, ?)`,
        [id, id, `/${id}`, gameId, now, now]
      );
    }
    addChunk('a-far', 'guide-a', 0, vec(0.1, 1));
    addChunk('a-best', 'guide-a', 1, vec(1, 0.3));
    addChunk('a-mid', 'guide-a', 2, vec(1, 1));
    // Game B holds the globally closest chunk; it must never leak into a
    // search scoped to game A.
    addChunk('b-closest', 'guide-b', 0, vec(1, 0));
    // Game C was indexed before the vector store existed: no stored vectors.
    addChunk('c-only', 'guide-c', 0, null);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ranks the game\'s own chunks by exact similarity, without any ANN hits', async () => {
    // Default wiring; the in-memory ANN index is empty, so every vector hit
    // here can only have come from the store-backed game search.
    const svc = new RetrievalService({ db, embeddingService: embedder, ftsSearch: () => [], titleSearch: () => [] });
    const citations = await svc.retrieve('zzqx', { gameId: 'game-a' }, 5);
    expect(citations.map(c => c.chunk_id)).toEqual(['a-best', 'a-mid', 'a-far']);
  });

  it('searches every game of a variant set', async () => {
    const svc = new RetrievalService({ db, embeddingService: embedder, ftsSearch: () => [], titleSearch: () => [] });
    const citations = await svc.retrieve('zzqx', { gameIds: ['game-a', 'game-b'] }, 5);
    expect(citations.map(c => c.chunk_id)).toEqual(['b-closest', 'a-best', 'a-mid', 'a-far']);
  });

  it('falls back to filtered ANN results when the game has no stored vectors', async () => {
    const calls: number[] = [];
    const svc = new RetrievalService({
      db,
      embeddingService: embedder,
      ftsSearch: () => [],
      titleSearch: () => [],
      // Use the real store-backed search, with a stub standing in for the ANN.
      gameVectorSearch: (q, ids, k) => (svc as any).defaultGameVectorSearch(q, ids, k),
      vectorSearch: (_q, k): VectorHit[] => {
        calls.push(k);
        return [{ chunk_id: 'b-closest', distance: 0 }, { chunk_id: 'c-only', distance: 0.2 }];
      },
    });
    const citations = await svc.retrieve('zzqx', { gameId: 'game-c' }, 5);
    expect(calls).toHaveLength(1);
    expect(citations.map(c => c.chunk_id)).toEqual(['c-only']);
  });

  it('does not use the game search without a game filter', async () => {
    let gameCalls = 0;
    const svc = new RetrievalService({
      db,
      embeddingService: embedder,
      ftsSearch: () => [],
      titleSearch: () => [],
      gameVectorSearch: () => {
        gameCalls++;
        return [];
      },
      vectorSearch: () => [{ chunk_id: 'b-closest', distance: 0 }],
    });
    const citations = await svc.retrieve('zzqx', {}, 5);
    expect(gameCalls).toBe(0);
    expect(citations.map(c => c.chunk_id)).toEqual(['b-closest']);
  });
});
