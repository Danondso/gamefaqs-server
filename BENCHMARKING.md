# RAG Benchmarking

How retrieval quality is measured, what to do when numbers move, and the
research log behind the May 2026 corpus rebuild that took specific-question
recall from 62.5% → 100%.

## Start here: the passage bench

`npm run rag:bench:passages` hits `POST /api/guides/passages` (what the MCP
`search_passages` tool calls) and scores whether a returned passage **contains
the answer**, at rank ≤ 8 and rank ≤ 20. Answer patterns live in
`ANSWER_PATTERNS` in `questions.ts`; baseline in
`baselines/passage-answer.json`.

This is the metric to tune retrieval against. The two older benches below score
"a citation came from the right game", which a game-scoped search satisfies
almost by construction: title recall read 39/40 while the end-to-end pass rate
was 8/23, because the loss was in synthesis, not in finding the game.

Baseline (2026-12-06, full 50k corpus, set=all, 24 questions):

| | top 8 | top 20 |
|---|---|---|
| dev (15) | 15 (100%) | 15 (100%) |
| holdout (9) | 9 (100%) | 9 (100%) |
| all (24) | 24 (100%) | 24 (100%) |

How it got there (same questions and answer patterns throughout):

| State | top 3 | top 8 | top 20 |
|---|---|---|---|
| May index, global ANN post-filtered to the game | 17 | 20 | 24 |
| Re-embedded + exact game-scoped vector search, equal-k fusion | 17 | 21 | 23 |
| Same, vector source at k=10 and limited to 14 hits | 21 | 24 | 24 |

Three things were wrong, in order of effect:

1. **The stored vectors no longer matched the embedding model.** Re-embedding a
   stored chunk and searching for it found the chunk itself only 44% of the
   time (median cosine distance to itself 0.19; an intact index gives 0). No
   input variant reproduced the stored vectors; the likeliest cause is that the
   `nomic-embed-text` build Ollama serves changed between May and December.
   Fixed by `npm run reembed`; `EmbeddingDriftCheck` now reports this at
   startup.
2. **A game filter starved the vector source.** The ANN was searched globally
   and filtered afterwards, leaving a median of 19 in-game candidates (min 0)
   at K=1000. Fixed by exact search over the game's vectors (`VectorStore`).
3. **Equal-weight fusion let keyword agreement outrank exact vector hits.**
   Tuned on dev only: `RAG_GAME_VEC_RRF_K=10`, `RAG_GAME_VEC_LIMIT=14`.
   Holdout moved 8 → 9 of 9 with it.

**Excerpt scoring (2026-12-07).** The bench now judges the ~760-character
excerpt each passage is trimmed to (what a small client model reads), not the
full ~1,800-character passage. Same server, same day: 24/24 on full passages,
23/24 in the top 8 on excerpts (24/24 in the top 20). The one loss is trimming,
not ranking: for "Who's the first enemy I fight in Final Fantasy X?" the answer
sits in the top-3 passage but outside the window chosen around the query's
words.

This set is now saturated: it cannot show further gains, and with 24 questions
one question is four points. The next retrieval work should start by adding
harder questions (see "Adding new questions"). Measured and NOT worth doing on
this evidence: swapping the embedder (`bge-m3` 21/24, `qwen3-embedding:0.6b`
20/24, `embeddinggemma-2:270m` 22/24 against nomic's 23/24 in exact in-game
search), a cross-encoder reranker over the top 60 (no change), and the
type-aware chunker with line endings fixed (20/24, with 1.9× the chunks).

## Two older benches, two jobs

| Bench | Endpoint | Measures | Use it for |
|---|---|---|---|
| `npm run rag:bench:retrieval` | `POST /api/guides/retrieve` | Extraction + hybrid retrieval + sibling rescue. No synthesis. | **Tuning retrieval.** Fast (~100ms pacing, no synth), deterministic, isolates the layer retrieval changes touch. |
| `npm run rag:bench` | `POST /api/guides/answer` | The full pipeline, synthesis included. | **End-to-end smoke check.** A refusal-prompt tweak or synth model swap can flip its pass bits with zero retrieval change — that's by design here, and why it is NOT the tuning tool. |

Both benches share the question set in `tests/benchmarks/questions.ts` and
the baseline/corpus machinery in `tests/benchmarks/benchShared.ts`.

