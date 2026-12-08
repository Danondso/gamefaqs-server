# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

GameFAQs Server - A REST API hosting the complete GameFAQs guide archive. Node.js/TypeScript/Express server that downloads and imports the GameFAQs archive (~2.2GB) on first startup, persisting data in SQLite with FTS5 full-text search.

## Build & Run Commands

```bash
npm install              # Install dependencies
npm run dev              # Development with hot reload (nodemon + ts-node)
npm run build            # Compile TypeScript to dist/
npm start                # Run production server (dist/server.js)
npm run docker:build     # Build Docker image
npm run docker:run       # Start with docker-compose
npm run mcp              # Run MCP server (stdio) against local SQLite
npm run mcp:start        # Run compiled MCP server (dist/mcp-server.js)
npm run docker:mcp:build # Build MCP server Docker image (Dockerfile.mcp)
```

## Architecture

### Core Layers

**Database (`src/database/`)**: `Database` singleton wraps better-sqlite3 with prepared statements, transactions, WAL mode, and FTS5 virtual tables for search.

**Models (`src/models/`)**: Active Record pattern with `GuideModel` and `GameModel` providing CRUD, search, pagination, and bulk operations.

**Services (`src/services/`)**:
- `InitService` - Orchestrates startup: download → extract → import
- `ArchiveDownloadService` - Streaming HTTP downloads with progress callbacks
- `ArchiveExtractor` - ZIP + 7z extraction
- `GuideImporter` - Recursive directory scan, batch database inserts. Composes guide title as `${gameName}` or `${gameName} — ${author}` (the parser's content-extracted title is unreliable — banners/bylines slip through); the original parsed title is preserved in `metadata.original_title`. The `cleanAuthor` filter (length 2..60, no `|=>` chars, ≤ 5 spaces) must stay in sync with the SQL CASE in the migration v5 title relabel.
- `GuideParser` - Extracts metadata from guide files. `titleCaseGameName()` handles lowercase particles (`of`, `the`, ...) and uppercases roman numerals II..XX (so `final-fantasy-vii` → `Final Fantasy VII`).
- `Chunker` / `IndexingService` / `EmbeddingService` - RAG indexing pipeline. Indexing writes chunks to SQLite (inside a per-guide transaction) and the embedding to `AnnIndex` (USearch HNSW i8) outside the transaction — vectors live in the ANN file, never in SQLite.
- `AnnIndex` (`src/services/AnnIndex.ts`) - USearch HNSW i8 wrapper keyed by `chunks.rowid`. Backing file at `${dbPath}.ann`; loaded at startup or starts empty for the indexer to populate. Saves periodically during indexing (every `ANN_SAVE_EVERY_GUIDES`) and on shutdown via `Database.close()`.
- `VectorStore` (`src/services/VectorStore.ts`) - Flat file of int8 vectors addressed by `chunks.rowid` (`${dbPath}.vec`, override `VECTOR_STORE_PATH`). Exists because the USearch Node binding cannot return a stored vector: it makes game-scoped vector search exact and lets `EmbeddingDriftCheck` compare stored vectors with what the model produces now. The indexer writes every vector to both the ANN and this store.
- `EmbeddingDriftCheck` - At startup re-embeds a sample of stored chunks and compares them with the stored vectors; result is `embedding_check` on `/api/health/stats` (`ok` / `drift` / `unavailable`). A `drift` result means the model behind `EMBEDDING_MODEL` no longer produces the indexed vectors (this happened silently when the same tag was re-pulled as a different build) and the corpus needs `npm run reembed`.
- `RetrievalService` - Hybrid retrieval over three fusion sources: (1) vector search — with a game filter, an exact search over that game's own vectors from `VectorStore` (falls back to post-filtering ANN results when the game has no stored vectors); without one, KNN via `AnnIndex` (returns chunk rowids → hydrated to chunk_ids), (2) BM25 over `chunks_fts` with **rare-token filtering** via `chunks_fts_vocab` — tokens whose document frequency exceeds 5% of the corpus are dropped before BM25, capped at the rarest 5 tokens (this single change cut chunk-FTS p50 from 1.4s → 144ms post-USearch) — plus a game-scoped supplementary BM25 pass that re-admits the least-rare dropped token when a `gameId` filter is present, (3) title-aware BM25 over `guides_fts_meta` acting as a **re-ranker, not a candidate generator** (title-matched chunks only enter fusion when they also appear in vec/FTS hits). Game targeting is NOT a fusion source: `GameExtractionService` resolves the question to a game (Layer 1 = `matchGamesForLayer1`, the games_fts n-gram matcher; then alias/entity layers) and a confident extraction becomes a hard `gameId` filter; `AnswerService` rescues empty filtered results by retrying platform-variant sibling game_ids (`findGameIdVariants`). `defaultGameMatch` walks the question's n-grams (n=5..1) right-to-left, tries each as a phrase query (with Roman/Arabic numeral aliases like `Diablo 2 ↔ Diablo II` and abbreviation expansion like `mgs 2`), skips n-grams whose first or last token is a stopword, and post-filters phrase matches via `passesTitleBoundaryFilter` — the matched title minus the phrase tokens must consist only of "decoration" tokens (connectives, series-brand words, edition/version suffixes from `TITLE_DECORATION_TOKENS`). The boundary filter is what makes 1-grams safe: `diablo` matches `Diablo` but not `Diablo II` (tail `ii` rejected); it also prevents over-matching across spinoffs (`final fantasy vii` no longer matches `Crisis Core Final Fantasy VII` or `Final Fantasy VII Advent Children`). Citations carry `game_id`/`game_title` (canonical, via `guides.game_id → games`) alongside the display `guide_title`. See `BENCHMARKING.md` for the design rationale and `RETRIEVAL_DEBUG.md` for the live-data analysis behind the boundary-filter decisions.
- `AnswerService` / `SynthesisService` / `OllamaService` - Question answering on top of retrieval. `AnswerService.retrieveForQuestion` is the pre-synthesis pipeline (extraction → filter → retrieval → sibling rescue → refusal decision), exposed via `POST /api/guides/retrieve` (admin-gated) for diagnostics and the retrieval benchmark; `answer()` adds synthesis on top. Synthesis runs against `SYNTHESIS_MODEL` (default `qwen3:30b-a3b-instruct-2507-q4_K_M`) via Ollama; synthesis uses `temperature: 0, seed: 42` for deterministic output.

**Routes (`src/routes/`)**: Express routers for `/api/health`, `/api/guides`, `/api/games`, `/api/admin`

**MCP Server (`src/mcp-server.ts`)**: Separate stdio entry point. It is a retrieval server with no synthesis model, written for a small client model that reads only the first ~6,000 characters of a result: `search_passages` returns up to 6 excerpts of ~760 characters, best first, under a first line naming the game searched and any missing or corrected key word; `search_in_guide` finds a word across every guide of a game (`game`) or inside one (`guide_id`); `read_guide`, `find_game`, `list_guides` are follow-ups. Tool names and parameters are referenced by the voice assistant's prompt — add optional parameters, do not rename. All logic lives in `PassageSearchService`, shared with `POST /api/guides/passages`, `GET /api/guides/keyword-search`, `GET /api/guides/:id/search` and `GET /api/games/find`. Two modes selected by `GAMEFAQS_API_URL`: unset → opens local SQLite via `Database.initialize`; set → skips DB init and proxies through those REST endpoints. Both modes go through the same `ds*` wrapper functions. `AnswerService`/`SynthesisService` remain for the REST `/answer` endpoint only.
- `PassageSearchService` ranking: a query word is an **anchor** when it is rare in the corpus (≤ 5,000 of 2.6M passages, via `chunks_fts_vocab`). If an anchor is also rare within the resolved game (≤ max(60, 1% of its passages)) it is **defining**: only passages containing a defining word are candidates, ordered by how many anchors the excerpt holds (rarer counting more), then nearby query words, acquisition cues, anchor proximity, gameplay-prose score, standalone mention (not inside a longer capitalised name) and exact cosine. A defining word absent from the game is first corrected phonetically against the game's own vocabulary ("scuma" → "skooma"), else reported (`keywords.not_found`, no passages). Queries with no defining word use `RetrievalService` unchanged — anchors that are common in the game are deliberately not enforced ("Aerith" vs the guides' "Aeris"). Every passage is trimmed to an excerpt (`textMatch.bestWindow`) and near-identical excerpts are collapsed (same guide under two platforms). Game titles resolve across platforms and re-release editions. `GameTextIndex` holds a game's passages in memory for all of this (FTS5 scoped to a game took 12-14s for common words).

