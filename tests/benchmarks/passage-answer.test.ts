// Passage benchmark — hits POST /api/guides/passages (the endpoint the MCP
// server's search_passages tool uses) and scores whether a returned passage
// CONTAINS the answer, at rank ≤ 8 and rank ≤ 20. "Contains" is judged on the
// excerpt each passage is trimmed to, since that is what a client model reads.
//
// This is the metric to tune retrieval against. The older recall benches score
// "a citation came from the right game", which a game-scoped search satisfies
// almost by construction; this one fails when the right game's table of
// contents is returned instead of the paragraph that answers the question.
//
// Each question is asked the way an agent client would ask it: the query text
// only, leaving game recognition to the server. Questions come from the shared
// set (questions.ts); only those with an ANSWER_PATTERNS entry are scored.
//
// Gated behind RAG_BENCH=1. Run with:
//
//   npm run rag:bench:passages
//   RAG_BENCH_SET=holdout npm run rag:bench:passages
//   RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all npm run rag:bench:passages
//
// Baseline: baselines/passage-answer.json. A question whose answer was within
// the top 8 in the baseline and no longer is counts as a regression and fails
// the run — unless the corpus has drifted from the baseline's stamp, in which
// case the run is informational (same rule as the other benches).

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { selectQuestions, ANSWER_PATTERNS, type BenchQuestion } from './questions';
import { fetchCorpusState, describeCorpusDrift, type CorpusState } from './benchShared';

const BASE_URL = process.env.RAG_BENCH_BASE_URL ?? 'http://localhost:3000';
const FETCH_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_FETCH_TIMEOUT_MS ?? '30000', 10);
const TEST_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_TEST_TIMEOUT_MS ?? String(FETCH_TIMEOUT_MS + 10_000), 10);
const INTER_QUESTION_DELAY_MS = parseInt(process.env.RAG_BENCH_DELAY_MS ?? '100', 10);
const IGNORE_CORPUS_DRIFT = process.env.RAG_BENCH_IGNORE_CORPUS_DRIFT === '1';
const WRITE_BASELINE = process.env.RAG_BENCH_WRITE_BASELINE === '1';
const QUESTION_SET = process.env.RAG_BENCH_SET ?? 'dev';
// Floor on answer-in-top-8. A coarse drift catch, not the regression signal
// (that is the per-question baseline). The measured rate at introduction was
// 75%; with ~24 questions one question is ~4 points.
const HIT8_FLOOR = parseFloat(process.env.RAG_BENCH_PASSAGE_FLOOR ?? '0.6');

const FETCH_K = 20;
const BASELINE_PATH = path.resolve(__dirname, 'baselines', 'passage-answer.json');
const BASELINE_SCHEMA_VERSION = 1;

interface PassageBaseline {
  schema_version: number;
  generated_at: string;
  question_set: string;
  corpus: CorpusState | null;
  questions: Array<{ question: string; set: string; rank: number | null }>;
}

interface ApiPassagesResponse {
  passages: Array<{ guide_title: string; game_title: string | null; content: string; excerpt: string }>;
  scope: { kind: 'game' | 'all_games'; games?: Array<{ title: string }> };
  timing_ms: { embed: number; retrieve: number; total: number };
}

interface Result {
  question: string;
  set: string;
  /** 1-based rank of the first passage containing the answer; null = not in the top 20. */
  rank: number | null;
  scope: string;
  totalMs: number;
}

const QUESTIONS: BenchQuestion[] = selectQuestions(QUESTION_SET).filter(q => ANSWER_PATTERNS[q.question]);

async function searchPassages(query: string): Promise<ApiPassagesResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/api/guides/passages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, top_k: FETCH_K }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as ApiPassagesResponse;
  } finally {
    clearTimeout(timer);
  }
}

function loadBaseline(): PassageBaseline | null {
  if (!fs.existsSync(BASELINE_PATH)) return null;
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf-8')) as PassageBaseline;
  return baseline.schema_version === BASELINE_SCHEMA_VERSION ? baseline : null;
}

const within = (rank: number | null, k: number): boolean => rank !== null && rank <= k;
const pct = (n: number, d: number): string => (d === 0 ? 'n/a' : `${n}/${d} = ${((100 * n) / d).toFixed(1)}%`);