## Running

```bash
# Retrieval-only (the tuning loop)
npm run rag:bench:retrieval

# End-to-end (retrieval + synthesis)
npm run rag:bench

# Select the question slice: dev (default) | holdout | all
RAG_BENCH_SET=holdout npm run rag:bench:retrieval

# Overwrite a canonical baseline (after intentional changes, on a settled corpus)
RAG_BENCH=1 RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all \
  npx vitest run tests/benchmarks/retrieval-recall.test.ts
RAG_BENCH=1 RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all \
  npx vitest run tests/benchmarks/rag-accuracy.test.ts

# Capture a time-series snapshot (independent of canonical baseline)
RAG_BENCH=1 \
  RAG_BENCH_HISTORY_PATH=tests/benchmarks/history/rag-50k-guides.json \
  RAG_BENCH_HISTORY_LABEL="50k guides indexed" \
  npx vitest run tests/benchmarks/rag-accuracy.test.ts
```

Both benches are gated behind `RAG_BENCH=1` so `npm test` skips them. They
hit a running server (default `http://localhost:3000`); the e2e bench paces
5s between questions to keep the production rate limiter happy. If the server
runs with `ADMIN_TOKEN` set, export it for the retrieval bench — `/retrieve`
is admin-gated.

## dev vs holdout questions

The original 35 questions are the **dev set**. Retrieval constants (token
budgets, `TITLE_DECORATION_TOKENS`, `LOW_SIGNAL_SINGLE_TOKENS`, …) were tuned
against them, so dev passes partly measure fitting, not generalization. The
**holdout set** (25 questions, disjoint franchises where possible) exists to
catch that: iterate on dev, then run `RAG_BENCH_SET=holdout` occasionally —
if dev climbs while holdout stays flat, the change is overfit.

Discipline: never tune against a holdout question. If one motivates a code
change, it's burned — move it to dev and write a fresh holdout question.

## Corpus stamping

Bench numbers are only comparable when measured against the same corpus.
Baselines (schema v2) stamp the server's corpus state from
`GET /api/health/stats` — guides, games, chunks, `guides_indexed`
(indexer checkpoint), `ann_vectors` (embedding progress; the truest signal
during a re-embed). On a comparison run, any drift between the baseline stamp
and the live server demotes the run to **informational**: results and the
would-be regression list still print, but per-question asserts and the
regression gate become warnings; only the aggregate recall floor stays hard.
This keeps mid-re-index runs useful instead of spuriously red. Override with
`RAG_BENCH_IGNORE_CORPUS_DRIFT=1`; re-baseline with
`RAG_BENCH_WRITE_BASELINE=1` once the corpus settles.

## Bench infra gotchas

If a bench run shows a cluster of `API 503` failures with answers that never
made it to synthesis, it's almost always Ollama VRAM contention, not a
retrieval regression. The 30B synthesis model pins ~31 GB on a 32 GB GPU;
loading `nomic-embed-text` for the question's vector lookup hits CUDA OOM.

`docker-compose.yml` defaults `EMBEDDING_MODEL` to `nomic-embed-text-cpu:latest`
— a CPU-pinned tag (`PARAMETER num_gpu 0`) of the same blob (so the ANN
index stays valid). Embeds run on CPU at ~200ms each, freeing VRAM for the
synthesis model to stay resident across the bench run. Don't switch the
embedder to a GPU tag unless you've also moved synthesis off the same card.

Errors at the embedding/synthesis boundary are now logged before the route
downgrades them to a 503 (`src/routes/guides.ts`); look for
`[Answer] embedding error: ...` / `[Answer] synthesis error: ...` in the
container logs to see the upstream message.

## What gets measured

Each question is tagged with a `kind` that drives its assertion:

| Kind | Real-world shape | e2e pass criteria | Retrieval-bench pass criteria |
|---|---|---|---|
| `specific` | Names the exact game ("…in Pokemon Red?") | Recall hit AND synth answered AND ≥1 expected keyword | Recall hit |
| `ambiguous` | Series only or no game named | Same as specific (substring title match) | Recall hit |
| `trick` | False premise ("Where's the Triforce in OoT?") | `no_answer === true` OR a corrective keyword | **Skipped** — premise correction is a synthesis behavior |
| `unanswerable` | No game/boss named, recoverable refusal expected | `no_answer === true` | Pre-synthesis refusal (extraction failure / out of scope) |

