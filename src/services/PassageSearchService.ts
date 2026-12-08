// Retrieval surface for agent clients (the MCP server, and POST
// /api/guides/passages): returns ranked guide passages in full and leaves the
// reasoning to the caller. No synthesis model, and no refusal gate — when the
// game cannot be resolved the search runs across the whole archive and says so.
//
// Game resolution order:
//   1. caller-supplied `game` (an id, or a title resolved via findGames)
//   2. GameExtractionService on the query text
//   3. no game filter (scope = all games)

import { performance } from 'perf_hooks';
import type { IDatabase } from '../interfaces/IDatabase';
import {
  RetrievalService,
  extractFtsTokens,
  extractGameMatchTokens,
  numeralAliasVariants,
  TITLE_DECORATION_TOKENS,
  type Citation,
  type RetrievalFilters,
} from './RetrievalService';
import type { GameExtractionService } from './GameExtractionService';
import type { GamePassage } from './GameTextIndex';
import {
  bestWindow,
  closestPairDistance,
  dedupeKey,
  editDistance,
  expandSlang,
  gameplayScore,
  hasStandaloneMention,
  isDuplicateExcerpt,
  phoneticKey,
  stemRegex,
  type QueryTerm,
} from './textMatch';

export interface GameMatch {
  id: string;
  title: string;
  platform: string | null;
  guide_count: number;
}

export interface Passage {
  guide_id: string;
  guide_title: string;
  game_id: string | null;
  game_title: string | null;
  chunk_index: number;
  /** Character offset of this passage in the guide's content, for read_guide.
   *  Null when the passage text could not be located in the guide. */
  offset: number | null;
  /** The full passage (~1,800 characters). */
  content: string;
  /** The part of the passage around the query's terms (~700 characters): what
   *  to show a reader with little room. */
  excerpt: string;
  /** Character offset of the excerpt in the guide, for read_guide. */
  excerpt_offset: number | null;
  /** Query words that occur in the excerpt. */
  matched_terms: string[];
  score: number;
}

export type PassageScope =
  | { kind: 'game'; source: 'caller' | 'query'; games: GameMatch[] }
  | { kind: 'all_games'; reason: string };

export interface PassageSearchResult {
  passages: Passage[];
  scope: PassageScope;
  /** How the query's distinctive words were handled. `not_found` lists words
   *  no guide in scope contains; `corrected` lists misheard words that were
   *  replaced by a word the guides do contain. */
  keywords: {
    anchors: string[];
    not_found: string[];
    corrected: Array<{ from: string; to: string }>;
  };
  /** One-line summary for a reader: which game was searched and anything
   *  unusual (a word no guide mentions, a corrected word). */
  note: string;
  timing_ms: { embed: number; retrieve: number; total: number };
}

export interface GameSearchHit {
  guide_id: string;
  guide_title: string;
  /** Character offset of the excerpt in the guide, for read_guide. */
  offset: number | null;
  excerpt: string;
  matched_terms: string[];
}

export interface GameSearchResult {
  games: GameMatch[];
  /** all_terms: every query word occurs in each excerpt; some_terms: no
   *  passage holds them all; none: no guide of the game contains any. */
  match: 'all_terms' | 'some_terms' | 'none';
  /** Query words that no guide of the game contains. */
  not_found: string[];
  total_hits: number;
  hits: GameSearchHit[];
}

export interface GuideSearchHit {
  /** Character offset of the start of the excerpt — pass to read_guide. */
  offset: number;
  line: number;
  excerpt: string;
}

export interface GuideSearchResult {
  guide_id: string;
  guide_title: string;
  total_length: number;
  match: 'phrase' | 'all_terms' | 'any_term' | 'none';
  total_hits: number;
  hits: GuideSearchHit[];
}

export class GameNotFoundError extends Error {
  readonly code = 'GAME_NOT_FOUND';
  readonly statusCode = 404;
  constructor(public readonly game: string) {
    super(`No game matches "${game}"`);
  }
}

export interface PassageSearchDeps {
  db: IDatabase;
  retrievalService: RetrievalService;
  extractionService: GameExtractionService;
}

