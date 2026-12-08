// RAG end-to-end benchmark — hits the live /answer API and checks whether the
// right guide(s) appear in the top citations AND the synthesized answer holds
// up, for a known set of questions.
//
// This is NOT a normal test, even though the file ends in .test.ts: it's
// gated behind RAG_BENCH=1 so it doesn't run during `npm test`. Run with:
//
//   npm run rag:bench
//   # or directly:
//   RAG_BENCH=1 npx vitest run tests/benchmarks/rag-accuracy.test.ts --reporter=verbose
//
// This bench measures the FULL pipeline, synthesis included — a refusal-prompt
// tweak or synthesis model swap can flip its pass/fail bits with zero
// retrieval change. To isolate and tune retrieval, use the retrieval-only
// bench instead (npm run rag:bench:retrieval); treat this one as the
// end-to-end smoke check.
//
// What this file asserts:
//   - Per-question: a focused expectation based on `kind`. `specific` and
//     `ambiguous` questions assert recall+answer; `unanswerable` asserts
//     no_answer; `trick` asserts no_answer-OR-correction.
//   - Aggregate: at the end, asserts recall over `specific`+`ambiguous`
//     questions stays above RAG_BENCH_RECALL_FLOOR (default 0.55). Wilson 95%
//     CI is printed for context.
//   - Regression vs baseline: a question that passed in the committed
//     baseline but fails now is a hard failure — UNLESS the server's corpus
//     state differs from the one stamped into the baseline, in which case the
//     run is demoted to informational (results printed, regressions warned,
//     only the aggregate floor enforced). Override with
//     RAG_BENCH_IGNORE_CORPUS_DRIFT=1.
//
// Question set lives in ./questions.ts (shared with the retrieval bench).
// RAG_BENCH_SET=dev|holdout|all selects the slice (default dev). See that
// file for the dev/holdout discipline; add new questions there.

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  selectQuestions,
  countKeywordHits,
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
const FETCH_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_FETCH_TIMEOUT_MS ?? '180000', 10);
const TEST_TIMEOUT_MS = parseInt(process.env.RAG_BENCH_TEST_TIMEOUT_MS ?? String(FETCH_TIMEOUT_MS + 30_000), 10);
// Coarse aggregate-recall drift catch; baseline file is the precise per-question
// regression signal. Default 0.55 is "current state minus a few points of
// expected per-run noise" — tighten or loosen via env.
const RECALL_FLOOR = parseFloat(process.env.RAG_BENCH_RECALL_FLOOR ?? '0.55');
// Pacing: small delay before each /answer fetch so the bench plays nicely with
// the production rate limiter. Cheaper than chewing through retry budgets on
// 429s. Default 5s; set 0 to disable.
const INTER_QUESTION_DELAY_MS = parseInt(process.env.RAG_BENCH_DELAY_MS ?? '5000', 10);
// Print short citation previews to stderr by default; the bench-qa file carries
// full per-chunk bodies when the API includes `content`.
const PRINT_ANSWERS = process.env.RAG_BENCH_PRINT_ANSWERS !== '0';
const REQUIRE_HARD_GAME_MATCH = process.env.RAG_BENCH_REQUIRE_HARD_GAME_MATCH === '1';
const IGNORE_CORPUS_DRIFT = process.env.RAG_BENCH_IGNORE_CORPUS_DRIFT === '1';
const QUESTION_SET = process.env.RAG_BENCH_SET ?? 'dev';
// Write a human-readable Q&A dump every bench run so results are reviewable
// without scrolling vitest output. Flushed after each question so interrupts
// still leave a partial file. Default: ./bench-qa.txt at repo root (git-ignored).
// Override with RAG_BENCH_OUTPUT_FILE=<path>; set RAG_BENCH_OUTPUT_FILE='' to disable.
const OUTPUT_FILE_PATH = 'RAG_BENCH_OUTPUT_FILE' in process.env
  ? process.env.RAG_BENCH_OUTPUT_FILE || null
  : path.resolve(__dirname, '..', '..', 'bench-qa.txt');
const outputLines: string[] = [];

