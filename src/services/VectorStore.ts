// Flat file of int8-quantised embedding vectors, addressed by chunks.rowid:
// the vector for rowid R lives at byte offset R * dim. Lives next to the ANN
// file (default `${dbPath}.vec`).
//
// Why it exists alongside the ANN index:
// - The HNSW index can only answer "nearest neighbours in the whole corpus".
//   A search limited to one game had to take the global top K and throw away
//   everything outside the game, which left most games with a handful of
//   candidates (sometimes none). With the vectors readable, a game-scoped
//   search scores every chunk of the game exactly — a game is at most a few
//   thousand to ~15k chunks, so brute force is cheap.
// - The USearch Node binding cannot return a stored vector, so the ANN file
//   alone can neither serve that search nor be checked against the embedding
//   model (see EmbeddingDriftCheck).
//
// Quantisation matches the ANN's i8: unit vector × 127, rounded. An all-zero
// slot means "no vector" (a real embedding is never all zeros).
//
// Like the ANN file, this is not part of SQLite's ACID. A crash mid-index can
// leave the in-flight guide's slots unwritten; they read as missing and the
// chunk simply does not take part in game-scoped vector search until
// re-indexed.

import * as fs from 'fs';
import * as path from 'path';

export interface VectorStoreOpts {
  file: string;
  dim: number;
}

export interface VectorScore {
  rowid: number;
  /** Approximate cosine similarity (query · stored / 127). */
  score: number;
}

const SCALE = 127;
// Two rowids closer than this are fetched in one read. A game's chunks sit in
// runs (one run per guide), so this turns ~10k slot reads into a few dozen.
const MAX_GAP_SLOTS = 64;
// Cap on a single read so one coalesced run cannot allocate without bound.
const MAX_RUN_SLOTS = 16384;

export function quantize(vec: Float32Array): Int8Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-SCALE, Math.min(SCALE, Math.round((vec[i] / norm) * SCALE)));
  }
  return out;
}

export class VectorStore {
  private fd: number | null = null;
  private readonly file: string;
  private readonly dim: number;
  private writable = false;

  constructor(opts: VectorStoreOpts) {
    this.file = opts.file;
    this.dim = opts.dim;
  }

  getFile(): string {
    return this.file;
  }

  /** Open an existing file read-only. Returns false when it does not exist. */
  openReadOnly(): boolean {
    if (!fs.existsSync(this.file)) return false;
    this.fd = fs.openSync(this.file, 'r');
    this.writable = false;
    this.assertWholeSlots();
    return true;
  }

