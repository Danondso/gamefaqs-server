// Retrieval-only benchmark — hits POST /api/guides/retrieve (extraction +
// hybrid retrieval + sibling rescue, NO synthesis) and scores recall@K.
//
// This is the tuning tool. It is fast (no synth model in the loop, ~100ms
// pacing instead of 5s), deterministic (no LLM output variance), and measures
// exactly the layer that retrieval-code changes touch. The end-to-end bench
// (rag-accuracy.test.ts) stays as the smoke check that synthesis + refusal
// behavior hold up on top.
//
// Gated behind RAG_BENCH=1 like the e2e bench. Run with:
//
//   npm run rag:bench:retrieval
//
// Scoring by kind:
//   specific / ambiguous — pass = a top-K citation's canonical game_title
//                          (guide_title fallback for unlinked guides) matches
//                          the expectation.
//   unanswerable         — pass = the pipeline refused pre-synthesis
//                          (extraction failure / out of scope), i.e. it did
//                          NOT retrieve confidently for an unanswerable ask.
//   trick                — SKIPPED: false-premise handling is a synthesis
//                          behavior; retrieval fetching topical chunks for a
//                          trick question is correct, not a failure.
//
// Baseline: baselines/retrieval-recall.json, same schema + corpus-drift
// semantics as the e2e bench (drift demotes the run to informational).

import { describe, it, expect, beforeAll } from 'vitest';
import * as path from 'path';
import {
  selectQuestions,
  checkTitleRecall,
  type BenchQuestion,
  type QuestionKind,
} from './questions';
import {
  BASELINE_SCHEMA_VERSION,
  fetchCorpusState,
  describeCorpusDrift,
  loadBaseline,
  writeBaselineFile,
  type Baseline,
  type BaselineQuestionRecord,
  type CorpusState,
} from './benchShared';

const BASE_URL = process.env.RAG_BENCH_BASE_URL ?? 'http://localhost:3000';
const TOP_K = parseInt(process.env.RAG_BENCH_TOP_K ?? '8', 10);
const FETCH_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_FETCH_TIMEOUT_MS ?? '30000', 10);
const TEST_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_TEST_TIMEOUT_MS ?? String(FETCH_TIMEOUT_MS + 10_000), 10);
const RECALL_FLOOR = parseFloat(process.env.RAG_BENCH_RECALL_FLOOR ?? '0.55');
// No rate limiter on /retrieve and no synth model to protect — a token pause
// keeps the embed host comfortable, nothing more.
const INTER_QUESTION_DELAY_MS = parseInt(process.env.RAG_BENCH_DELAY_MS ?? '100', 10);
const IGNORE_CORPUS_DRIFT = process.env.RAG_BENCH_IGNORE_CORPUS_DRIFT === '1';
const QUESTION_SET = process.env.RAG_BENCH_SET ?? 'dev';
// /retrieve is admin-gated when the server runs with ADMIN_TOKEN set.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

const BASELINE_PATH = path.resolve(__dirname, 'baselines', 'retrieval-recall.json');
const WRITE_BASELINE = process.env.RAG_BENCH_WRITE_BASELINE === '1';

// Trick questions are a synthesis-layer test; see header.
const QUESTIONS: BenchQuestion[] = selectQuestions(QUESTION_SET).filter(q => q.kind !== 'trick');

interface ApiRetrieveCitation {
  guide_id: string;
  guide_title: string;
  game_id: string | null;
  game_title: string | null;
  chunk_id: string;
  chunk_index: number;
  excerpt: string;
  score: number;
}

interface ApiRetrieveResponse {
  citations: ApiRetrieveCitation[];
  extraction: { status: string; gameId?: string };
  refusal: { reason: string; answer: string } | null;
  game_id_used: string | null;
  timing_ms: { embed: number; retrieve: number };
}

interface RetrievalResult {
  question: string;
  kind: QuestionKind;
  set: string;
  passed: boolean;
  recallHit: boolean;
  matchedTitle: string | null;
  refusalReason: string | null;
  extractionStatus: string;
  gameCorrectTop1: boolean | null;
  topTitles: string[];
  embedMs: number;
  retrieveMs: number;
}

async function retrieve(question: string): Promise<ApiRetrieveResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ADMIN_TOKEN) headers['Authorization'] = `Bearer ${ADMIN_TOKEN}`;
    const res = await fetch(`${BASE_URL}/api/guides/retrieve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question, top_k: TOP_K }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`API ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as ApiRetrieveResponse;
  } finally {
    clearTimeout(timer);
  }
}