"Recall hit" = a top-K citation's **canonical game title** matches the
expectation. Citations carry `game_id`/`game_title` resolved through
`guides.game_id → games.title`; `guide_title` (which embeds the author byline
and can collide with title regexes) is only a fallback for unlinked guides.

`specific` and `ambiguous` are the meaningful signal. `trick` and
`unanswerable` are stress-tests of edge behavior — failures here matter less
than failures on representative usage, since real users name the game they're
playing.

Aggregate floor (`RAG_BENCH_RECALL_FLOOR`, default 0.55) is a coarse drift
catch on `specific + ambiguous` recall. Wilson 95% CI is printed alongside
the rate so single-run noise is visible — and note the sample sizes: with
n=6-8 ambiguous questions per set, one question is worth ~15pp. Don't read
single-question moves as trends. The baseline file is the precise
per-question regression signal.

## Files

| Path | Role |
|---|---|
| `tests/benchmarks/questions.ts` | Shared question set (dev + holdout) and matching helpers |
| `tests/benchmarks/benchShared.ts` | Baseline schema, corpus-state fetch/drift helpers |
| `tests/benchmarks/retrieval-recall.test.ts` | Retrieval-only bench (the tuning tool) |
| `tests/benchmarks/rag-accuracy.test.ts` | End-to-end bench (the smoke check) |
| `tests/benchmarks/baselines/retrieval-recall.json` | Canonical retrieval regression boundary (committed) |
| `tests/benchmarks/baselines/rag-accuracy.json` | Canonical e2e regression boundary (committed). A question that was passing here but fails now is a hard test failure — unless corpus drift demotes the run. |
| `tests/benchmarks/history/rag-*.json` | Time-series snapshots, independent of the canonical files. |

Snapshot mode (`RAG_BENCH_WRITE_BASELINE=1` or `RAG_BENCH_HISTORY_PATH=...`)
disables the per-question hard assertions and the regression check — the
output file IS the record of current state.

## How questions are matched

Title regexes use word boundaries to exclude near-misses:

```ts
const RX_FF7 = /\b(final\s+fantasy\s+(vii|7)|ff\s*7|advent\s+children)\b/i;
const RX_MGS2 = /\b(metal\s+gear\s+solid\s+(2|(?:the\s+)?(?:legacy|hd|master)\s+collection)|sons\s+of\s+liberty|mgs\s*2)\b/i;
```

Compilations that bundle the target installment (MGS HD/Legacy/Master
Collection, Diablo Battle Chest, Castlevania Anniversary Collection, Final
Fantasy Anthology, Super Mario 3D All-Stars, etc.) count as valid hits and
are explicitly enumerated in the regex alternations.

`\b` does the right thing on Roman numerals: `\bvii\b` does NOT match
`\bviii\b` because the trailing `I` is a word char.

Answer keywords are matched with boundary-safe patterns
(`keywordPattern` in questions.ts), not bare substrings — `'no'` no longer
matches "know"/"cannot", and `'8'` no longer matches "1989". Keywords with
non-word edge chars (`NG+`, `W-Item`) anchor on their own first/last
characters instead of `\b`.

## Research log: dedupe + games_fts

Three findings drove most of the specific-recall improvement.

### 1. Dedupe alone moved recall +20pp

The original archive contained ~80k guides with substantial near-duplicate
content (multiple FAQs for the same game often share long passages). After
deduplication to 50,545 unique guides:

- Pre-dedupe (80k guides, 3.7M chunks): combined recall **60.0%**, specific **62.5%**
- Post-dedupe (50k guides, ~2.6M chunks), pre-game-match: combined **80.0%**, specific **83.3%**

The hypothesis: duplicate chunks were crowding out target chunks in top-K.
Confirmed by the fact that several previously-stuck questions recovered
without any code changes once the duplicates were gone.

### 2. Title-FTS rare-token filter was dropping game names

Before this work, title-FTS used a rare-token filter — drop tokens whose
document-frequency exceeded ~5% of indexed titles, keep the 3 rarest. The
intent was to drop common stop-words. The unintended effect: action verbs
turn out to be rarer in title space than canonical game-name tokens.

For "How do I beat the Elite Four in Pokemon Red?", token DFs in
`guides_fts_meta`:

