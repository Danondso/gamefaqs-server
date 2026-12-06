import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTestDatabase } from './helpers/testDb';
import type { IDatabase } from '../src/interfaces/IDatabase';
import { VectorStore } from '../src/services/VectorStore';
import { config } from '../src/config';
import { runEmbeddingDriftCheck, getEmbeddingDriftStatus } from '../src/services/EmbeddingDriftCheck';
import type { EmbeddingService } from '../src/services/EmbeddingService';

// A deterministic stand-in for an embedding model: `seed` selects the model,
// so two seeds embed the same text to different vectors.
function fakeEmbedder(seed: number, fail = false): EmbeddingService {
  const embed = (text: string): Float32Array => {
    const v = new Float32Array(config.embeddingDim);
    let h = seed;
    for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    for (let i = 0; i < v.length; i++) {
      h = (h * 1664525 + 1013904223) >>> 0;
      v[i] = h / 0xffffffff - 0.5;
    }
    return v;
  };
  return {
    getModel: () => `fake-${seed}`,
    embedBatch: async (texts: string[]) => {
      if (fail) throw new Error('Embedding API error: 500');
      return texts.map(embed);
    },
  } as unknown as EmbeddingService;
}

describe('runEmbeddingDriftCheck', () => {
  let db: IDatabase;
  let dir: string;
  let store: VectorStore;

  beforeEach(async () => {
    db = createTestDatabase();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-'));
    store = new VectorStore({ file: path.join(dir, 'test.vec'), dim: config.embeddingDim });
    store.openReadWrite();
    db.vectorStore = store;
    const now = Date.now();
    db.run(
      `INSERT INTO guides (id, title, content, format, file_path, created_at, updated_at) VALUES ('g', 'G', 'x', 'txt', '/g', ?, ?)`,
      [now, now]
    );
    const indexedWith = fakeEmbedder(1);
    for (let i = 0; i < 40; i++) {
      const content = `chunk number ${i} about boss ${i * 7}`;
      const r = db.run(
        `INSERT INTO chunks (id, guide_id, chunk_index, content, char_start, char_end, token_count, created_at)
         VALUES (?, 'g', ?, ?, 0, 1, 1, ?)`,
        [`c${i}`, i, content, now]
      );
      store.write(Number(r.lastInsertRowid), (await indexedWith.embedBatch([content]))[0]);
    }
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports ok when the model reproduces the stored vectors', async () => {
    const result = await runEmbeddingDriftCheck(db, fakeEmbedder(1));
    expect(result.status).toBe('ok');
    expect(result.median_cosine).toBeGreaterThan(0.99);
    expect(result.sampled).toBeGreaterThan(10);
    expect(getEmbeddingDriftStatus()).toEqual(result);
  });

  it('reports drift when a different model is serving', async () => {
    const result = await runEmbeddingDriftCheck(db, fakeEmbedder(2));
    expect(result.status).toBe('drift');
    expect(result.median_cosine).toBeLessThan(0.5);
    expect(result.detail).toMatch(/re-embedded/);
  });

  it('reports the model the vectors were indexed with, from the meta file', async () => {
    fs.writeFileSync(`${store.getFile()}.meta.json`, JSON.stringify({ model: 'nomic-embed-text', digest: 'abc123' }));
    const result = await runEmbeddingDriftCheck(db, fakeEmbedder(1));
    expect(result).toMatchObject({ indexed_model: 'nomic-embed-text', indexed_digest: 'abc123', model: 'fake-1' });
  });

  it('is unavailable, not drift, when the embedding service is down', async () => {
    const result = await runEmbeddingDriftCheck(db, fakeEmbedder(1, true));
    expect(result.status).toBe('unavailable');
    expect(result.detail).toMatch(/embedding service unavailable/);
  });

  it('is unavailable when there is no vector store or no stored vectors', async () => {
    db.vectorStore = null;
    expect((await runEmbeddingDriftCheck(db, fakeEmbedder(1))).status).toBe('unavailable');

    const empty = new VectorStore({ file: path.join(dir, 'empty.vec'), dim: config.embeddingDim });
    empty.openReadWrite();
    db.vectorStore = empty;
    const result = await runEmbeddingDriftCheck(db, fakeEmbedder(1));
    expect(result.status).toBe('unavailable');
    expect(result.detail).toMatch(/no stored vectors/);
    db.vectorStore = store; // afterEach closes via db.close()
    empty.close();
  });
});