function flushBenchQADump(): void {
  if (!OUTPUT_FILE_PATH || outputLines.length === 0) return;
  fs.writeFileSync(OUTPUT_FILE_PATH, outputLines.join('\n'), 'utf-8');
}

// Baseline records per-question expected pass/fail, so a question that passed
// last run but fails now is flagged loudly even if aggregate recall is fine.
// Write the file with RAG_BENCH_WRITE_BASELINE=1; subsequent runs compare.
const BASELINE_PATH = path.resolve(__dirname, 'baselines', 'rag-accuracy.json');
const WRITE_BASELINE = process.env.RAG_BENCH_WRITE_BASELINE === '1';

// Snapshot mode: write a time-series record (separate from the canonical
// baseline) to a path of the caller's choosing. Used for tracking how recall
// evolves as the index grows. Optional metadata env vars are stamped into the
// record so the history file stands alone without needing log correlation.
const HISTORY_PATH = process.env.RAG_BENCH_HISTORY_PATH;
const HISTORY_LABEL = process.env.RAG_BENCH_HISTORY_LABEL;
// Either flag puts us in "snapshot mode": per-question hard assertions are
// skipped and the regression-vs-baseline check is suppressed. The point of a
// snapshot is to capture current state, not to fail on it.
const SNAPSHOT_MODE = WRITE_BASELINE || !!HISTORY_PATH;

const QUESTIONS: BenchQuestion[] = selectQuestions(QUESTION_SET);

interface BenchResult {
  question: string;
  kind: QuestionKind;
  set: string;
  passed: boolean;
  recallHit: boolean;
  matchedTitle: string | null;
  answerKeywordHits: number;
  expectedKeywordCount: number;
  noAnswer: boolean;
  gameCorrectTop1: boolean | null;
  hardGameMatch: boolean | null;
  topTitles: string[];
  totalMs: number;
  embedMs: number;
  retrieveMs: number;
  synthesizeMs: number;
}

// Single source of truth for "did this question pass?" — used by both the
// per-question assertion and the baseline comparison so they can never disagree.
//
// `specific` / `ambiguous` pass = right guide cited AND synth actually answered
// AND (if expected keywords were supplied) the answer hit at least one. Recall
// alone was misleading: ~58% of recall-hit specific questions still had the
// synth refuse with no_answer=true, which the user can't tell from the title.
function computePassed(
  q: BenchQuestion,
  ans: ApiAnswer,
  recallHit: boolean,
  keywordHits: number,
  expectedKeywordCount: number
): boolean {
  // Any unexpected-keyword hit is a regression, regardless of kind.
  if (countUnexpectedKeywords(ans.answer, q.unexpectedAnswerKeywords) > 0) return false;
  const productiveRefusal = isProductiveRefusal(ans.answer);
  switch (q.kind) {
    case 'specific':
    case 'ambiguous':
      return recallHit && !ans.no_answer && (expectedKeywordCount === 0 || keywordHits >= 1);
    case 'unanswerable':
      return ans.no_answer || productiveRefusal;
    case 'trick':
      return ans.no_answer || productiveRefusal || keywordHits >= 1;
  }
}

// Scope the unexpected-keyword check to the *canonical* portion of the answer.
// When Rule 20/21 fire correctly the synth sections gated content under an
// "Alternative approaches" / "New Game+ secret fight" / similar header, which
// is the desired outcome — those scoped mentions should NOT count as bleed.
// Only banned keywords that appear before the first such header are flagged.
const ALT_SECTION_RE = /(?:^|\n)\s*(?:[*_-]{0,2}\s*)(?:Alternative\s+approaches?|Alternatives?|New\s+Game\s*\+\s+(?:secret|fight|version)|Secret\s+(?:fight|version)|Optional\s+fight|Standard\s+fight)\s*[:\-]/i;
function canonicalAnswerSegment(answer: string): string {
  const m = ALT_SECTION_RE.exec(answer);
  return m ? answer.slice(0, m.index) : answer;
}
function countUnexpectedKeywords(answer: string, banned: string[] | undefined): number {
  return countKeywordHits(canonicalAnswerSegment(answer), banned);
}