| token | df |
|---|---|
| `beat` | 41 |
| `four` | 43 |
| `elite` | 49 |
| `first` | 69 |
| `enemy` | 101 |
| `red` | 301 |
| `pokemon` | 675 |

The rarest 3 were `beat / four / elite`. Title-FTS query became
`beat OR four OR elite`, which BM25-ranked **Elite Beat Agents** (DS rhythm
game) at the top — `pokemon` and `red` never made it into the query.

Same shape on FFX: the rarest 3 were `beat / first / enemy`; the query
matched "Beat Down Fists of Vengeance", "First Queen", etc.

### 3. Solution: games_fts virtual table + n-gram phrase matching

Migration v5 adds a `games_fts` FTS5 virtual table over `games.title` with
default `porter unicode61` tokenization. Default tokenizer's word boundaries
cleanly distinguish `final fantasy x` from `final fantasy xi` (token `x` ≠
token `xi`) — something plain `LIKE '%final fantasy x%'` can't do.

`RetrievalService.defaultGameMatch(question)` walks question n-grams (n=5..1;
1-grams take a stricter path with length and exact-title guards)
right-to-left within each length, with two additional safeguards:

- **Numeral aliasing.** Each n-gram tries Roman ↔ Arabic substitutions: a
  question saying "Diablo 2" matches the games-table entry "Diablo II". Up
  to 8 variants per n-gram (caps the cartesian explosion at three numeric
  positions).
- **Stopword-endpoint filter.** N-grams whose first or last token is a
  stopword are skipped. Without this, phrases like `the best` and `the temple`
  phrase-match incidentally inside titles ("Best of the Best Championship
  Karate" contains `the best`; "Indiana Jones and the Temple of Doom"
  contains `the temple`), tanking ambiguous-question recall.

**Architecture note (current code):** the "RRF 4th source with
`gameMatchRrfK = 10`" design described in earlier revisions of this doc was
replaced. Game resolution now lives in `GameExtractionService` (Layer 1 calls
`RetrievalService.matchGamesForLayer1`, falling back to alias/entity layers);
a confident extraction becomes a hard `gameId` filter on retrieval, and
`AnswerService` rescues empty results by retrying platform-variant sibling
game_ids (`findGameIdVariants`). An ambiguous or failed extraction refuses
with a disambiguation prompt before retrieval runs.

#### Why right-to-left n-gram walking

Question shape is "how do I X in `<Game Name>`?" — game names land at the
end. Walking right-to-left within each n-gram length means rightmost
positions are tried first. Without this, an incidental shorter match earlier
in the question can preempt the real game name.

#### Why stop-word endpoints break it

When the first attempt at game-match was implemented without the
stopword-endpoint filter, specific recall jumped to 23/24 (95.8%) but
ambiguous regressed 4/6 → 2/6:

| Ambiguous question | False-positive matched game |
|---|---|
| "What is the best starter Pokemon?" | "Best of the Best Championship Karate" (matched `the best`) |
| "What's the best class in Diablo?" | "Best of the Best Championship Karate" (matched `the best`) |
| "How do I solve the temple puzzle in Zelda?" | "Indiana Jones and the Temple of Doom" (matched `the temple`) |

Adding the stopword-endpoint filter restored ambiguous to 4/6 while keeping
specific at 24/24 (100%).

## Time series: 50k indexing run

Recall snapshots taken at 10k-guide milestones during the May 2026 corpus
rebuild. Each snapshot is `tests/benchmarks/history/rag-NNk-guides.json`.

| Milestone | combined | specific | ambig | trick | unanswer | retrieve p50 |
|---|---|---|---|---|---|---|
| Pre-dedupe (3.7M) | 60.0% | 62.5% | 3/6 | 3/3 | 1/1 | 1300ms |
| 5k guides | 66.7% | — | — | 3/3 | 0/1 | 36ms |
| 11k guides | 76.7% | — | — | 3/3 | 0/1 | 64ms |
| 20k guides | 80.0% | — | — | 3/3 | 1/1 | 103ms |
| 30k guides | 76.7% | 79.2% | 4/6 | 3/3 | 1/1 | 191ms |
| 40k guides | 80.0% | 83.3% | 4/6 | 3/3 | 1/1 | 266ms |
| 41k (post regex broadening) | 83.3% | 87.5% | 4/6 | 3/3 | 1/1 | 531ms |
| 50k full corpus (pre-game-match) | 80.0% | 83.3% | 4/6 | 3/3 | 1/1 | 472ms |
| 50k post-game-match (no stopword filter) | 83.3% | 95.8% | 2/6 ↓ | 3/3 | 1/1 | 582ms |
| **50k post-stopword-fix** | **93.3%** | **24/24 (100%)** | **4/6** | **3/3** | **1/1** | **240ms** |