const MAX_SCOPE_GAMES = 10;
// Series abbreviations (the ones the title matcher expands) directly followed
// by a Roman numeral, as speech-to-text and fans write them: "ffvii", "ffx".
const GLUED_ROMAN_RE = /\b(ff|re|mgs|gta|kh|dmc|smt|sm|cod)(x{0,2}(?:ix|iv|v?i{1,3}|v|x))\b/gi;
// A query word is "distinctive" when at most this many of the corpus's 2.6M
// passages contain it (0.2%). "skooma" is in 102, "balmora" in 879; "sell" is
// in 68k and "level" in 537k. A passage that lacks every distinctive word of
// the query is not about what was asked, however similar it looks otherwise.
const ANCHOR_MAX_DF = 5000;
// A corpus-rare word can still be common within one game, and then requiring
// it does harm: "Aerith" is in 214 passages of Final Fantasy VII but the
// guides mostly write "Aeris" (1,541), so insisting on the query's spelling
// hides the answer that ordinary retrieval finds. A word only decides the
// candidate set when it is rare in the game too: at most this share of the
// game's passages ("skooma": 27 of 4,091 in Morrowind).
const DEFINING_MAX_GAME_SHARE = 0.01;
// ...or this many passages, so the rule still works for a game with few guides.
const DEFINING_MIN_PASSAGES = 60;
// Order of magnitude of the corpus, for scaling word informativeness.
const CORPUS_PASSAGES = 2_600_000;
// Size of the excerpt returned for each passage. Five to eight of these fit in
// the ~6,000 characters a small client model reads.
const EXCERPT_CHARS = 760;
// Words added to a title by a re-release; such entries are the same game.
const EDITION_TOKENS = new Set([...TITLE_DECORATION_TOKENS, 'game', 'year']);
// Query words that signal "where do I get it / who has it". Guides answer
// those with other words than the question uses, so excerpts containing these
// get a small boost. Stems, matched as prefixes.
// Question words the shared stopword list lets through; they describe the
// question, not the thing asked about.
const QUESTION_WORDS = new Set(['where', 'wheres', 'whats', 'whos', 'there', 'here', 'please', 'tell']);
const ACQUIRE_QUERY_WORDS = new Set([
  'where', 'find', 'get', 'obtain', 'buy', 'location', 'locations', 'sell', 'sells', 'selling',
  'seller', 'shop', 'shopkeeper', 'merchant', 'vendor', 'trader', 'store', 'purchase',
]);
const ACQUIRE_CUES = [
  'find', 'found', 'get', 'grab', 'loot', 'steal', 'buy', 'bought', 'purchas', 'sell', 'sold',
  'merchant', 'trader', 'shop', 'vendor', 'chest', 'crate', 'barrel', 'warehous', 'locat',
];
const CHUNK_HEADER_RE = /^Game: [^\n]*\n\n/;
const LOCATE_PROBE_CHARS = 60;
const SEARCH_WINDOW_LINES = 6;
const EXCERPT_LINES_BEFORE = 2;
const EXCERPT_LINES_AFTER = 8;

export class PassageSearchService {
  private readonly db: IDatabase;
  private readonly retrieval: RetrievalService;
  private readonly extraction: GameExtractionService;

  constructor(deps: PassageSearchDeps) {
    this.db = deps.db;
    this.retrieval = deps.retrievalService;
    this.extraction = deps.extractionService;
  }

  /**
   * Find games by (partial) title. Handles numeral aliases ("final fantasy 7"
   * → "Final Fantasy VII") and abbreviations through the same games_fts
   * matcher the extraction layer uses, then widens to an all-tokens title
   * match. Exact-title hits rank first, then by number of guides.
   */
  findGames(query: string, limit = 15): GameMatch[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const ids = new Set<string>();

    // "ff7" / "mgs2": split a letters-then-digits token so the abbreviation
    // expander (which needs the numeral as its own token) can see it.
    const split = trimmed
      .replace(/(\p{L})(\d)/gu, '$1 $2')
      // "ffvii", "mgsiv": a series abbreviation glued to a Roman numeral.
      .replace(GLUED_ROMAN_RE, '$1 $2');
    for (const form of new Set([trimmed, split])) {
      for (const id of this.retrieval.matchGamesForLayer1(form).ids) ids.add(id);
    }

    const tokens = extractGameMatchTokens(trimmed);
    // Every token must appear in the title. Whole-token matching runs first;
    // only when it finds nothing is the last token treated as a prefix, so a
    // partially typed title ("chrono trig") still matches without "vii"
    // dragging in "VIII".
    let titleHits = 0;
    for (const prefixLast of [false, true]) {
      if (titleHits > 0 || tokens.length === 0) break;
      for (const variant of numeralAliasVariants(tokens)) {
        const match = variant
          .map((t, i) => (prefixLast && i === variant.length - 1 ? `"${t}"*` : `"${t}"`))
          .join(' AND ');
        try {
          const rows = this.db.query<{ game_id: string }>(
            `SELECT game_id FROM games_fts WHERE games_fts MATCH ? LIMIT 200`,
            [match]
          );
          for (const r of rows) ids.add(r.game_id);
          titleHits += rows.length;
        } catch {
          // Malformed FTS input — fall through to whatever else matched.
        }
      }
    }

    const games = this.loadGames(Array.from(ids));
    const wanted = new Set(numeralAliasVariants(tokens).map(v => v.join(' ')));
    const isExact = (g: GameMatch): boolean => wanted.has(extractGameMatchTokens(g.title).join(' '));
    games.sort((a, b) => {
      const exact = Number(isExact(b)) - Number(isExact(a));
      if (exact !== 0) return exact;
      if (b.guide_count !== a.guide_count) return b.guide_count - a.guide_count;
      return a.title.length - b.title.length;
    });
    return games.slice(0, limit);
  }