  /** Open for reading and writing, creating the file if needed. */
  openReadWrite(): void {
    const dir = path.dirname(this.file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.fd = fs.openSync(this.file, fs.existsSync(this.file) ? 'r+' : 'w+');
    this.writable = true;
    // A write cut off by a crash or power loss leaves a partial last slot.
    // It never held a complete vector, so drop it rather than refuse to open:
    // the slot reads as missing and whoever was writing it writes it again.
    const size = fs.fstatSync(this.fd).size;
    const partial = size % this.dim;
    if (partial !== 0) {
      // Only the tail can be torn. A file that is mostly misaligned was
      // written with another dimension, and truncating would hide that.
      if (partial === size || !this.looksLikeThisDim(size - partial)) {
        this.assertWholeSlots();
      }
      fs.ftruncateSync(this.fd, size - partial);
    }
  }

  isOpen(): boolean {
    return this.fd !== null;
  }

  /** Number of slots the file spans (highest rowid + 1), populated or not. */
  slots(): number {
    if (this.fd === null) return 0;
    return Math.floor(fs.fstatSync(this.fd).size / this.dim);
  }

  write(rowid: number, vec: Float32Array): void {
    if (vec.length !== this.dim) throw new Error(`VectorStore.write: vector dim ${vec.length} != ${this.dim}`);
    this.writeRaw(rowid, quantize(vec));
  }

  remove(rowid: number): void {
    if (rowid < this.slots()) this.writeRaw(rowid, new Int8Array(this.dim));
  }

  /** The stored vector, or null when the slot is empty or past the end. */
  read(rowid: number): Int8Array | null {
    if (this.fd === null || rowid < 0 || rowid >= this.slots()) return null;
    const buf = Buffer.alloc(this.dim);
    fs.readSync(this.fd, buf, 0, this.dim, rowid * this.dim);
    const vec = new Int8Array(buf.buffer, buf.byteOffset, this.dim);
    return isZero(vec, 0, this.dim) ? null : vec;
  }

  /**
   * Score the query against the stored vectors of `rowids` and return the best
   * `k`, highest first. Missing slots are skipped. Exact over the given set.
   */
  topK(query: Float32Array, rowids: number[], k: number): VectorScore[] {
    if (this.fd === null || rowids.length === 0 || k <= 0) return [];
    if (query.length !== this.dim) throw new Error(`VectorStore.topK: query dim ${query.length} != ${this.dim}`);

    let norm = 0;
    for (let i = 0; i < query.length; i++) norm += query[i] * query[i];
    norm = Math.sqrt(norm) || 1;
    const q = new Float32Array(this.dim);
    for (let i = 0; i < this.dim; i++) q[i] = query[i] / norm / SCALE;

    const total = this.slots();
    const sorted = Array.from(new Set(rowids)).filter(r => r >= 0 && r < total).sort((a, b) => a - b);
    const scored: VectorScore[] = [];
    let buf = Buffer.alloc(0);

    let i = 0;
    while (i < sorted.length) {
      // Extend the run while the next rowid is close enough to read through.
      let j = i;
      while (
        j + 1 < sorted.length &&
        sorted[j + 1] - sorted[j] <= MAX_GAP_SLOTS &&
        sorted[j + 1] - sorted[i] < MAX_RUN_SLOTS
      ) j++;
      const first = sorted[i];
      const bytes = (sorted[j] - first + 1) * this.dim;
      if (buf.length < bytes) buf = Buffer.alloc(bytes);
      fs.readSync(this.fd, buf, 0, bytes, first * this.dim);
      const view = new Int8Array(buf.buffer, buf.byteOffset, bytes);

      for (let n = i; n <= j; n++) {
        const base = (sorted[n] - first) * this.dim;
        if (isZero(view, base, this.dim)) continue;
        let dot = 0;
        for (let d = 0; d < this.dim; d++) dot += q[d] * view[base + d];
        scored.push({ rowid: sorted[n], score: dot });
      }
      i = j + 1;
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.length > k ? scored.slice(0, k) : scored;
  }

  sync(): void {
    if (this.fd !== null && this.writable) fs.fsyncSync(this.fd);
  }

  close(): void {
    if (this.fd === null) return;
    if (this.writable) fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
    this.fd = null;
  }

  private writeRaw(rowid: number, vec: Int8Array): void {
    if (this.fd === null || !this.writable) throw new Error('VectorStore is not open for writing');
    if (rowid < 0) throw new Error(`VectorStore: invalid rowid ${rowid}`);
    fs.writeSync(this.fd, vec, 0, this.dim, rowid * this.dim);
  }

  // Distinguishes "torn final write" from "file written with another
  // dimension": stored vectors are unit length × 127, so the last complete
  // slot, read at this dimension, has a norm near 127 (or is empty).
  private looksLikeThisDim(wholeBytes: number): boolean {
    if (wholeBytes < this.dim) return false;
    const check = Math.min(4, Math.floor(wholeBytes / this.dim));
    const buf = Buffer.alloc(this.dim);
    for (let n = 1; n <= check; n++) {
      fs.readSync(this.fd!, buf, 0, this.dim, wholeBytes - n * this.dim);
      const view = new Int8Array(buf.buffer, buf.byteOffset, this.dim);
      let sumSquares = 0;
      for (let i = 0; i < this.dim; i++) sumSquares += view[i] * view[i];
      const norm = Math.sqrt(sumSquares);
      if (norm !== 0 && Math.abs(norm - SCALE) > SCALE * 0.1) return false;
    }
    return true;
  }

  // A file whose size is not a whole number of slots was written with a
  // different dimension (or truncated mid-write); reading it would silently
  // misalign every vector.
  private assertWholeSlots(): void {
    const size = fs.fstatSync(this.fd!).size;
    if (size % this.dim !== 0) {
      const file = this.file;
      this.close();
      throw new Error(
        `VectorStore: ${file} is ${size} bytes, not a multiple of dim=${this.dim}. ` +
          `It was written with a different EMBEDDING_DIM or is truncated.`
      );
    }
  }
}

function isZero(view: Int8Array, base: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (view[base + i] !== 0) return false;
  return true;
}