The 100% specific result was reproduced byte-identically across three
consecutive runs — same 28 passing, same 2 failing (both ambiguous).

## Synthesis model: qwen3:8b → qwen3:1.7b

After retrieval was solved, response time was the next bottleneck (synth was
~75% of every request). Switched `SYNTHESIS_MODEL` from `qwen3:8b` to
`qwen3:1.7b`:

| Metric | qwen3:8b | qwen3:1.7b |
|---|---|---|
| Specific recall | 24/24 (100%) | 24/24 (100%) |
| Ambiguous recall | 4/6 | 4/6 |
| Trick handling | 3/3 | 2/3 |
| Unanswerable handling | 1/1 | 0/1 |
| `no_answer` issued (any) | 23/34 | 13/34 |
| avg synth | 1588ms | 971ms (-39%) |
| avg total | 1843ms | 1437ms (-22%) |

Trade-off: ~600ms faster per request, but the smaller model is less
disciplined about refusing — it answered confidently from an OoT chunk
instead of correcting the false-Triforce premise, and invented a Devil May
Cry 2 boss for the unanswerable case.

Decision at the time: kept qwen3:1.7b. **Superseded** — the config default is
back to `qwen3:30b-a3b-instruct-2507-q4_K_M` (see `src/config.ts`). The
retrieval layer is unaffected by synth model swaps either way — which is
exactly why the retrieval-only bench exists: its numbers cannot move when
only the synthesis model changes, while the e2e bench's trick/unanswerable
and keyword bits can.

## Adding new questions

Questions live in `tests/benchmarks/questions.ts`, shared by both benches.

1. Pick a `set`: `holdout` for new questions (keep it untouched by tuning);
   `dev` only when replacing a burned holdout question.
2. Pick a `kind`. If a real user would name the game while asking,
   `specific`. If they'd ask without naming a game, `ambiguous`.
3. For `specific`, write `expectedTitleRegex` with `\b` boundaries on
   installment-discriminating tokens. Accept compilations explicitly. It is
   matched against the canonical game title first, guide title as fallback.
4. Add `expectedAnswerKeywords` for the synth-side check (e2e bench only).
   For `trick` questions these become the corrective phrases. Keywords match
   with word boundaries — multi-word phrases like `"no boss"` are safer than
   single common words.
5. Run both benches with `RAG_BENCH_WRITE_BASELINE=1` (on a settled corpus)
   to capture the new question's pass/fail state. Subsequent runs will then
   regression-check it.

## Updating the baselines

The canonical baselines (`baselines/retrieval-recall.json`,
`baselines/rag-accuracy.json`) are regression boundaries, not snapshots.
Update them only when:

- You intentionally changed retrieval, regexes, or the question set.
- The corpus is settled (no re-index/re-embed in flight) — the corpus stamp
  written into the baseline is what future runs compare against.
- You're satisfied that recoveries (was-fail-now-pass) are real and
  regressions (was-pass-now-fail) are intentional.

```bash
RAG_BENCH=1 RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all \
  npx vitest run tests/benchmarks/retrieval-recall.test.ts
RAG_BENCH=1 RAG_BENCH_WRITE_BASELINE=1 RAG_BENCH_SET=all \
  npx vitest run tests/benchmarks/rag-accuracy.test.ts
```

After writing, eyeball the diff vs the previous baseline. Per-question
flips should match what you intended.

Schema note: baselines are schema v2 (corpus stamp + question set). A v1
file is ignored with a warning, which makes every question strictly
enforced — re-write the baseline to get regression-aware behavior back.

## Open work

### Answer streaming

The `/api/guides/answer` endpoint currently waits for the full synth output
before responding (~1s p50, up to ~3s on long answers). Switching to a
streaming response (Server-Sent Events or chunked transfer) would cut
perceived latency dramatically — first-token-time on qwen3:0.6b/1.7b is
~200-300ms, vs the ~1s a user waits today.

