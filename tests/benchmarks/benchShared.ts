// Shared infrastructure for the RAG benchmarks: corpus-state stamping and
// baseline file IO. Used by rag-accuracy.test.ts (end-to-end) and
// retrieval-recall.test.ts (retrieval only).

import * as fs from 'fs';
import * as path from 'path';
import type { QuestionKind } from './questions';

export const BASELINE_SCHEMA_VERSION = 2;

// Snapshot of what the server was holding when a bench ran. Bench numbers are
// only comparable when these match: a recall regression measured against a
// half-re-embedded corpus is noise, not signal. `ann_vectors` is the truest
// embedding-progress indicator (the ANN file is the retrieval surface);
// `guides_indexed` is the indexer's checkpoint column.
export interface CorpusState {
  guides: number | null;
  games: number | null;
  chunks: number | null;
  guides_indexed: number | null;
  ann_vectors: number | null;
}

export async function fetchCorpusState(baseUrl: string): Promise<CorpusState | null> {
  try {
    const res = await fetch(`${baseUrl}/api/health/stats`);
    if (!res.ok) return null;
    const body = (await res.json()) as { corpus?: Partial<CorpusState> };
    if (!body?.corpus) return null;
    return {
      guides: body.corpus.guides ?? null,
      games: body.corpus.games ?? null,
      chunks: body.corpus.chunks ?? null,
      guides_indexed: body.corpus.guides_indexed ?? null,
      ann_vectors: body.corpus.ann_vectors ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Human-readable description of how the current corpus differs from the one
 * the baseline was written against. Empty array = no detectable drift.
 * Fields that are null on either side (older server, stats unavailable) are
 * skipped rather than treated as drift.
 */
export function describeCorpusDrift(baseline: CorpusState | null, current: CorpusState | null): string[] {
  if (!baseline) return ['baseline has no corpus stamp (pre-v2 baseline?)'];
  if (!current) return ['current corpus state unavailable (/api/health/stats has no corpus block)'];
  const drift: string[] = [];
  for (const key of Object.keys(baseline) as Array<keyof CorpusState>) {
    const b = baseline[key];
    const c = current[key];
    if (b === null || c === null || b === undefined || c === undefined) continue;
    if (b !== c) drift.push(`${key}: baseline=${b} current=${c} (Δ${c - b})`);
  }
  return drift;
}

export interface BaselineQuestionRecord {
  question: string;
  kind: QuestionKind;
  set: string;
  passed: boolean;
  matched_title: string | null;
  no_answer?: boolean;
  keyword_hits?: number;
}

export interface Baseline {
  schema_version: number;
  generated_at: string;
  /** Which RAG_BENCH_SET the baseline was written from ('dev' | 'holdout' | 'all'). */
  question_set: string;
  corpus: CorpusState | null;
  recall_floor_used?: number;
  questions: BaselineQuestionRecord[];
}

/**
 * Load a baseline, returning null when missing or schema-incompatible (with a
 * console warning). A null return degrades the caller to "no baseline" mode:
 * every question is enforced strictly, and the fix is a re-baseline run with
 * RAG_BENCH_WRITE_BASELINE=1.
 */
export function loadBaseline(filePath: string): Baseline | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const baseline = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Baseline;
    if (baseline.schema_version !== BASELINE_SCHEMA_VERSION) {
      console.warn(
        `[baseline] ${path.basename(filePath)} has schema_version ${baseline.schema_version}, ` +
          `expected ${BASELINE_SCHEMA_VERSION}; ignoring. Re-write it with RAG_BENCH_WRITE_BASELINE=1.`
      );
      return null;
    }
    return baseline;
  } catch (e) {
    console.warn(`[baseline] failed to load ${filePath}: ${(e as Error).message}`);
    return null;
  }
}

export function writeBaselineFile(filePath: string, baseline: Baseline): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(baseline, null, 2) + '\n');
}