  /**
   * Resolve a caller-supplied game reference to the game rows to search.
   * An exact id wins; otherwise the reference is treated as a title. Every
   * exact-title row is returned (the same game is often catalogued once per
   * platform); when nothing matches exactly, the best partial match is used.
   */
  resolveGame(game: string): GameMatch[] {
    const ref = game.trim();
    if (!ref) throw new GameNotFoundError(game);
    const byId = this.loadGames([ref]);
    if (byId.length > 0) return byId;

    const candidates = this.findGames(ref, 50);
    if (candidates.length === 0) throw new GameNotFoundError(game);
    const wanted = new Set(numeralAliasVariants(extractGameMatchTokens(ref)).map(v => v.join(' ')));
    const exact = candidates.filter(g => wanted.has(extractGameMatchTokens(g.title).join(' ')));
    const seeds = exact.length > 0 ? exact : [candidates[0]];
    // Widen to the same game under other platforms and re-release names
    // ("… Game of the Year Edition"): their guides answer the same questions,
    // and a spoken title rarely says which edition is meant.
    const seedTitles = seeds.map(g => extractGameMatchTokens(g.title));
    const family = candidates.filter(g => {
      const tokens = extractGameMatchTokens(g.title);
      return seedTitles.some(seed => {
        if (tokens.length < seed.length) return false;
        if (!seed.every((t, i) => tokens[i] === t)) return false;
        return tokens.slice(seed.length).every(t => EDITION_TOKENS.has(t));
      });
    });
    const ids = new Set(seeds.map(g => g.id));
    return [...seeds, ...family.filter(g => !ids.has(g.id))].slice(0, MAX_SCOPE_GAMES);
  }

  async searchPassages(opts: { query: string; game?: string; topK: number }): Promise<PassageSearchResult> {
    const startedAt = performance.now();
    // Game recognition uses the words as asked; searching uses them plus the
    // words guides write for any slang among them.
    const asked = opts.query.trim();
    const query = expandSlang(asked);
    let scope: PassageScope;

    if (opts.game && opts.game.trim()) {
      scope = { kind: 'game', source: 'caller', games: this.resolveGame(opts.game) };
    } else {
      const extraction = this.extraction.extract(asked);
      const ids = extraction.status === 'confident'
        ? [extraction.gameId]
        : extraction.status === 'ambiguous'
          ? extraction.gameIds
          : [];
      const games = this.loadGames(ids);
      scope = games.length > 0
        ? { kind: 'game', source: 'query', games }
        : { kind: 'all_games', reason: extraction.reason };
    }

    const timing = { embedMs: 0, retrieveMs: 0 };
    const keywords: PassageSearchResult['keywords'] = { anchors: [], not_found: [], corrected: [] };
    let passages: Passage[] = [];

    const terms = this.analyseQuery(query, scope.kind === 'game' ? scope.games : []);
    const anchored = scope.kind === 'game' && terms.some(t => t.anchor)
      ? await this.anchoredSearch(query, scope.games, terms, opts.topK, keywords, timing)
      : null;

    if (anchored) {
      passages = anchored;
    } else if (keywords.not_found.length === 0) {
      // No distinctive word in the query: ordinary hybrid retrieval.
      const found = await this.hybridSearch(query, scope, opts.topK, timing);
      scope = found.scope;
      passages = this.toPassages(found.citations, terms, opts.topK);
    }

    return {
      passages,
      scope,
      keywords,
      note: this.describe(scope, keywords, passages.length),
      timing_ms: {
        embed: Math.round(timing.embedMs),
        retrieve: Math.round(timing.retrieveMs),
        total: Math.round(performance.now() - startedAt),
      },
    };
  }