Implementation surface:
- `OllamaService.synthesize` (or wherever the chat call lives) → use the
  `stream: true` Ollama endpoint and yield tokens.
- `/api/guides/answer` route → hold the response open and write each token
  as an SSE event or a chunk.
- Client (mobile app + admin panel) → consume the stream incrementally.
- Bench: a streaming response changes `timing_ms.synthesize` semantics
  (TTFT vs total). Track both — TTFT is the user-perceived metric, total
  is the resource cost.

This is the largest perceived-latency win available without changing the
model.

### Larger embedder for the ambiguous-question ceiling

Current embedder is `nomic-embed-text` (768d). Specific recall is at 100%
post-game-match, so embeddings have nothing left to fix there — but the 4/6
ambiguous ceiling has held flat across every milestone, every model swap, and
every retrieval-side change. These questions don't name a game; the only
discriminating signal is semantic similarity in the vector space, where the
current embedder doesn't separate "Where do I find the Master Key?" from
chunks in unrelated games (Hellboy, Ogre Battle, Doctor Lautrec).

Candidate: **bge-m3** (1024d, already pulled per `ollama list`). Generally
ranks above nomic on MTEB retrieval benchmarks.

Implementation surface:
- `EMBEDDING_MODEL=bge-m3` + `EMBEDDING_DIM=1024` env (or `config.ts` default).
- Full re-embed: existing `scripts/rag-reembed-bge-m3.sh` already wraps the
  side-ANN re-embed flow to `${DB_PATH}.ann.new`. Multi-hour run on the 50k
  corpus (~2.6M chunks).
- Cutover: stop server, swap `gamefaqs.db.ann` for `.ann.new`, restart. The
  `AnnIndex.load()` dim guard from commit `2da5239` will catch dim mismatches
  loudly instead of producing silent garbage.
- Bench: write a new baseline post-swap (`RAG_BENCH_WRITE_BASELINE=1`).
  Specific should hold at 100%; the win or loss shows up in ambiguous (4/6
  → ?) and possibly retrieve latency (1024d vs 768d vec compare is ~33%
  more work per probe).

Costs:
- ANN file ~33% larger (currently ~3 GB → ~4 GB).
- Vec query ~25-30% slower per probe (small absolute increase since vec is
  ~150ms of the 240ms warm retrieve).
- One-time multi-hour re-embed.

Worth running once we want to push past 4/6 ambiguous, or as a precondition
for any future precision work that depends on tighter semantic separation.

## Environment variables

| Var | Default | Purpose |
|---|---|---|
| `RAG_BENCH` | (unset) | Must be `1` for either suite to run at all |
| `RAG_BENCH_SET` | `dev` | Question slice: `dev`, `holdout`, or `all` |
| `RAG_BENCH_BASE_URL` | `http://localhost:3000` | Server to bench against |
| `RAG_BENCH_TOP_K` | `8` | Citations to consider for recall |
| `RAG_BENCH_DELAY_MS` | `5000` e2e / `100` retrieval | Inter-question pacing |
| `RAG_BENCH_FETCH_TIMEOUT_MS` | `180000` e2e / `30000` retrieval | Per-request timeout |
| `RAG_BENCH_TEST_TIMEOUT_MS` | fetch + 30s/10s | Vitest deadline |
| `RAG_BENCH_RECALL_FLOOR` | `0.55` | Aggregate-recall drift catch |
| `RAG_BENCH_WRITE_BASELINE` | (unset) | `1` to overwrite the canonical baseline(s) |
| `RAG_BENCH_IGNORE_CORPUS_DRIFT` | (unset) | `1` to enforce contracts despite corpus drift |
| `RAG_BENCH_HISTORY_PATH` | (unset) | Path to write a time-series snapshot (e2e only) |
| `RAG_BENCH_HISTORY_LABEL` | (unset) | Human-readable snapshot label |
| `ADMIN_TOKEN` | (unset) | Bearer token for `/retrieve` when the server gates it |

(Corpus counts are no longer passed by hand — `RAG_BENCH_GUIDES_INDEXED` /
`RAG_BENCH_EMBEDDINGS_COUNT` were replaced by the automatic corpus stamp from
`/api/health/stats`.)