### Key Patterns

- **Error Handling**: Use `next(error)` in route handlers; custom errors need `statusCode` and `code` properties
- **Logging**: All console logs use ISO timestamps with category prefixes: `[Server]`, `[Database]`, `[Init]`, etc.
- **Status Management**: `InitService` uses observable pattern with `onStatusChange()` for SSE streaming
- **Pagination**: Query params `page` & `limit` on list endpoints
- **Admin Auth**: Optional `ADMIN_TOKEN` env var; checked via query param or `Authorization: Bearer` header

### Database Schema

Core tables: `guides`, `games`, `bookmarks`, `notes`, `achievements`, `schema_version`.
RAG / search tables: `chunks`, `chunks_fts` (FTS5 over chunk content), `guides_fts_meta` (FTS5 over guide title + tags), `games_fts` (FTS5 over `games.title` for direct game-name lookup at retrieval time), plus fts5vocab views `chunks_fts_vocab` and `guides_fts_meta_vocab` for rare-token filtering. Vectors live in the ANN file `${dbPath}.ann`, not in SQLite.

Current `SCHEMA_VERSION` is **6**. Schema changes require a new migration in `src/database/migrations.ts`. The migration list was previously v1..v11; v6..v11 were collapsed into a single idempotent v6 (the WIP that introduced this lives on `mcp-fixes`). Existing DBs at v11 cannot boot directly against the collapsed code — `getCurrentVersion > SCHEMA_VERSION` throws — and need a one-time `DELETE FROM schema_version WHERE version > 5;` re-stamp so the collapsed v6 walks forward over the already-correct columns. The collapsed v6 is designed for that re-stamp: every CREATE uses `IF NOT EXISTS`, every ADD COLUMN routes through `addColumnIfMissing`, the FTS rebuild is gated on `guides_fts_meta` being empty, the chunk-provenance backfill is gated on `gamefaqs_id IS NULL`, and the scenario backfill UPDATEs are gated per-tag on `scenario IS NULL OR NOT LIKE '%tag%'`.

