// Checks that the embedding model still produces the vectors the index holds.
//
// Search compares a freshly embedded question against vectors embedded when
// the corpus was indexed. That only works while both come from the same
// function. If the model behind EMBEDDING_MODEL changes — a different tag, or
// the same tag re-pulled as a different build — nothing errors: the dimensions
// still match and search still returns plausible results, only worse. This
// corpus ran in that state for months before it was noticed.
//
// The check re-embeds a small sample of stored chunks and compares each to its
// stored vector. A healthy index scores ~1.0 (int8 rounding costs < 0.01).

import * as fs from 'fs';
import type { IDatabase } from '../interfaces/IDatabase';
import type { EmbeddingService } from './EmbeddingService';

export interface EmbeddingDriftStatus {
  status: 'ok' | 'drift' | 'unavailable';
  /** Median cosine between re-embedded sample chunks and their stored vectors. */
  median_cosine: number | null;
  min_cosine: number | null;
  sampled: number;
  model: string;
  /** Model the stored vectors were written with, from the store's meta file. */
  indexed_model: string | null;
  indexed_digest: string | null;
  detail: string;
  checked_at: string;
}

const SAMPLE_SIZE = 24;
// Same-model re-embeds measure 0.99+; a changed model measured ~0.8.
export const DRIFT_MIN_MEDIAN_COSINE = 0.97;

let lastStatus: EmbeddingDriftStatus | null = null;

export function getEmbeddingDriftStatus(): EmbeddingDriftStatus | null {
  return lastStatus;
}

interface StoreMeta {
  model?: string;
  digest?: string | null;
}

function readMeta(storeFile: string): StoreMeta {
  try {
    return JSON.parse(fs.readFileSync(`${storeFile}.meta.json`, 'utf-8')) as StoreMeta;
  } catch {
    return {};
  }
}

export async function runEmbeddingDriftCheck(db: IDatabase, embeddings: EmbeddingService): Promise<EmbeddingDriftStatus> {
  const base = {
    median_cosine: null,
    min_cosine: null,
    sampled: 0,
    model: embeddings.getModel(),
    indexed_model: null as string | null,
    indexed_digest: null as string | null,
    checked_at: new Date().toISOString(),
  };
  const finish = (s: EmbeddingDriftStatus): EmbeddingDriftStatus => {
    lastStatus = s;
    return s;
  };

  const store = db.vectorStore;
  if (!store || !store.isOpen()) {
    return finish({ ...base, status: 'unavailable', detail: 'no vector store file; cannot compare stored vectors' });
  }
  const meta = readMeta(store.getFile());
  base.indexed_model = meta.model ?? null;
  base.indexed_digest = meta.digest ?? null;

  let rows: Array<{ rid: number; content: string }>;
  try {
    const max = db.get<{ m: number | null }>('SELECT MAX(rowid) AS m FROM chunks')?.m ?? 0;
    if (max === 0) return finish({ ...base, status: 'unavailable', detail: 'no chunks indexed yet' });
    const stride = Math.max(1, Math.floor(max / SAMPLE_SIZE));
    rows = db.query<{ rid: number; content: string }>(
      'SELECT rowid AS rid, content FROM chunks WHERE rowid % ? = 0 LIMIT ?',
      [stride, SAMPLE_SIZE]
    );
  } catch (err: any) {
    return finish({ ...base, status: 'unavailable', detail: `could not sample chunks: ${err.message}` });
  }

  let vectors: Float32Array[];
  try {
    vectors = await embeddings.embedBatch(rows.map(r => r.content));
  } catch (err: any) {
    return finish({ ...base, status: 'unavailable', detail: `embedding service unavailable: ${err.message}` });
  }

  const cosines: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const hit = store.topK(vectors[i], [rows[i].rid], 1)[0];
    if (hit) cosines.push(hit.score);
  }
  if (cosines.length === 0) {
    return finish({ ...base, status: 'unavailable', detail: 'sampled chunks have no stored vectors' });
  }
  cosines.sort((a, b) => a - b);
  const median = cosines[Math.floor(cosines.length / 2)];
  const ok = median >= DRIFT_MIN_MEDIAN_COSINE;
  return finish({
    ...base,
    status: ok ? 'ok' : 'drift',
    median_cosine: Number(median.toFixed(4)),
    min_cosine: Number(cosines[0].toFixed(4)),
    sampled: cosines.length,
    detail: ok
      ? 'embedding model matches the stored vectors'
      : `embedding model no longer matches the stored vectors (median cosine ${median.toFixed(3)}, expected ≥ ${DRIFT_MIN_MEDIAN_COSINE}). ` +
        'Search quality is degraded until the corpus is re-embedded (npm run reembed) or the original model is restored.',
  });
}