function computePassed(q: BenchQuestion, r: ApiRetrieveResponse, recallHit: boolean): boolean {
  switch (q.kind) {
    case 'specific':
    case 'ambiguous':
      return recallHit;
    case 'unanswerable':
      return r.refusal !== null;
    case 'trick':
      return true; // filtered out above; defensive
  }
}

function wilson95(hits: number, n: number): [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.96;
  const p = hits / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (center - margin) / denom), Math.min(1, (center + margin) / denom)];
}

const results: RetrievalResult[] = [];

const baseline: Baseline | null = loadBaseline(BASELINE_PATH);
const baselineByQuestion = new Map<string, BaselineQuestionRecord>();
if (baseline) {
  for (const q of baseline.questions) baselineByQuestion.set(q.question, q);
}

let currentCorpus: CorpusState | null = null;
let enforceContracts = true;

const RUN = process.env.RAG_BENCH === '1';

describe.skipIf(!RUN)('Retrieval recall benchmark', () => {
  beforeAll(async () => {
    const res = await fetch(`${BASE_URL}/api/health`).catch((e) => {
      throw new Error(`server not reachable at ${BASE_URL}: ${e.message}`);
    });
    if (!res.ok) throw new Error(`/api/health returned ${res.status}; aborting bench`);

    currentCorpus = await fetchCorpusState(BASE_URL);
    if (baseline && !WRITE_BASELINE) {
      const drift = describeCorpusDrift(baseline.corpus ?? null, currentCorpus);
      if (drift.length > 0 && !IGNORE_CORPUS_DRIFT) {
        enforceContracts = false;
        /* eslint-disable no-console */
        console.warn('\n########## CORPUS DRIFT — informational run ##########');
        for (const line of drift) console.warn(`  ${line}`);
        console.warn('Per-question and regression checks demoted to warnings.');
        console.warn('Re-baseline when the corpus settles: RAG_BENCH_WRITE_BASELINE=1');
        console.warn('######################################################\n');
        /* eslint-enable no-console */
      }
    }
  });

  it.each(QUESTIONS)(
    '$question',
    async (q) => {
      if (INTER_QUESTION_DELAY_MS > 0) {
        await new Promise((r) => setTimeout(r, INTER_QUESTION_DELAY_MS));
      }
      const resp = await retrieve(q.question);
      const recall = checkTitleRecall(q, resp.citations);
      const passed = computePassed(q, resp, recall.hit);
      const top = resp.citations[0];
      const gameCorrectTop1 =
        q.kind === 'specific' && q.expectedTitleRegex
          ? !!top && q.expectedTitleRegex.test(top.game_title ?? top.guide_title ?? '')
          : null;

      results.push({
        question: q.question,
        kind: q.kind,
        set: q.set,
        passed,
        recallHit: recall.hit,
        matchedTitle: recall.matchedTitle,
        refusalReason: resp.refusal?.reason ?? null,
        extractionStatus: resp.extraction?.status ?? 'unknown',
        gameCorrectTop1,
        topTitles: resp.citations.slice(0, 3).map((c) => c.game_title ?? c.guide_title),
        embedMs: resp.timing_ms.embed,
        retrieveMs: resp.timing_ms.retrieve,
      });

      if (WRITE_BASELINE || !enforceContracts) return;

      const baselineExpect = baselineByQuestion.get(q.question);
      const enforce = baselineExpect === undefined || baselineExpect.passed === true;
      if (!enforce) return;

      const ctx =
        `\nKind: ${q.kind} (set: ${q.set})` +
        `\nQuestion: ${q.question}` +
        `\nExtraction: ${resp.extraction?.status}` +
        `\nRefusal: ${resp.refusal ? resp.refusal.reason : 'none'}` +
        `\nTop citation game titles: ${JSON.stringify(resp.citations.slice(0, 3).map((c) => c.game_title ?? c.guide_title))}` +
        (baselineExpect ? `\nBaseline: previously PASSED (regression).` : `\nBaseline: question is new (no prior state).`);

      expect(passed, `Retrieval-layer expectation failed.${ctx}`).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it('summary', () => {
    const total = results.length;
    if (total === 0) {
      expect(total).toBeGreaterThan(0);
      return;
    }

    const byKind = (k: QuestionKind) => results.filter((r) => r.kind === k);
    const specifics = byKind('specific');
    const recallable = [...specifics, ...byKind('ambiguous')];
    const recallHits = recallable.filter((r) => r.recallHit).length;
    const recallRate = recallable.length > 0 ? recallHits / recallable.length : 0;
    const [lo, hi] = wilson95(recallHits, recallable.length);
    const unanswerables = byKind('unanswerable');
    const unansPasses = unanswerables.filter((r) => r.passed).length;
    const top1Correct = specifics.filter((r) => r.gameCorrectTop1 === true).length;
    const avgEmbed = results.reduce((s, r) => s + r.embedMs, 0) / total;
    const avgRetrieve = results.reduce((s, r) => s + r.retrieveMs, 0) / total;

    /* eslint-disable no-console */
    console.warn('\n========== Retrieval recall summary ==========');
    console.warn(`question set: ${QUESTION_SET} (${total} questions, trick excluded)${enforceContracts ? '' : '  [INFORMATIONAL — corpus drift]'}`);
    console.warn(
      `recall@${TOP_K} (specific+ambiguous): ${recallHits}/${recallable.length} = ${(recallRate * 100).toFixed(1)}% ` +
        `(95% CI: ${(lo * 100).toFixed(1)}–${(hi * 100).toFixed(1)}%)`
    );
    console.warn(`specific top-1 game-correct:  ${top1Correct}/${specifics.length}`);
    console.warn(`unanswerable refused:         ${unansPasses}/${unanswerables.length}`);
    console.warn(`avg embed ${avgEmbed.toFixed(0)}ms, avg retrieve ${avgRetrieve.toFixed(0)}ms`);
    console.warn('----------------------------------------------');
    for (const r of results) {
      const status = r.passed ? 'PASS' : 'FAIL';
      const title = r.matchedTitle
        ? `→ "${r.matchedTitle.slice(0, 45)}"`
        : r.refusalReason
          ? `(refused: ${r.refusalReason})`
          : `(top: "${r.topTitles[0]?.slice(0, 45) ?? ''}")`;
      console.warn(`  ${status}  [${r.kind.padEnd(12)}|${r.set.padEnd(7)}] ${r.question.slice(0, 58).padEnd(58)} ${title}`);
    }
    console.warn('==============================================\n');
    /* eslint-enable no-console */

    const questionRecords: BaselineQuestionRecord[] = results.map((r) => ({
      question: r.question,
      kind: r.kind,
      set: r.set,
      passed: r.passed,
      matched_title: r.matchedTitle,
    }));

    if (WRITE_BASELINE) {
      const data: Baseline = {
        schema_version: BASELINE_SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        question_set: QUESTION_SET,
        corpus: currentCorpus,
        recall_floor_used: RECALL_FLOOR,
        questions: questionRecords,
      };
      writeBaselineFile(BASELINE_PATH, data);
      // eslint-disable-next-line no-console
      console.warn(`[baseline] wrote ${results.length} entries (set=${QUESTION_SET}, corpus ${currentCorpus ? 'stamped' : 'UNAVAILABLE'}) → ${BASELINE_PATH}`);
      return;
    }

    if (baseline) {
      const regressions = results.filter((r) => {
        const b = baselineByQuestion.get(r.question);
        return b?.passed === true && !r.passed;
      });
      const recoveries = results.filter((r) => {
        const b = baselineByQuestion.get(r.question);
        return b?.passed === false && r.passed;
      });
      /* eslint-disable no-console */
      console.warn('---------- baseline diff ----------');
      console.warn(`baseline: ${baseline.questions.length} questions (set=${baseline.question_set}), generated ${baseline.generated_at}`);
      console.warn(`regressions: ${regressions.length}`);
      for (const r of regressions) console.warn(`  - [${r.kind}] ${r.question}`);
      console.warn(`recoveries: ${recoveries.length}`);
      for (const r of recoveries) console.warn(`  + [${r.kind}] ${r.question}`);
      console.warn('-----------------------------------\n');
      /* eslint-enable no-console */

      if (enforceContracts) {
        expect(
          regressions.length,
          `${regressions.length} retrieval regression(s) vs baseline:\n` +
            regressions.map((r) => `  - [${r.kind}] ${r.question}`).join('\n') +
            `\nIf intentional, re-baseline with RAG_BENCH_WRITE_BASELINE=1.`
        ).toBe(0);
      }
    } else {
      // eslint-disable-next-line no-console
      console.warn(`[baseline] no usable baseline at ${BASELINE_PATH}; create one with RAG_BENCH_WRITE_BASELINE=1`);
    }

    expect(
      recallRate,
      `Aggregate retrieval recall ${(recallRate * 100).toFixed(1)}% < floor ${(RECALL_FLOOR * 100).toFixed(0)}%`
    ).toBeGreaterThanOrEqual(RECALL_FLOOR);
  });
});