  /**
   * Keyword search across every guide of a game: where do these words occur,
   * and where do they occur together? No embedding model involved. Hits where
   * all the words sit close together come first.
   */
  searchInGame(game: string, query: string, maxHits = 8): GameSearchResult {
    const games = this.resolveGame(game);
    const terms = this.analyseQuery(query, games).filter(t => !t.word.startsWith('~'));
    const all = this.retrieval.getGameTextIndex().passages(games.map(g => g.id));
    const present = terms.filter(t => {
      const re = stemRegex(t.stem);
      return all.some(p => (re.lastIndex = 0, re.test(p.lower)));
    });
    const notFound = terms.filter(t => !present.includes(t)).map(t => t.word);
    if (present.length === 0) {
      return { games, match: 'none', not_found: notFound, total_hits: 0, hits: [] };
    }

    const scored: Array<{ p: GamePassage; win: ReturnType<typeof bestWindow>; body: string; score: number }> = [];
    const maxScore = present.reduce((sum, t) => sum + t.weight, 0);
    for (const p of all) {
      const body = stripHeader(p.content);
      const win = bestWindow(body, present, EXCERPT_CHARS);
      if (win.hit.length === 0) continue;
      const excerpt = body.slice(win.start, win.end);
      // Coverage of the query's words decides; closeness and gameplay prose
      // break ties.
      const score = win.score / maxScore + 0.1 / (1 + win.span / 200) + 0.1 * gameplayScore(excerpt);
      scored.push({ p, win, body, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const complete = scored.filter(s => s.win.hit.length === present.length);
    const pool = complete.length > 0 ? complete : scored;

    const hits: GameSearchHit[] = [];
    const kept: string[] = [];
    let distinct = 0;
    const titles = this.guideTitles(pool.slice(0, maxHits * 6).map(s => s.p.guideId));
    for (const s of pool) {
      const excerpt = s.body.slice(s.win.start, s.win.end);
      const key = dedupeKey(excerpt);
      if (kept.some(k => isDuplicateExcerpt(k, key))) continue;
      distinct++;
      if (hits.length >= maxHits) {
        if (distinct > maxHits * 6) break; // enough to report "more exist"
        continue;
      }
      kept.push(key);
      hits.push({
        guide_id: s.p.guideId,
        guide_title: titles.get(s.p.guideId) ?? s.p.guideId,
        offset: this.locateInGuide(s.p.guideId, excerpt),
        excerpt: cleanExcerpt(excerpt),
        matched_terms: s.win.hit,
      });
    }
    return {
      games,
      match: complete.length > 0 && present.length === terms.length ? 'all_terms' : 'some_terms',
      not_found: notFound,
      total_hits: distinct,
      hits,
    };
  }

  // --- query analysis -------------------------------------------------------

  /**
   * The query's informative words as weighted terms. Words of the game's own
   * title are dropped (every passage of the game "matches" them). A word is an
   * anchor when it is rare across the whole corpus.
   */
  private analyseQuery(query: string, games: GameMatch[]): QueryTerm[] {
    const titleWords = new Set<string>();
    for (const g of games) {
      for (const variant of numeralAliasVariants(extractGameMatchTokens(g.title))) {
        for (const t of variant) titleWords.add(t);
      }
    }
    const words = Array.from(new Set(extractFtsTokens(query).map(w => w.toLowerCase())))
      .filter(w => w.length >= 2 && !titleWords.has(w) && !QUESTION_WORDS.has(w));
    const text = this.retrieval.getGameTextIndex();
    const stems = text.stems(words);
    const seen = new Set<string>();
    const terms: QueryTerm[] = [];
    words.forEach((word, i) => {
      const stem = stems[i];
      if (seen.has(stem)) return;
      seen.add(stem);
      const df = this.corpusDf(stem);
      const anchor = /[a-z]/.test(word) && word.length >= 3 && df <= ANCHOR_MAX_DF;
      // Ordinary words count by how informative they are: "sells" (68k
      // passages) says more than "find" (566k), which is nearly a stopword.
      const ordinary = Math.max(0.15, Math.min(1, Math.log(CORPUS_PASSAGES / Math.max(df, 1)) / Math.log(CORPUS_PASSAGES / ANCHOR_MAX_DF)));
      terms.push({ word, stem, weight: anchor ? 3 : ordinary, anchor });
    });
    // "Where do I get it / who sells it" questions: guides answer with
    // acquisition words the question may not contain. Weak cues, marked with
    // "~" so they are never reported as matched query words.
    const asksWhere = /\b(where|who)\b/i.test(query) || words.some(w => ACQUIRE_QUERY_WORDS.has(w));
    if (asksWhere) {
      for (const cue of ACQUIRE_CUES) {
        if (!seen.has(cue)) terms.push({ word: `~${cue}`, stem: cue, weight: 0.4, anchor: false });
      }
    }
    // "How many / how much / what level": the answer is a number, so an excerpt
    // with a figure near the query's words is the one to show.
    if (/\bhow (many|much)\b|\b(max|maximum|highest)\b|\bwhat level\b/i.test(query)) {
      terms.push({ word: '~number', stem: '~number', weight: 0.4, anchor: false, pattern: /(?<![a-z0-9])\d{1,4}(?![0-9])/ });
    }
    return terms;
  }

  private corpusDf(stem: string): number {
    try {
      return this.db.get<{ doc: number }>('SELECT doc FROM chunks_fts_vocab WHERE term = ?', [stem])?.doc ?? 0;
    } catch {
      return 0;
    }
  }

  // --- anchored search ------------------------------------------------------

  /**
   * Search driven by the query's distinctive words. Only passages containing
   * at least one of them are candidates; they are ordered by how many of the
   * distinctive words the excerpt holds (rarer words counting more), then by
   * the other query words nearby, how close together they sit, whether the
   * text reads like gameplay instruction, and semantic similarity.
   *
   * Returns null when the query's distinctive words cannot be used (none of
   * them, even corrected, occurs in the game) — the caller reports that.
   */
  private async anchoredSearch(
    query: string,
    games: GameMatch[],
    terms: QueryTerm[],
    topK: number,
    keywords: PassageSearchResult['keywords'],
    timing: { embedMs: number; retrieveMs: number }
  ): Promise<Passage[] | null> {
    const t0 = performance.now();
    const text = this.retrieval.getGameTextIndex();
    const gameIds = games.map(g => g.id);
    const all = text.passages(gameIds);
    if (all.length === 0) return null;

    // Which distinctive words do this game's guides actually contain?
    const df = new Map<QueryTerm, number>();
    const countIn = (term: QueryTerm): number => {
      const re = stemRegex(term.stem);
      let n = 0;
      for (const p of all) {
        re.lastIndex = 0;
        if (re.test(p.lower)) n++;
      }
      return n;
    };
    for (const term of terms.filter(t => t.anchor)) {
      let n = countIn(term);
      if (n === 0) {
        const fixed = this.correctWord(term.word, text.vocabulary(gameIds));
        if (fixed) {
          keywords.corrected.push({ from: term.word, to: fixed });
          term.word = fixed;
          term.stem = text.stems([fixed])[0];
          n = countIn(term);
        }
      }
      if (n === 0) {
        keywords.not_found.push(term.word);
        term.anchor = false;
        term.weight = 0;
      } else {
        df.set(term, n);
        keywords.anchors.push(term.word);
      }
    }
    const anchors = Array.from(df.keys());
    // Words that actually narrow the search within this game.
    const definingMax = Math.max(DEFINING_MIN_PASSAGES, DEFINING_MAX_GAME_SHARE * all.length);
    const defining = anchors.filter(a => df.get(a)! <= definingMax);
    if (defining.length === 0) {
      // Either none of the distinctive words occurs in the game (the caller
      // reports that), or all of them are everywhere in it: fall back to
      // ordinary retrieval, which ranks those better.
      if (anchors.length > 0) keywords.anchors.length = 0;
      timing.retrieveMs += performance.now() - t0;
      return null;
    }
    keywords.anchors.splice(0, keywords.anchors.length, ...defining.map(a => a.word));

    // Rarer words within the game count for more.
    let idfTotal = 0;
    for (const a of anchors) {
      a.weight = 3 * Math.log(1 + all.length / df.get(a)!);
      idfTotal += a.weight;
    }
    const live = terms.filter(t => t.weight > 0);
    const others = live.filter(t => !t.anchor && !t.word.startsWith('~'));

    const anchorRes = defining.map(a => stemRegex(a.stem));
    const candidates = all.filter(p => anchorRes.some(re => (re.lastIndex = 0, re.test(p.lower))));

    // Semantic similarity, when the embedding model is reachable. It is a
    // tie-breaker here, so its absence degrades ranking rather than failing.
    const cosine = new Map<number, number>();
    const store = this.db.vectorStore;
    timing.retrieveMs += performance.now() - t0;
    if (store && store.isOpen()) {
      const te = performance.now();
      try {
        const vec = await this.retrieval.getEmbeddingService().embed(query);
        timing.embedMs += performance.now() - te;
        const scored = store.topK(vec, candidates.map(c => c.rowid), candidates.length);
        // Rank within the candidates. They are few by construction (the
        // defining words are rare in the game), so similarity is a
        // tie-breaker among passages that all mention the right thing.
        scored.forEach((s, rank) => cosine.set(s.rowid, 1 - rank / Math.max(1, scored.length - 1)));
      } catch {
        timing.embedMs += performance.now() - te;
      }
    }
    const t1 = performance.now();

    const othersTotal = others.reduce((sum, o) => sum + o.weight, 0);
    const queryStems = live.filter(t => !t.word.startsWith('~')).map(t => t.stem);
    // A single bare word carries little meaning to compare; a fuller question
    // carries more.
    const cosineWeight = 0.5 + 0.5 * Math.min(2, others.length);
    const gameplayWeight = others.length === 0 ? 1.5 : 1.0;

    const ranked = candidates.map(p => {
      const body = stripHeader(p.content);
      const win = bestWindow(body, live, EXCERPT_CHARS);
      const excerpt = body.slice(win.start, win.end);
      const hit = new Set(win.hit);
      const coverage = anchors.reduce((sum, a) => sum + (hit.has(a.word) ? a.weight : 0), 0) / idfTotal;
      const otherHit = others.reduce((sum, o) => sum + (hit.has(o.word) ? o.weight : 0), 0);
      const cueHit = live.filter(t => t.word.startsWith('~') && hit.has(t.word)).length;
      const anchorGap = anchors.length > 1 ? closestPairDistance(excerpt.toLowerCase(), anchors) : null;
      const standalone = anchors.some(a => hit.has(a.word) && hasStandaloneMention(excerpt, a.stem, queryStems));
      const parts = {
        other: othersTotal > 0 ? (1.5 * otherHit) / Math.max(1, othersTotal) : 0,
        cue: Math.min(0.6, 0.2 * cueHit),
        // Two distinctive words side by side ("skooma … Balmora") say the
        // passage is about both; otherwise, how tightly the hits cluster.
        near: anchorGap !== null ? 1 / (1 + anchorGap / 100) : win.hit.length > 1 ? 0.5 / (1 + win.span / 200) : 0,
        gameplay: gameplayWeight * gameplayScore(excerpt),
        cosine: cosineWeight * (cosine.get(p.rowid) ?? 0),
        standalone: standalone ? 1 : 0,
      };
      const secondary = parts.other + parts.cue + parts.near + parts.gameplay + parts.cosine + parts.standalone;
      return { p, excerpt, coverage, secondary, parts, hit: win.hit.filter(w => !w.startsWith('~')) };
    });
    // Coverage of the distinctive words is a strict tier: an excerpt holding
    // all of them outranks any excerpt holding fewer.
    ranked.sort((a, b) => (Math.abs(b.coverage - a.coverage) > 0.02 ? b.coverage - a.coverage : b.secondary - a.secondary));

    const out: Passage[] = [];
    const kept: string[] = [];
    const meta = this.guideMeta(ranked.slice(0, topK * 8).map(r => r.p.guideId));
    for (const r of ranked) {
      if (out.length >= topK) break;
      const key = dedupeKey(r.excerpt);
      if (kept.some(k => isDuplicateExcerpt(k, key))) continue;
      kept.push(key);
      const m = meta.get(r.p.guideId);
      out.push({
        guide_id: r.p.guideId,
        guide_title: m?.title ?? r.p.guideId,
        game_id: m?.game_id ?? null,
        game_title: m?.game_title ?? null,
        chunk_index: r.p.chunkIndex,
        offset: this.locateInGuide(r.p.guideId, stripHeader(r.p.content)),
        content: r.p.content,
        excerpt: cleanExcerpt(r.excerpt),
        excerpt_offset: this.locateInGuide(r.p.guideId, r.excerpt),
        matched_terms: r.hit,
        score: Number((r.coverage * 10 + r.secondary).toFixed(4)),
        ...(process.env.PASSAGE_DEBUG === '1' && { debug: { coverage: r.coverage, ...r.parts } }),
      });
    }
    timing.retrieveMs += performance.now() - t1;
    return out;
  }

  /**
   * A word the guides contain that sounds like `word` and is spelt close to
   * it ("scuma" → "skooma"), or null. Only used for a distinctive word that
   * no guide of the game contains.
   */
  private correctWord(word: string, vocabulary: Map<string, number>): string | null {
    if (word.length < 4) return null;
    const key = phoneticKey(word);
    let best: { w: string; n: number; d: number } | null = null;
    for (const [candidate, n] of vocabulary) {
      if (n < 2 || Math.abs(candidate.length - word.length) > 2) continue;
      if (candidate[0] !== word[0] && phoneticKey(candidate[0]) !== key[0]) continue;
      if (phoneticKey(candidate) !== key) continue;
      const d = editDistance(candidate, word, 3);
      if (d > 3) continue;
      if (!best || d < best.d || (d === best.d && n > best.n)) best = { w: candidate, n, d };
    }
    return best?.w ?? null;
  }

  // --- ordinary (non-anchored) search ---------------------------------------

  private async hybridSearch(
    query: string,
    scope: PassageScope,
    topK: number,
    timing: { embedMs: number; retrieveMs: number }
  ): Promise<{ citations: Citation[]; scope: PassageScope }> {
    // Fetch extra so de-duplication still leaves topK.
    const fetchK = Math.min(40, topK * 2 + 4);
    const run = async (filters: RetrievalFilters): Promise<Citation[]> => {
      const r = await this.retrieval.retrieveWithTimings(query, filters, fetchK);
      timing.embedMs += r.embedMs;
      timing.retrieveMs += r.retrieveMs;
      return r.citations;
    };

    if (scope.kind !== 'game') return { citations: await run({}), scope };

    const ids = scope.games.map(g => g.id);
    let citations: Citation[];
    try {
      citations = await run(ids.length === 1 ? { gameId: ids[0] } : { gameIds: ids });
    } catch (err) {
      // Embedding model unreachable: keyword ranking over the game's own text
      // still answers most questions, and beats failing the search.
      if (!isEmbeddingFailure(err)) throw err;
      const t0 = performance.now();
      citations = this.keywordFallback(query, ids, fetchK);
      timing.retrieveMs += performance.now() - t0;
      return { citations, scope };
    }
    if (citations.length === 0) {
      // The resolved row may be a catalogue entry whose guides sit under
      // platform-variant siblings ("Final Fantasy VII (PS1)").
      const seen = new Set(ids);
      const siblings = ids
        .flatMap(id => this.retrieval.findGameIdVariants(id))
        .filter(id => !seen.has(id) && !!seen.add(id));
      if (siblings.length > 0) {
        citations = await run({ gameIds: siblings });
        if (citations.length > 0) {
          scope = { ...scope, games: [...scope.games, ...this.loadGames(siblings)].slice(0, MAX_SCOPE_GAMES) };
        }
      }
    }
    return { citations, scope };
  }

  private keywordFallback(query: string, gameIds: string[], limit: number): Citation[] {
    const text = this.retrieval.getGameTextIndex();
    const hits = text.bm25(gameIds, extractFtsTokens(query), limit);
    const byChunk = new Map(text.passages(gameIds).map(p => [p.chunkId, p]));
    const meta = this.guideMeta(hits.map(h => byChunk.get(h.chunk_id)!.guideId));
    return hits.map(h => {
      const p = byChunk.get(h.chunk_id)!;
      const m = meta.get(p.guideId);
      return {
        guide_id: p.guideId,
        guide_title: m?.title ?? p.guideId,
        game_id: m?.game_id ?? null,
        game_title: m?.game_title ?? null,
        chunk_id: p.chunkId,
        chunk_index: p.chunkIndex,
        gamefaqs_id: null,
        content: p.content,
        excerpt: p.content.slice(0, 300),
        score: -h.rank,
      };
    });
  }

  /** Trim each citation to the excerpt around the query's words and drop
   *  repeats (the same guide filed under two platforms, overlapping chunks). */
  private toPassages(citations: Citation[], terms: QueryTerm[], topK: number): Passage[] {
    const out: Passage[] = [];
    const kept: string[] = [];
    for (const c of citations) {
      if (out.length >= topK) break;
      const body = stripHeader(c.content);
      const win = bestWindow(body, terms, EXCERPT_CHARS);
      const excerpt = body.slice(win.start, win.end);
      const key = dedupeKey(excerpt);
      if (kept.some(k => isDuplicateExcerpt(k, key))) continue;
      kept.push(key);
      out.push({
        guide_id: c.guide_id,
        guide_title: c.guide_title,
        game_id: c.game_id,
        game_title: c.game_title,
        chunk_index: c.chunk_index,
        offset: this.locateInGuide(c.guide_id, body),
        content: c.content,
        excerpt: cleanExcerpt(excerpt),
        excerpt_offset: this.locateInGuide(c.guide_id, excerpt),
        matched_terms: win.hit.filter(w => !w.startsWith('~')),
        score: c.score,
      });
    }
    return out;
  }

  // --- wording --------------------------------------------------------------

  private describe(scope: PassageScope, keywords: PassageSearchResult['keywords'], found: number): string {
    const quote = (words: string[]): string => words.map(w => `"${w}"`).join(', ');
    const where = scope.kind === 'game' ? scope.games[0].title : 'the whole archive';
    const parts: string[] = [];
    if (keywords.not_found.length > 0 && keywords.anchors.length === 0) {
      return `No guide for ${where} mentions ${quote(keywords.not_found)}. Nothing else was searched; try another spelling or a different word.`;
    }
    parts.push(
      scope.kind === 'game'
        ? `Searched ${where}${scope.games.length > 1 ? ` (${scope.games.length} editions/platforms)` : ''}.`
        : 'Searched ALL games (no game was given or recognised); pass `game` for precise results.'
    );
    for (const c of keywords.corrected) {
      parts.push(`No guide mentions "${c.from}"; searched for "${c.to}" instead.`);
    }
    if (keywords.not_found.length > 0) {
      parts.push(`No guide for ${where} mentions ${quote(keywords.not_found)}; results are for ${quote(keywords.anchors)}.`);
    }
    if (keywords.anchors.length > 0 && found > 0) {
      parts.push(`Every passage below contains ${quote(keywords.anchors.slice(0, 1))}${keywords.anchors.length > 1 ? ' or another of the key words' : ''}.`);
    }
    if (found === 0) parts.push('No passages found.');
    return parts.join(' ');
  }

  /**
   * Find where a query occurs inside one guide. Tries, in order: the exact
   * phrase; every term within a few consecutive lines; any term (ranked by how
   * many distinct terms the window holds). Returns excerpts with offsets
   * usable by read_guide. Null when the guide does not exist.
   */
  searchInGuide(guideId: string, query: string, maxHits = 8): GuideSearchResult | null {
    const guide = this.db.get<{ id: string; title: string; content: string }>(
      `SELECT id, title, content FROM guides WHERE id = ?`,
      [guideId]
    );
    if (!guide) return null;

    const content = guide.content;
    const lines = content.split('\n');
    const lineStarts: number[] = new Array(lines.length);
    for (let i = 0, pos = 0; i < lines.length; i++) {
      lineStarts[i] = pos;
      pos += lines[i].length + 1;
    }
    const lower = lines.map(l => l.toLowerCase());
    const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
    const terms = Array.from(new Set(phrase.split(/[^\p{L}\p{N}'+-]+/u).filter(t => t.length > 1)));

    const empty: GuideSearchResult = {
      guide_id: guide.id,
      guide_title: guide.title,
      total_length: content.length,
      match: 'none',
      total_hits: 0,
      hits: [],
    };
    if (!phrase) return empty;

    let match: GuideSearchResult['match'] = 'phrase';
    let hitLines: number[] = [];

    // 1. Exact phrase (whitespace-insensitive within a line).
    for (let i = 0; i < lower.length; i++) {
      if (lower[i].replace(/\s+/g, ' ').includes(phrase)) hitLines.push(i);
    }

    // 2. Every term within a short window of lines.
    // 3. Any term, best windows first.
    if (hitLines.length === 0 && terms.length > 0) {
      const scored: Array<{ line: number; n: number }> = [];
      for (let i = 0; i < lower.length; i++) {
        if (!terms.some(t => lower[i].includes(t))) continue;
        const window = lower.slice(i, i + SEARCH_WINDOW_LINES).join('\n');
        scored.push({ line: i, n: terms.filter(t => window.includes(t)).length });
      }
      const all = scored.filter(s => s.n === terms.length);
      if (all.length > 0) {
        match = 'all_terms';
        hitLines = all.map(s => s.line);
      } else if (scored.length > 0) {
        match = 'any_term';
        const best = Math.max(...scored.map(s => s.n));
        hitLines = scored.filter(s => s.n === best).map(s => s.line);
      }
    }
    if (hitLines.length === 0) return empty;

    // Collapse hits whose excerpts would overlap, so one dense section of the
    // guide yields one excerpt instead of eight near-identical ones.
    const distinct: number[] = [];
    for (const line of hitLines) {
      if (distinct.length === 0 || line - distinct[distinct.length - 1] > EXCERPT_LINES_AFTER) distinct.push(line);
    }

    return {
      guide_id: guide.id,
      guide_title: guide.title,
      total_length: content.length,
      match,
      total_hits: distinct.length,
      hits: distinct.slice(0, maxHits).map(line => {
        const from = Math.max(0, line - EXCERPT_LINES_BEFORE);
        const to = Math.min(lines.length, line + EXCERPT_LINES_AFTER + 1);
        return {
          offset: lineStarts[from],
          line: line + 1,
          excerpt: lines.slice(from, to).join('\n').replace(/\r/g, ''),
        };
      }),
    };
  }

  // Passage text is a verbatim slice of the guide, so it is located by
  // searching the guide for a short run of it. (chunks.char_start is not
  // used: it does not line up with guides.content on the live corpus.) A run
  // of table rules or blank padding is not distinctive, so the probe is taken
  // from the first stretch that has real text in it.
  private locateInGuide(guideId: string, text: string): number | null {
    const body = stripHeader(text);
    for (let at = 0; at + 24 <= body.length && at < 600; at += 40) {
      const probe = body.slice(at, at + LOCATE_PROBE_CHARS);
      if ((probe.match(/[A-Za-z0-9]/g) ?? []).length < 16) continue;
      const row = this.db.get<{ pos: number }>(
        `SELECT instr(content, ?) AS pos FROM guides WHERE id = ?`,
        [probe, guideId]
      );
      if (row && row.pos > 0) return Math.max(0, row.pos - 1 - at);
    }
    return null;
  }

  private guideMeta(guideIds: string[]): Map<string, { title: string; game_id: string | null; game_title: string | null }> {
    const ids = Array.from(new Set(guideIds));
    const out = new Map<string, { title: string; game_id: string | null; game_title: string | null }>();
    if (ids.length === 0) return out;
    const rows = this.db.query<{ id: string; title: string; game_id: string | null; game_title: string | null }>(
      `SELECT g.id, g.title, g.game_id, gm.title AS game_title
       FROM guides g LEFT JOIN games gm ON gm.id = g.game_id
       WHERE g.id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    for (const r of rows) out.set(r.id, { title: r.title, game_id: r.game_id, game_title: r.game_title });
    return out;
  }

  private guideTitles(guideIds: string[]): Map<string, string> {
    return new Map(Array.from(this.guideMeta(guideIds)).map(([id, m]) => [id, m.title]));
  }

  private loadGames(ids: string[]): GameMatch[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.query<GameMatch>(
      `SELECT g.id, g.title, g.platform,
              (SELECT COUNT(*) FROM guides WHERE guides.game_id = g.id) AS guide_count
       FROM games g WHERE g.id IN (${placeholders})`,
      ids
    );
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }
}

function stripHeader(content: string): string {
  return content.replace(CHUNK_HEADER_RE, '');
}

// Excerpts are shown to a reader: drop carriage returns and the runs of blank
// lines and padding that fixed-width guides are full of.
function cleanExcerpt(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isEmbeddingFailure(err: unknown): boolean {
  const message = (err as Error)?.message ?? '';
  return (
    message.startsWith('Embedding API error') ||
    message === 'TIMEOUT' ||
    message.includes('fetch failed') ||
    message.includes('ECONNREFUSED')
  );
}
