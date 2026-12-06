// Re-embeds every chunk into SIDE files, leaving the live index untouched:
//
//   ${DB_PATH}.vec.new   flat int8 vectors by chunks.rowid (VectorStore)
//   ${DB_PATH}.ann.new   USearch HNSW built from those vectors
//   ${DB_PATH}.vec.new.meta.json   model name + digest the vectors came from
//
// Use it when the embedding model changes — including when the SAME model tag
// starts producing different vectors (a re-pulled or re-converted build), which
// silently degrades search because queries no longer live in the stored
// vectors' space.
//
// Three phases, each safe to re-run:
//   1. embed   — reads chunks in rowid order, writes the flat file. Resumable:
//                progress is checkpointed and a restart continues from it.
//   2. ann     — builds the HNSW from the flat file (no embedding calls).
//   3. verify  — re-embeds a sample and checks it matches what was stored.
//
// SQLite is opened read-only, so this can run while the server is serving.
// Swap the files in only after benchmarking against them (see BENCHMARKING.md).
//
// Environment:
//   DB_PATH                 SQLite database (required to exist)
//   REEMBED_MODEL           default: EMBEDDING_MODEL
//   REEMBED_NUM_GPU         if set, sent as Ollama `num_gpu` (e.g. 99 to force
//                           GPU when EMBEDDING_MODEL is a CPU-pinned tag)
//   REEMBED_OUT_VEC         default: ${DB_PATH}.vec.new
//   REEMBED_OUT_ANN         default: ${DB_PATH}.ann.new
//   REEMBED_PHASES          default: embed,ann,verify
//   REEMBED_MAX_ROWID       stop after this rowid (smoke tests)

import SqliteDatabase from 'better-sqlite3';
import * as fs from 'fs';
import { Index, MetricKind, ScalarKind } from 'usearch';
import { config } from '../config';
import { EmbeddingService } from '../services/EmbeddingService';
import { VectorStore } from '../services/VectorStore';

const model = process.env.REEMBED_MODEL || config.embeddingModel;
const numGpu = process.env.REEMBED_NUM_GPU ? parseInt(process.env.REEMBED_NUM_GPU, 10) : undefined;
const outVec = process.env.REEMBED_OUT_VEC || `${config.dbPath}.vec.new`;
const outAnn = process.env.REEMBED_OUT_ANN || `${config.dbPath}.ann.new`;
const phases = (process.env.REEMBED_PHASES || 'embed,ann,verify').split(',').map(s => s.trim());
const maxRowidEnv = process.env.REEMBED_MAX_ROWID ? parseInt(process.env.REEMBED_MAX_ROWID, 10) : undefined;
const progressFile = `${outVec}.progress`;
const metaFile = `${outVec}.meta.json`;

const FETCH_ROWS = 512;
const CHECKPOINT_EVERY = 20_000;
const EMBED_RETRIES = 6;
const VERIFY_SAMPLE = 200;
// A chunk re-embedded with the same model scores ~1.0 against its stored
// vector (int8 rounding costs well under 0.01). Anything far below means the
// model is not producing what was stored.
const VERIFY_MIN_COSINE = 0.97;

const log = (msg: string): void => console.log(`[${new Date().toISOString()}] [Reembed] ${msg}`);

interface ChunkRow {
  rid: number;
  content: string;
}

async function modelDigest(host: string, name: string): Promise<string | null> {
  try {
    const res = await fetch(`${host}/api/tags`);
    if (!res.ok) return null;
    const body = (await res.json()) as { models?: Array<{ name: string; digest: string }> };
    const wanted = name.includes(':') ? name : `${name}:latest`;
    return body.models?.find(m => m.name === wanted)?.digest ?? null;
  } catch {
    return null;
  }
}