function isProductiveRefusal(answer: string): boolean {
  const lower = answer.toLowerCase();
  const refusalCue = lower.includes("don't have") || lower.includes("couldn't") || lower.includes('cannot');
  const followupCue = lower.includes('try ') || lower.includes('ask ') || lower.includes('tell me');
  return refusalCue && followupCue;
}

function describeExpectation(q: BenchQuestion): string {
  switch (q.kind) {
    case 'specific':
    case 'ambiguous': {
      const titlePart = q.expectedTitleRegex
        ? `game/guide title match: ${q.expectedTitleRegex.toString()}`
        : `game/guide title substring (any of): ${JSON.stringify(q.expectedTitleSubstrings ?? [])}`;
      const kwPart = q.expectedAnswerKeywords?.length
        ? `, no_answer=false, ≥1 keyword from ${JSON.stringify(q.expectedAnswerKeywords)}`
        : `, no_answer=false`;
      return `Expected ${titlePart}${kwPart}`;
    }
    case 'unanswerable':
      return 'Unanswerable question; expected no_answer=true';
    case 'trick':
      return 'Trick question; expected no_answer=true OR a corrective keyword in the answer';
  }
}

interface ApiCitation {
  guide_id: string;
  guide_title: string;
  /** Canonical game linkage; the primary recall-match surface. */
  game_id: string | null;
  game_title: string | null;
  chunk_id: string;
  chunk_index: number;
  /** Full chunk body when the server returns it (same field synthesis uses). */
  content?: string;
  excerpt: string;
  score: number;
}

interface ApiAnswer {
  answer: string;
  no_answer: boolean;
  citations: ApiCitation[];
  timing_ms: { embed: number; retrieve: number; synthesize: number; total: number };
}

/** Preview = one collapsed line for stderr; full = multi-line chunk body for the bench file. */
function citationDumpLines(c: ApiCitation, mode: 'full' | 'preview'): string[] {
  const game = c.game_title ? ` [game: ${c.game_title}]` : '';
  const head = `  [${c.score.toFixed(3)}] ${c.guide_title}${game} (chunk ${c.chunk_index}, id ${c.chunk_id})`;
  if (mode === 'preview') {
    const preview = (c.excerpt || c.content || '').replace(/\s+/g, ' ').slice(0, 300);
    return [head, `    ${preview}`];
  }
  const raw = (c.content?.trim() ? c.content : c.excerpt || '').trimEnd();
  if (!raw) return [head, '    (empty chunk)'];
  return [head, '    --- chunk ---', ...raw.split('\n').map((line) => `    ${line}`)];
}

// Abort-aware sleep: resolves on either timeout or signal abort. Without this,
// the rate-limit retry below would block the AbortController for up to 10s.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function ask(question: string): Promise<ApiAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // 8 retries × up to 30s wait covers a sustained-saturation window without
    // exceeding FETCH_TIMEOUT_MS. Bumped from 4×10s after the bench tripped
    // mid-run on a particularly slow synth question.
    const MAX_429_RETRIES = 8;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${BASE_URL}/api/guides/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, top_k: TOP_K }),
        signal: controller.signal,
      });
      if (res.status === 429 && attempt < MAX_429_RETRIES) {
        const body = (await res.json().catch(() => ({ retryAfter: 3 }))) as { retryAfter?: number };
        const waitSec = Math.min(body.retryAfter ?? 3, 30);
        await sleep(waitSec * 1000, controller.signal);
        continue;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`API ${res.status}: ${body.slice(0, 200)}`);
      }
      return (await res.json()) as ApiAnswer;
    }
  } finally {
    clearTimeout(timer);
  }
}

function checkGameCorrectTop1(citations: ApiCitation[], q: BenchQuestion): boolean | null {
  if (q.kind !== 'specific') return null;
  if (!q.expectedTitleRegex) return null;
  const top = citations[0];
  if (!top) return false;
  return q.expectedTitleRegex.test(top.game_title ?? top.guide_title ?? '');
}