Migration v6 (collapsed) rolls in what was previously v6..v11 plus the `chunks.scenario` tag (a never-released v7 on this branch):
- Rebuilds `guides_fts_meta` triggers to index `games.title` (canonical game name) instead of `guides.title` (which after v5 is `${games.title} — ${author}`). Author bylines were leaking into title-FTS and causing false-positive matches on questions whose game-name tokens collided with author names (e.g., "Sephiroth" as a guide author surfaced unrelated guides). Drops and recreates the `guides_fts_meta_insert/_update` triggers to do a `games.title` lookup, adds a `games_title_propagate_to_guides_fts` trigger so renaming a game updates all linked FTS rows, and rebuilds the table from a JOIN (skipped on a re-stamped DB where `guides_fts_meta` is already populated). `guides.title` (and the Citation `guide_title` field) keeps the relabeled `${game} — ${author}` form for display.
- Adds chunk provenance columns (`gamefaqs_id`, `franchise`, `language`, `guide_author`, `guide_type`, `review_status`) and backfills them from `guides.metadata` / `games.metadata`. `IndexingService` writes these at insert time for new chunks.
- Adds `chunks.content_type` (NOT NULL DEFAULT `'prose'`) and `chunks.section_heading` for the type-aware chunker output.
- Adds the extraction tables (`canonical_game_groups`, `game_aliases`, `game_entities`) and the `games.canonical_group_id` column + indexes. **Seeding does NOT run here** — it moved to `EntitySeedService` (called from `InitService` post-import and from `server.ts` as a boot safety-net) because migrations run before the archive import populates `games`, so any seeding done at migration time would always insert zero rows. `EntitySeedService.needsSeed()` returns true when `games` is populated but `game_aliases` is empty.
- Adds `chunks.scenario` (TEXT, comma-joined tags from `{ng_plus, secret, missable}`) for soft-penalising gated content on plain questions. Backfill is content-only (no re-index, no re-embed) — three SQL UPDATEs match `content LIKE '%new game+%' / %easter egg% / %missable%` etc. and OR-merge tags into the column. New chunks get `scenario` set at chunk time by `Chunker.detectScenario` (same regex shapes as the SQL backfill). At retrieval time, `RetrievalService` applies a soft 0.7× penalty to chunks whose `scenario` is non-NULL when the question has no scenario cue (per `SCENARIO_CUE_RE`); the penalty is intentionally soft so gated chunks still surface when nothing better outranks them.

Migration v5 is the RAG bring-up: it adds the `chunks` table with `chunks_fts` + insert/delete triggers, the `chunks_fts_vocab` and `guides_fts_meta_vocab` fts5vocab views (read-only, used by `RetrievalService.filterToRareChunkTokens` / `filterToRareTitleTokens` to drop common tokens in O(log n) per token), the `guides.indexed_at` checkpoint column with composite index `(indexed_at, id)` for the indexer's prefetch cursor, the `games_fts` virtual table (FTS5 over `games.title` with insert/update/delete triggers + backfill, powering `RetrievalService.defaultGameMatch`), and a one-shot relabel of existing guide titles to `${games.title}` (optionally `— ${author}`) with the old title stashed in `metadata.original_title`. The relabel is idempotent — rows with `original_title` set are skipped, so it's a no-op on fresh DBs and safe to re-run. Without `games_fts`, "name the game" questions like "How do I beat the Elite Four in Pokemon Red?" had to rely on title-FTS, where the rare-token filter drops game-name tokens (`pokemon` df=675) in favor of action verbs (`beat` df=41) and surfaces the wrong games.

