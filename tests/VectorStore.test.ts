import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VectorStore, quantize } from '../src/services/VectorStore';

const DIM = 8;
const unit = (...xs: number[]): Float32Array => {
  const v = new Float32Array(DIM);
  xs.forEach((x, i) => (v[i] = x));
  return v;
};

describe('VectorStore', () => {
  let dir: string;
  let file: string;
  let store: VectorStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vecstore-'));
    file = path.join(dir, 'test.vec');
    store = new VectorStore({ file, dim: DIM });
    store.openReadWrite();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('quantizes to a unit vector scaled by 127, regardless of input norm', () => {
    expect(Array.from(quantize(unit(3, 4)))).toEqual([76, 102, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(quantize(unit(0.3, 0.4)))).toEqual([76, 102, 0, 0, 0, 0, 0, 0]);
  });

  it('stores vectors by rowid and reads them back', () => {
    store.write(5, unit(1));
    expect(store.slots()).toBe(6);
    expect(Array.from(store.read(5)!)).toEqual([127, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('treats unwritten, removed and out-of-range slots as missing', () => {
    store.write(5, unit(1));
    expect(store.read(2)).toBeNull();
    expect(store.read(99)).toBeNull();
    store.remove(5);
    expect(store.read(5)).toBeNull();
    store.remove(1234); // past the end: no-op, must not grow the file
    expect(store.slots()).toBe(6);
  });

  it('ranks exactly by cosine over the requested rowids only', () => {
    store.write(1, unit(1, 0));
    store.write(2, unit(1, 1));
    store.write(3, unit(0, 1));
    store.write(4, unit(-1, 0));
    const hits = store.topK(unit(1, 0), [1, 2, 3, 4], 3);
    expect(hits.map(h => h.rowid)).toEqual([1, 2, 3]);
    expect(hits[0].score).toBeCloseTo(1, 2);
    expect(hits[1].score).toBeCloseTo(Math.SQRT1_2, 2);
    expect(hits[2].score).toBeCloseTo(0, 2);
    // rowid 1 is the best match overall but is not in the requested set
    expect(store.topK(unit(1, 0), [3, 4], 5).map(h => h.rowid)).toEqual([3, 4]);
  });

  it('skips missing slots, duplicates and out-of-range rowids', () => {
    store.write(1, unit(1));
    store.write(500, unit(0, 1));
    const hits = store.topK(unit(1), [1, 1, 2, 500, 9999, -3], 10);
    expect(hits.map(h => h.rowid)).toEqual([1, 500]);
  });

  it('scores widely separated rowids correctly (separate reads) ', () => {
    store.write(10, unit(0, 1));
    store.write(20_000, unit(1, 0));
    store.write(20_010, unit(1, 1));
    const hits = store.topK(unit(1, 0), [10, 20_000, 20_010], 3);
    expect(hits.map(h => h.rowid)).toEqual([20_000, 20_010, 10]);
  });

  it('is unaffected by the query norm', () => {
    store.write(1, unit(1, 1));
    expect(store.topK(unit(50, 50), [1], 1)[0].score).toBeCloseTo(1, 2);
  });

  it('persists across reopen and opens read-only', () => {
    store.write(3, unit(0, 0, 1));
    store.close();
    const ro = new VectorStore({ file, dim: DIM });
    expect(ro.openReadOnly()).toBe(true);
    expect(Array.from(ro.read(3)!)).toEqual([0, 0, 127, 0, 0, 0, 0, 0]);
    expect(() => ro.write(4, unit(1))).toThrow(/not open for writing/);
    ro.close();
    store.openReadWrite();
  });

  it('reports a missing file instead of creating it when opened read-only', () => {
    const missing = new VectorStore({ file: path.join(dir, 'nope.vec'), dim: DIM });
    expect(missing.openReadOnly()).toBe(false);
    expect(fs.existsSync(path.join(dir, 'nope.vec'))).toBe(false);
    expect(missing.topK(unit(1), [1], 1)).toEqual([]);
  });

  it('rejects a file written with a different dimension', () => {
    store.write(1, unit(1));
    store.close();
    const wrong = new VectorStore({ file, dim: 5 });
    expect(() => wrong.openReadOnly()).toThrow(/not a multiple of dim=5/);
    store.openReadWrite();
  });

  it('drops a torn final write on reopen instead of refusing to open', () => {
    store.write(1, unit(1));
    store.write(2, unit(0, 1));
    store.close();
    fs.appendFileSync(file, Buffer.from([9, 9, 9])); // power loss mid-write of slot 3
    store.openReadWrite();
    expect(store.slots()).toBe(3);
    expect(fs.statSync(file).size).toBe(3 * DIM);
    expect(Array.from(store.read(2)!)).toEqual([0, 127, 0, 0, 0, 0, 0, 0]);
    expect(store.read(3)).toBeNull();
  });

  it('still rejects a read-write open at the wrong dimension', () => {
    store.write(1, unit(1, 2, 3, 4, 5, 6, 7, 8));
    store.write(2, unit(8, 7, 6, 5, 4, 3, 2, 1));
    store.close();
    const wrong = new VectorStore({ file, dim: 5 });
    expect(() => wrong.openReadWrite()).toThrow(/not a multiple of dim=5/);
    expect(fs.statSync(file).size).toBe(3 * DIM); // untouched
    store.openReadWrite();
  });

  it('rejects vectors of the wrong dimension', () => {
    expect(() => store.write(1, new Float32Array(3))).toThrow(/dim 3 != 8/);
    expect(() => store.topK(new Float32Array(3), [1], 1)).toThrow(/dim 3 != 8/);
  });
});