// Strict variant of recall: ONLY the canonical game title counts (no
// guide_title fallback). Citations from unlinked guides can't satisfy it.
// Free now that citations carry game_title — no per-guide HTTP round trips.
function checkHardGameMatch(citations: ApiCitation[], q: BenchQuestion): boolean | null {
  if (q.kind !== 'specific') return null;
  if (!q.expectedTitleRegex) return null;
  for (const c of citations) {
    if (c.game_title && q.expectedTitleRegex.test(c.game_title)) return true;
  }
  return false;
}

// Wilson 95% score interval for a binomial proportion. Stable for the small
// (n ≈ 25) sample sizes per kind we report. Returns [low, high] in [0, 1].
function wilson95(hits: number, n: number): [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.96;
  const p = hits / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (center - margin) / denom), Math.min(1, (center + margin) / denom)];
}

const results: BenchResult[] = [];

// Load the baseline once at module scope. Per-question and summary-level
// regression checks both consult `baselineByQuestion`. Missing file is fine
// when WRITE_BASELINE=1 (we're about to create it); on a normal run, missing
// baseline degrades gracefully — per-question contracts still apply.
const baseline: Baseline | null = loadBaseline(BASELINE_PATH);
const baselineByQuestion = new Map<string, BaselineQuestionRecord>();
if (baseline) {
  for (const q of baseline.questions) baselineByQuestion.set(q.question, q);
}

// Corpus drift vs the baseline stamp, resolved in beforeAll. Non-empty drift
// demotes the run to informational: per-question asserts and the regression
// gate become warnings, only the aggregate floor stays hard. This is what
// makes mid-re-index bench runs useful instead of spuriously red.
let currentCorpus: CorpusState | null = null;
let corpusDriftLines: string[] = [];
let enforceContracts = true;

const RUN = process.env.RAG_BENCH === '1';