### ANN index

The vector store is **USearch HNSW i8** in a single file at `${dbPath}.ann` (override with `ANN_INDEX_PATH`). Keyed by `chunks.rowid`. Picked over libSQL DiskANN and other candidates in a one-time bake-off (recall@8 84-87% end-to-end, p95 vec latency 7ms, 3.3 GB on disk for 3.7M vectors).

On startup, `DatabaseService.openAnnIndex()`:
1. Loads `${dbPath}.ann` if it exists (~3s for a 3 GB file).
2. Otherwise, starts empty for the indexer to populate.

**Re-embedding.** `npm run reembed` (`src/tools/reembedCli.ts`) re-embeds every chunk into side files (`.vec.new`, `.ann.new`, plus a `.meta.json` recording the model digest) without touching the live index; it reads SQLite read-only, is resumable, and ends with a verify pass. Benchmark a second server instance pointed at the side files (`ANN_INDEX_PATH` / `VECTOR_STORE_PATH`) before renaming them into place. The ANN and the vector store must always come from the same embedding run.

The ANN file is *not* part of SQLite ACID. A crash during indexing can leave the index missing the in-flight guide's chunks; recovery is to delete the .ann file and let the indexer re-embed any chunks lacking ANN entries on the next run. Periodic save cadence is `ANN_SAVE_EVERY_GUIDES` (default 100).

## Environment Variables

```bash
PORT=3000                    # HTTP port
DB_PATH=/data/db/gamefaqs.db # SQLite database path (ignored by MCP server in remote mode)
ADMIN_TOKEN=                 # Optional admin authentication (gates /api/admin/* only)
OLLAMA_HOST=http://localhost:11434  # Optional AI integration
EMBEDDING_OLLAMA_HOST=       # Optional — separate Ollama host for embeds (default: OLLAMA_HOST)
EMBEDDING_MODEL=nomic-embed-text  # Embed model (768 dim). docker-compose runs it in its own CPU-only `ollama-embed` container (`EMBEDDING_OLLAMA_HOST=http://ollama-embed:11434`), pinned to the Ollama version the index was embedded with, so query embedding does not depend on the host's Ollama, firewall or VPN. A different build of the same tag DOES invalidate the index — `embedding_check` in `/api/health/stats` reports it.
EMBEDDING_DIM=768            # Must match the embedding model. Changing this DOES invalidate the ANN index.
SYNTHESIS_MODEL=qwen3:30b-a3b-instruct-2507-q4_K_M  # RAG synthesis model
GAMEFAQS_API_URL=            # Optional — when set, MCP server proxies to this REST API instead of opening local DB
ANN_INDEX_PATH=              # Optional override for the ANN file location (default `${DB_PATH}.ann`)
VECTOR_STORE_PATH=           # Optional override for the flat vector file (default `${DB_PATH}.vec`)
ANN_M=16                     # USearch HNSW connectivity (graph degree)
ANN_EF_ADD=200               # USearch ef_construction
ANN_EF_SEARCH=256            # USearch ef_search at query time (higher = better recall, slightly slower)
ANN_SAVE_EVERY_GUIDES=100    # How often the indexer flushes the ANN file to disk
```

## Development Notes

- TypeScript strict mode enabled
- Tests run via `npm test` (vitest, run-once) or `npm run test:watch`. Test layout: unit tests under `tests/`, integration tests under `tests/integration/`, RAG accuracy benchmarks under `tests/benchmarks/`.
- The retrieval metric to tune against is `npm run rag:bench:passages` (answer-in-passage at rank ≤ 8 / ≤ 20 via `POST /api/guides/passages`, patterns in `ANSWER_PATTERNS`); the title-recall benches below only show a passage came from the right game.
- RAG quality is tracked by two benches sharing one question set (`tests/benchmarks/questions.ts`, split `dev`/`holdout` — never tune against holdout): `npm run rag:bench:retrieval` (retrieval-only via `POST /api/guides/retrieve`, the tuning tool) and `npm run rag:bench` (end-to-end via `/answer`, the smoke check). Both gated behind `RAG_BENCH=1`. Canonical baselines live in `tests/benchmarks/baselines/` (schema v2: each stamps the corpus state from `/api/health/stats`; drift between baseline and live corpus demotes a run to informational instead of failing it). Per-corpus-state snapshots live under `tests/benchmarks/history/`. See `BENCHMARKING.md` for the full design.
- Initialization downloads ~2.2GB, extracts to ~15GB, creates ~5-10GB database (needs ~30GB disk)
- Admin panel at `/admin` shows real-time initialization progress via SSE