async function embedWithRetry(embeddings: EmbeddingService, texts: string[]): Promise<Float32Array[]> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < EMBED_RETRIES; attempt++) {
    try {
      return await embeddings.embedBatch(texts, 4);
    } catch (err) {
      lastErr = err;
      const waitMs = Math.min(60_000, 2_000 * 2 ** attempt);
      log(`embed failed (${(err as Error).message}); retry ${attempt + 1}/${EMBED_RETRIES} in ${waitMs / 1000}s`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function phaseEmbed(db: SqliteDatabase.Database, embeddings: EmbeddingService, maxRowid: number): Promise<void> {
  const store = new VectorStore({ file: outVec, dim: config.embeddingDim });
  store.openReadWrite();
  let last = 0;
  if (fs.existsSync(progressFile)) {
    const saved = JSON.parse(fs.readFileSync(progressFile, 'utf-8')) as { lastRowid: number; model: string };
    if (saved.model !== model) {
      throw new Error(`${progressFile} was written for model ${saved.model}, not ${model}. Delete the side files to start over.`);
    }
    last = saved.lastRowid;
    log(`resuming after rowid ${last.toLocaleString()}`);
  }
  const select = db.prepare('SELECT rowid AS rid, content FROM chunks WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?');
  const startedAt = Date.now();
  const startedFrom = last;
  let sinceCheckpoint = 0;
  const checkpoint = (): void => {
    store.sync();
    fs.writeFileSync(progressFile, JSON.stringify({ lastRowid: last, model }));
    sinceCheckpoint = 0;
  };

  for (;;) {
    const rows = select.all(last, maxRowid, FETCH_ROWS) as ChunkRow[];
    if (rows.length === 0) break;
    const vectors = await embedWithRetry(embeddings, rows.map(r => r.content));
    for (let i = 0; i < rows.length; i++) store.write(rows[i].rid, vectors[i]);
    last = rows[rows.length - 1].rid;
    sinceCheckpoint += rows.length;
    if (sinceCheckpoint >= CHECKPOINT_EVERY) {
      checkpoint();
      const done = last - startedFrom;
      const rate = done / ((Date.now() - startedAt) / 1000);
      const etaMin = (maxRowid - last) / rate / 60;
      log(`embedded through rowid ${last.toLocaleString()} / ${maxRowid.toLocaleString()} — ${rate.toFixed(0)}/s, ~${etaMin.toFixed(0)} min left`);
    }
  }
  checkpoint();
  store.close();
  log(`embed phase complete through rowid ${last.toLocaleString()}`);
}

function phaseAnn(db: SqliteDatabase.Database, maxRowid: number): void {
  const store = new VectorStore({ file: outVec, dim: config.embeddingDim });
  if (!store.openReadOnly()) throw new Error(`${outVec} does not exist; run the embed phase first`);
  const index = new Index({
    dimensions: config.embeddingDim,
    metric: MetricKind.Cos,
    quantization: ScalarKind.I8,
    connectivity: config.annM,
    expansion_add: config.annEfAdd,
    expansion_search: config.annEfSearch,
    multi: false,
  });
  const dim = config.embeddingDim;
  const BATCH = 4096;
  const select = db.prepare('SELECT rowid AS rid FROM chunks WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?');
  let last = 0;
  let added = 0;
  let missing = 0;
  const startedAt = Date.now();
  for (;;) {
    const rows = select.all(last, maxRowid, BATCH) as Array<{ rid: number }>;
    if (rows.length === 0) break;
    const keys: bigint[] = [];
    const matrix = new Float32Array(rows.length * dim);
    for (const { rid } of rows) {
      const vec = store.read(rid);
      if (!vec) {
        missing++;
        continue;
      }
      const base = keys.length * dim;
      for (let d = 0; d < dim; d++) matrix[base + d] = vec[d] / 127;
      keys.push(BigInt(rid));
    }
    if (keys.length > 0) {
      index.add(BigUint64Array.from(keys), matrix.subarray(0, keys.length * dim), 0);
      added += keys.length;
    }
    last = rows[rows.length - 1].rid;
    if (added % (BATCH * 50) < BATCH) {
      log(`ann: added ${added.toLocaleString()} (${(added / ((Date.now() - startedAt) / 1000)).toFixed(0)}/s)`);
    }
  }
  const tmp = `${outAnn}.tmp`;
  index.save(tmp);
  fs.renameSync(tmp, outAnn);
  store.close();
  log(`ann phase complete: ${added.toLocaleString()} vectors → ${outAnn}${missing ? ` (${missing} chunks had no stored vector)` : ''}`);
}

async function phaseVerify(db: SqliteDatabase.Database, embeddings: EmbeddingService, maxRowid: number): Promise<boolean> {
  const store = new VectorStore({ file: outVec, dim: config.embeddingDim });
  if (!store.openReadOnly()) throw new Error(`${outVec} does not exist`);
  const stride = Math.max(1, Math.floor(maxRowid / VERIFY_SAMPLE));
  const rows = db
    .prepare('SELECT rowid AS rid, content FROM chunks WHERE rowid <= ? AND rowid % ? = 1 LIMIT ?')
    .all(maxRowid, stride, VERIFY_SAMPLE) as ChunkRow[];
  const vectors = await embedWithRetry(embeddings, rows.map(r => r.content));
  const cosines: number[] = [];
  let missing = 0;
  for (let i = 0; i < rows.length; i++) {
    const hit = store.topK(vectors[i], [rows[i].rid], 1)[0];
    if (!hit) missing++;
    else cosines.push(hit.score);
  }
  store.close();
  cosines.sort((a, b) => a - b);
  const median = cosines[Math.floor(cosines.length / 2)] ?? 0;
  const min = cosines[0] ?? 0;
  const below = cosines.filter(c => c < VERIFY_MIN_COSINE).length;
  const ok = missing === 0 && below === 0;
  log(
    `verify: ${rows.length} chunks re-embedded — median cosine ${median.toFixed(4)}, min ${min.toFixed(4)}, ` +
      `${below} below ${VERIFY_MIN_COSINE}, ${missing} missing → ${ok ? 'OK' : 'FAILED'}`
  );
  return ok;
}

async function main(): Promise<void> {
  if (!fs.existsSync(config.dbPath)) throw new Error(`DB_PATH ${config.dbPath} does not exist`);
  const db = new SqliteDatabase(config.dbPath, { readonly: true });
  const embeddings = new EmbeddingService({
    host: config.embeddingHost,
    model,
    dim: config.embeddingDim,
    ...(numGpu !== undefined && { options: { num_gpu: numGpu } }),
  });
  const { maxRowid: dbMax } = db.prepare('SELECT MAX(rowid) AS maxRowid FROM chunks').get() as { maxRowid: number };
  const maxRowid = maxRowidEnv ? Math.min(maxRowidEnv, dbMax) : dbMax;
  const digest = await modelDigest(config.embeddingHost, model);
  log(`model=${model} digest=${digest ?? 'unknown'} dim=${config.embeddingDim} chunks through rowid ${maxRowid.toLocaleString()}`);
  log(`phases=${phases.join(',')} vec=${outVec} ann=${outAnn}`);

  if (phases.includes('embed')) {
    await phaseEmbed(db, embeddings, maxRowid);
    fs.writeFileSync(
      metaFile,
      JSON.stringify({ model, digest, dim: config.embeddingDim, max_rowid: maxRowid, embedded_at: new Date().toISOString() }, null, 2) + '\n'
    );
  }
  if (phases.includes('ann')) phaseAnn(db, maxRowid);
  let ok = true;
  if (phases.includes('verify')) ok = await phaseVerify(db, embeddings, maxRowid);
  db.close();
  log(ok ? 'done' : 'done — VERIFY FAILED, do not swap these files in');
  process.exit(ok ? 0 : 1);
}

main().catch(err => {
  console.error(`[${new Date().toISOString()}] [Reembed] fatal:`, err);
  process.exit(1);
});