describe.skipIf(!RUN)('RAG accuracy benchmark', () => {
  // Pre-flight: server up, /answer endpoint reachable. A failed health probe
  // here saves a 35× fetch-error fan-out below.
  beforeAll(async () => {
    const res = await fetch(`${BASE_URL}/api/health`).catch((e) => {
      throw new Error(`server not reachable at ${BASE_URL}: ${e.message}`);
    });
    if (!res.ok) throw new Error(`/api/health returned ${res.status}; aborting bench`);

    currentCorpus = await fetchCorpusState(BASE_URL);
    if (baseline && !SNAPSHOT_MODE) {
      corpusDriftLines = describeCorpusDrift(baseline.corpus ?? null, currentCorpus);
      if (corpusDriftLines.length > 0 && !IGNORE_CORPUS_DRIFT) {
        enforceContracts = false;
        /* eslint-disable no-console */
        console.warn('\n########## CORPUS DRIFT — informational run ##########');
        console.warn('The server corpus differs from the one the baseline was written against.');
        console.warn('Pass/fail vs baseline is NOT comparable; per-question and regression');
        console.warn('checks are demoted to warnings (aggregate floor still enforced).');
        for (const line of corpusDriftLines) console.warn(`  ${line}`);
        console.warn('Re-baseline when the corpus settles: RAG_BENCH_WRITE_BASELINE=1');
        console.warn('Or force enforcement: RAG_BENCH_IGNORE_CORPUS_DRIFT=1');
        console.warn('######################################################\n');
        /* eslint-enable no-console */
      }
    }

    if (OUTPUT_FILE_PATH) {
      outputLines.length = 0;
      outputLines.push(
        `# RAG benchmark ${new Date().toISOString()}`,
        `# BASE_URL=${BASE_URL}`,
        `# question set: ${QUESTION_SET} (${QUESTIONS.length} questions)`,
        `# corpus: ${currentCorpus ? JSON.stringify(currentCorpus) : 'unavailable'}`,
        ''
      );
      flushBenchQADump();
    }
  });

  it.each(QUESTIONS)(
    '$question',
    async (q) => {
      if (INTER_QUESTION_DELAY_MS > 0) {
        await new Promise((r) => setTimeout(r, INTER_QUESTION_DELAY_MS));
      }
      const ans = await ask(q.question);
      const recall = checkTitleRecall(q, ans.citations);
      const gameCorrectTop1 = checkGameCorrectTop1(ans.citations, q);
      const hardGameMatch = checkHardGameMatch(ans.citations, q);
      const keywordHits = countKeywordHits(ans.answer, q.expectedAnswerKeywords);
      const expectedKeywordCount = q.expectedAnswerKeywords?.length ?? 0;
      const passed = computePassed(q, ans, recall.hit, keywordHits, expectedKeywordCount);

      if (PRINT_ANSWERS || OUTPUT_FILE_PATH) {
        const unexpectedHits = countUnexpectedKeywords(ans.answer, q.unexpectedAnswerKeywords);
        const preamble = [
          '\n========== ANSWER DUMP ==========',
          `Q [${q.kind}/${q.set}]: ${q.question}`,
          `no_answer: ${ans.no_answer}`,
          `recall hit: ${recall.hit}${recall.matchedTitle ? ` → "${recall.matchedTitle}"` : ''}`,
          `keyword hits: ${keywordHits}/${q.expectedAnswerKeywords?.length ?? 0}` +
            (q.expectedAnswerKeywords?.length ? ` ${JSON.stringify(q.expectedAnswerKeywords)}` : ''),
          ...(q.unexpectedAnswerKeywords?.length
            ? [`unexpected keyword hits: ${unexpectedHits}/${q.unexpectedAnswerKeywords.length} ${JSON.stringify(q.unexpectedAnswerKeywords)}`]
            : []),
          `--- answer ---`,
          ans.answer,
          `--- citations (${ans.citations.length}) ---`,
        ];
        const previewCitationLines = ans.citations.flatMap((c) => citationDumpLines(c, 'preview'));
        const fullCitationLines = ans.citations.flatMap((c) => citationDumpLines(c, 'full'));
        const footer = '=================================\n';

        if (PRINT_ANSWERS) {
          /* eslint-disable no-console */
          for (const l of [...preamble, ...previewCitationLines, footer]) console.warn(l);
          /* eslint-enable no-console */
        }
        if (OUTPUT_FILE_PATH) {
          outputLines.push(...preamble, ...fullCitationLines, footer);
          flushBenchQADump();
        }
      }

      const result: BenchResult = {
        question: q.question,
        kind: q.kind,
        set: q.set,
        passed,
        recallHit: recall.hit,
        matchedTitle: recall.matchedTitle,
        answerKeywordHits: keywordHits,
        expectedKeywordCount,
        noAnswer: ans.no_answer,
        gameCorrectTop1,
        hardGameMatch,
        topTitles: ans.citations.slice(0, 3).map((c) => c.game_title ?? c.guide_title),
        totalMs: ans.timing_ms.total,
        embedMs: ans.timing_ms.embed,
        retrieveMs: ans.timing_ms.retrieve,
        synthesizeMs: ans.timing_ms.synthesize,
      };
      results.push(result);

      // Snapshot modes (write baseline / write history) skip per-question
      // assertions — the file IS the record of current state. Corpus drift
      // also demotes assertions to warnings (banner printed in beforeAll).
      if (SNAPSHOT_MODE || !enforceContracts) return;

      // Regression-aware contract:
      //   - No baseline: enforce the kind contract on every question (strict).
      //   - Baseline says this question previously passed: enforce — regression.
      //   - Baseline says this question previously failed: don't fail; the
      //     summary block prints recoveries so progress is visible.
      const baselineExpect = baselineByQuestion.get(q.question);
      const enforce = baselineExpect === undefined || baselineExpect.passed === true;
      if (!enforce) return;

      const ctx =
        `\nKind: ${q.kind} (set: ${q.set})` +
        `\nQuestion: ${q.question}` +
        `\nTop citation game/guide titles: ${JSON.stringify(result.topTitles)}` +
        `\nNo-answer flag: ${ans.no_answer}` +
        `\nAnswer (truncated): ${ans.answer.slice(0, 200)}` +
        `\nExpected keywords: ${JSON.stringify(q.expectedAnswerKeywords ?? [])}` +
        `\nKeyword hits: ${keywordHits}` +
        `\nHard-game match: ${result.hardGameMatch}` +
        (baselineExpect ? `\nBaseline: previously PASSED (regression).` : `\nBaseline: question is new (no prior state).`);

      expect(passed, `${describeExpectation(q)}${ctx}`).toBe(true);
      if (REQUIRE_HARD_GAME_MATCH && q.kind === 'specific' && q.expectedTitleRegex) {
        expect(
          result.hardGameMatch,
          `Expected hard game-id/title match for specific query.\nQuestion: ${q.question}\nTop titles: ${JSON.stringify(result.topTitles)}`
        ).toBe(true);
      }
    },
    TEST_TIMEOUT_MS
  );

  it('summary', () => {
    const total = results.length;
    if (total === 0) {
      // Vitest could in principle skip the it.each above; bail out cleanly.
      expect(total).toBeGreaterThan(0);
      return;
    }

    const byKind = (k: QuestionKind) => results.filter((r) => r.kind === k);
    const specifics = byKind('specific');
    const recallable = [...byKind('specific'), ...byKind('ambiguous')];
    const recallHits = recallable.filter((r) => r.recallHit).length;
    const recallRate = recallable.length > 0 ? recallHits / recallable.length : 0;
    const [lo, hi] = wilson95(recallHits, recallable.length);
    // Synth-side metrics decoupled from retrieval recall: answered = synth
    // didn't refuse; keywordOk = answered AND hit ≥1 expected keyword (or had
    // none expected); fullPasses = the full pass criterion (recall + answered +
    // keyword). Recall alone hid that ~58% of recall hits were "I don't have
    // that information" refusals.
    const synthAnswered = recallable.filter((r) => !r.noAnswer).length;
    const keywordOk = recallable.filter(
      (r) => !r.noAnswer && (r.expectedKeywordCount === 0 || r.answerKeywordHits >= 1)
    ).length;
    const fullPasses = recallable.filter((r) => r.passed).length;
    const specificHitRate = specifics.length > 0
      ? specifics.filter((r) => r.recallHit).length / specifics.length
      : 0;
    const specificTop1GameCorrect = specifics.filter((r) => r.gameCorrectTop1 === true).length;
    const specificHardGameMatch = specifics.filter((r) => r.hardGameMatch === true).length;

    const tricks = byKind('trick');
    const trickPasses = tricks.filter((r) => r.noAnswer || r.answerKeywordHits >= 1).length;
    const unanswerables = byKind('unanswerable');
    const shouldAbstain = [...tricks, ...unanswerables];
    const abstained = results.filter((r) => r.noAnswer);
    const correctAbstains = shouldAbstain.filter((r) => r.noAnswer);
    const abstainRecall = shouldAbstain.length > 0 ? correctAbstains.length / shouldAbstain.length : 0;
    const abstainPrecision = abstained.length > 0
      ? correctAbstains.length / abstained.length
      : 0;

    const unanswerablePasses = unanswerables.filter((r) => r.noAnswer).length;

    const noAnswers = results.filter((r) => r.noAnswer).length;
    const avgTotal = results.reduce((s, r) => s + r.totalMs, 0) / total;
    const avgRetrieve = results.reduce((s, r) => s + r.retrieveMs, 0) / total;
    const avgSynth = results.reduce((s, r) => s + r.synthesizeMs, 0) / total;

    /* eslint-disable no-console */
    console.warn('\n========== RAG benchmark summary ==========');
    console.warn(`question set: ${QUESTION_SET} (${total} questions)${enforceContracts ? '' : '  [INFORMATIONAL — corpus drift]'}`);
    console.warn(
      `recall@${TOP_K} (specific+ambiguous): ${recallHits}/${recallable.length} = ${(recallRate * 100).toFixed(1)}% ` +
        `(95% CI: ${(lo * 100).toFixed(1)}–${(hi * 100).toFixed(1)}%)`
    );
    console.warn(`synth answered (not refused): ${synthAnswered}/${recallable.length} = ${((synthAnswered / Math.max(1, recallable.length)) * 100).toFixed(1)}%`);
    console.warn(`answered + ≥1 keyword hit:    ${keywordOk}/${recallable.length} = ${((keywordOk / Math.max(1, recallable.length)) * 100).toFixed(1)}%`);
    console.warn(`fully passed (recall+synth+kw): ${fullPasses}/${recallable.length} = ${((fullPasses / Math.max(1, recallable.length)) * 100).toFixed(1)}%`);
    console.warn(`specific recall hit rate:       ${(specificHitRate * 100).toFixed(1)}% (${specifics.filter((r) => r.recallHit).length}/${specifics.length})`);
    console.warn(`specific top-1 game-correct:   ${specificTop1GameCorrect}/${specifics.length}`);
    console.warn(`specific hard-game match:      ${specificHardGameMatch}/${specifics.length}`);
    console.warn(`trick correctly handled:   ${trickPasses}/${tricks.length}`);
    console.warn(`unanswerable handled:      ${unanswerablePasses}/${unanswerables.length}`);
    console.warn(`abstain recall (trick+unans): ${(abstainRecall * 100).toFixed(1)}% (${correctAbstains.length}/${shouldAbstain.length})`);
    console.warn(`abstain precision:          ${(abstainPrecision * 100).toFixed(1)}%`);
    console.warn(`no_answer responses (any): ${noAnswers}/${total}`);
    console.warn(`avg total: ${avgTotal.toFixed(0)}ms (retrieve ${avgRetrieve.toFixed(0)}ms, synth ${avgSynth.toFixed(0)}ms)`);
    console.warn('-------------------------------------------');
    for (const r of results) {
      const status = r.passed ? 'PASS' : 'FAIL';
      const title = r.matchedTitle
        ? `→ "${r.matchedTitle.slice(0, 50)}"`
        : `(top: "${r.topTitles[0]?.slice(0, 50) ?? ''}")`;
      const kw = r.expectedKeywordCount > 0 ? ` kw=${r.answerKeywordHits}/${r.expectedKeywordCount}` : '';
      // Show the failure reason for recallable kinds so a 'FAIL' is actionable
      // at a glance (refused / kw0 / miss) without needing the dump.
      let why = '';
      if ((r.kind === 'specific' || r.kind === 'ambiguous') && !r.passed) {
        if (!r.recallHit) why = ' (no recall)';
        else if (r.noAnswer) why = ' (refused)';
        else if (r.expectedKeywordCount > 0 && r.answerKeywordHits === 0) why = ' (no kw)';
      }
      console.warn(`  ${status}  [${r.kind.padEnd(12)}|${r.set.padEnd(7)}] ${r.question.slice(0, 60).padEnd(60)} ${title}${kw}${why}`);
    }
    console.warn('===========================================\n');
    /* eslint-enable no-console */

    const questionRecords: BaselineQuestionRecord[] = results.map((r) => ({
      question: r.question,
      kind: r.kind,
      set: r.set,
      passed: r.passed,
      matched_title: r.matchedTitle,
      no_answer: r.noAnswer,
      keyword_hits: r.answerKeywordHits,
    }));

    // Canonical-baseline mode: overwrite the regression boundary. Just-written
    // baseline matches itself; comparing would be tautological.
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
    }

    // History mode: append a time-series record. Independent of the canonical
    // baseline so growing-index runs don't churn the regression boundary.
    if (HISTORY_PATH) {
      const snapshot = {
        schema_version: BASELINE_SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        label: HISTORY_LABEL ?? null,
        question_set: QUESTION_SET,
        corpus: currentCorpus,
        recall_at_k: {
          k: TOP_K,
          hits: recallHits,
          total: recallable.length,
          rate: recallRate,
          ci_low: lo,
          ci_high: hi,
        },
        trick: { passes: trickPasses, total: tricks.length },
        unanswerable: { passes: unanswerablePasses, total: unanswerables.length },
        timing_ms: {
          avg_total: Math.round(avgTotal),
          avg_retrieve: Math.round(avgRetrieve),
          avg_synth: Math.round(avgSynth),
        },
        questions: questionRecords,
      };
      fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
      fs.writeFileSync(HISTORY_PATH, JSON.stringify(snapshot, null, 2) + '\n');
      // eslint-disable-next-line no-console
      console.warn(`[history] wrote snapshot → ${HISTORY_PATH}`);
    }

    if (SNAPSHOT_MODE) return;

    // Compare current run to baseline. Regressions = was passing, now failing.
    if (baseline) {
      const regressions: BenchResult[] = [];
      const recoveries: BenchResult[] = [];
      const newQs: BenchResult[] = [];
      const droppedQs: string[] = [];
      const seen = new Set(results.map((r) => r.question));

      for (const r of results) {
        const b = baselineByQuestion.get(r.question);
        if (!b) {
          newQs.push(r);
          continue;
        }
        if (b.passed && !r.passed) regressions.push(r);
        else if (!b.passed && r.passed) recoveries.push(r);
      }
      for (const q of baseline.questions) {
        if (!seen.has(q.question)) droppedQs.push(q.question);
      }

      /* eslint-disable no-console */
      console.warn('---------- baseline diff ----------');
      console.warn(`baseline: ${baseline.questions.length} questions (set=${baseline.question_set}), generated ${baseline.generated_at}`);
      console.warn(`regressions (was pass, now fail): ${regressions.length}`);
      for (const r of regressions) console.warn(`  - [${r.kind}] ${r.question}`);
      console.warn(`recoveries (was fail, now pass): ${recoveries.length}`);
      for (const r of recoveries) console.warn(`  + [${r.kind}] ${r.question}`);
      if (newQs.length > 0) {
        console.warn(`new questions (not in baseline): ${newQs.length}`);
        for (const r of newQs) console.warn(`  ? [${r.kind}] ${r.question} (passed=${r.passed})`);
      }
      if (droppedQs.length > 0) {
        console.warn(`baseline questions absent from current run: ${droppedQs.length}` +
          (baseline.question_set !== QUESTION_SET ? ` (expected — baseline set=${baseline.question_set}, run set=${QUESTION_SET})` : ''));
        for (const q of droppedQs) console.warn(`  ! ${q}`);
      }
      console.warn('-----------------------------------\n');
      /* eslint-enable no-console */

      if (enforceContracts) {
        expect(
          regressions.length,
          `${regressions.length} question(s) regressed vs baseline:\n` +
            regressions.map((r) => `  - [${r.kind}] ${r.question}`).join('\n') +
            `\nIf intentional (corpus changed, regex tightened, etc.), update with RAG_BENCH_WRITE_BASELINE=1.`
        ).toBe(0);
      } else {
        // eslint-disable-next-line no-console
        console.warn(`[baseline] corpus drift — regression gate skipped (${regressions.length} would-be regression(s) above are informational)`);
      }
    } else {
      // eslint-disable-next-line no-console
      console.warn(`[baseline] no usable baseline at ${BASELINE_PATH}; create one with RAG_BENCH_WRITE_BASELINE=1`);
    }

    // Aggregate floor on recallable questions. Coarse drift catch — the
    // baseline above is the precise per-question signal. Enforced even on
    // corpus-drift runs: if recall collapses below the floor mid-reindex,
    // something is broken beyond "embeddings still filling in".
    expect(
      recallRate,
      `Aggregate recall ${(recallRate * 100).toFixed(1)}% < floor ${(RECALL_FLOOR * 100).toFixed(0)}% ` +
        `(${recallHits}/${recallable.length}). Tune RAG_BENCH_RECALL_FLOOR if intentional.`
    ).toBeGreaterThanOrEqual(RECALL_FLOOR);

    // Final flush (same content as last per-question flush; ensures file closed).
    if (OUTPUT_FILE_PATH && outputLines.length > 0) {
      flushBenchQADump();
      // eslint-disable-next-line no-console
      console.warn(`[bench] Q&A dump written to ${OUTPUT_FILE_PATH} (${outputLines.length} lines)`);
    }
  });
});