describe.skipIf(process.env.RAG_BENCH !== '1')('Passage answer benchmark', () => {
  const results: Result[] = [];
  let corpus: CorpusState | null = null;

  beforeAll(async () => {
    const res = await fetch(`${BASE_URL}/api/health`).catch(e => {
      throw new Error(`server not reachable at ${BASE_URL}: ${e.message}`);
    });
    if (!res.ok) throw new Error(`/api/health returned ${res.status}; server not ready`);
    corpus = await fetchCorpusState(BASE_URL);
  });

  it.each(QUESTIONS.map(q => [q.question, q] as const))('%s', async (_label, q) => {
    const response = await searchPassages(q.question);
    const pattern = ANSWER_PATTERNS[q.question];
    // Scored on the ~700-character excerpt, which is what a client with a
    // small context reads, not on the full passage it was cut from.
    const index = response.passages.findIndex(p => pattern.test(p.excerpt));
    results.push({
      question: q.question,
      set: q.set,
      rank: index === -1 ? null : index + 1,
      scope: response.scope.kind === 'game' ? (response.scope.games?.[0]?.title ?? 'game') : 'ALL GAMES',
      totalMs: response.timing_ms.total,
    });
    if (INTER_QUESTION_DELAY_MS > 0) await new Promise(r => setTimeout(r, INTER_QUESTION_DELAY_MS));
  }, TEST_TIMEOUT_MS);

  it('summary', () => {
    const n = results.length;
    expect(n, 'no questions ran').toBeGreaterThan(0);
    const hit8 = results.filter(r => within(r.rank, 8)).length;
    const hit20 = results.filter(r => within(r.rank, FETCH_K)).length;
    const sorted = results.map(r => r.totalMs).sort((a, b) => a - b);

    console.warn('\n========== Passage answer benchmark ==========');
    console.warn(`server: ${BASE_URL}   set: ${QUESTION_SET}   corpus: ${JSON.stringify(corpus)}`);
    for (const r of results) {
      const where = r.rank === null ? `not in top ${FETCH_K}` : `rank ${r.rank}`;
      const mark = within(r.rank, 8) ? 'HIT ' : within(r.rank, FETCH_K) ? 'LATE' : 'MISS';
      console.warn(`  ${mark} [${r.set.padEnd(7)}] ${r.question.padEnd(72).slice(0, 72)} ${where.padEnd(16)} (${r.scope})`);
    }
    console.warn(`answer in top 8:  ${pct(hit8, n)}`);
    console.warn(`answer in top ${FETCH_K}: ${pct(hit20, n)}`);
    for (const set of ['dev', 'holdout']) {
      const subset = results.filter(r => r.set === set);
      if (subset.length > 0) {
        console.warn(`  ${set}: top 8 ${pct(subset.filter(r => within(r.rank, 8)).length, subset.length)}, top ${FETCH_K} ${pct(subset.filter(r => within(r.rank, FETCH_K)).length, subset.length)}`);
      }
    }
    console.warn(`latency: p50 ${sorted[Math.floor(n / 2)]}ms, max ${sorted[n - 1]}ms`);

    if (WRITE_BASELINE) {
      const baseline: PassageBaseline = {
        schema_version: BASELINE_SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        question_set: QUESTION_SET,
        corpus,
        questions: results.map(r => ({ question: r.question, set: r.set, rank: r.rank })),
      };
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
      console.warn(`baseline written: ${BASELINE_PATH}`);
      console.warn('==============================================\n');
      return;
    }

    const baseline = loadBaseline();
    let regressions: string[] = [];
    let informational = false;
    if (baseline) {
      const before = new Map(baseline.questions.map(b => [b.question, b.rank]));
      regressions = results
        .filter(r => before.has(r.question) && within(before.get(r.question)!, 8) && !within(r.rank, 8))
        .map(r => `${r.question} (rank ${before.get(r.question)} → ${r.rank ?? 'none'})`);
      const recoveries = results.filter(r => before.has(r.question) && !within(before.get(r.question)!, 8) && within(r.rank, 8));
      const drift = describeCorpusDrift(baseline.corpus, corpus);
      informational = drift.length > 0 && !IGNORE_CORPUS_DRIFT;
      console.warn(`baseline: ${baseline.generated_at} — regressions: ${regressions.length}, recoveries: ${recoveries.length}`);
      for (const r of regressions) console.warn(`  REGRESSED ${r}`);
      for (const r of recoveries) console.warn(`  RECOVERED ${r.question} (rank ${r.rank})`);
      if (informational) console.warn(`corpus drift — run is informational:\n  ${drift.join('\n  ')}`);
    } else {
      console.warn('no baseline — write one with RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all');
    }
    console.warn('==============================================\n');

    expect(hit8 / n, `answer-in-top-8 rate ${pct(hit8, n)} is under the floor ${HIT8_FLOOR}`).toBeGreaterThanOrEqual(HIT8_FLOOR);
    if (!informational) {
      expect(regressions, `questions whose answer left the top 8:\n${regressions.join('\n')}`).toEqual([]);
    }
  });
});
