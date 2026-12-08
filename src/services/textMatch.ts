// Pure text helpers for keyword-anchored passage search: finding where query
// terms occur in a passage, choosing the best excerpt window around them,
// judging whether text reads like gameplay instruction, de-duplicating
// excerpts, and a phonetic key for matching misheard words.

export interface QueryTerm {
  /** The word as it appeared in the query, lower-cased. */
  word: string;
  /** Porter stem (what the FTS index stores); matching is by stem prefix. */
  stem: string;
  /** Contribution to a window's score when the term occurs in it. */
  weight: number;
  /** Distinctive terms: a passage without them is not about what was asked. */
  anchor: boolean;
  /** Matches something other than a word stem (e.g. any number). */
  pattern?: RegExp;
}

export interface WindowMatch {
  /** Character range of the excerpt within the passage text. */
  start: number;
  end: number;
  /** Sum of weights of the distinct terms that occur in the window. */
  score: number;
  /** Words (QueryTerm.word) that occur in the window. */
  hit: string[];
  /** Distance in characters spanned by the first occurrence of each hit term
   *  nearest the window's best cluster; 0 when fewer than two terms hit. */
  span: number;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches a word whose stem is `stem`: the stem at a word start, then any
 *  word characters ("sell" → sell, sells, selling, seller). Run it against
 *  lower-cased text. */
export function stemRegex(stem: string): RegExp {
  return new RegExp(`(?<![a-z0-9])${escapeRe(stem.toLowerCase())}[a-z0-9]*`, 'g');
}

/** Start offsets of every occurrence of each term in lower-cased text. */
export function termPositions(lowerText: string, terms: QueryTerm[]): number[][] {
  return terms.map(t => {
    const re = t.pattern ? new RegExp(t.pattern.source, 'g') : stemRegex(t.stem);
    const out: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(lowerText)) !== null) {
      out.push(m.index);
      if (m[0].length === 0) re.lastIndex++;
    }
    return out;
  });
}

/**
 * Choose the `size`-character window of `text` that holds the highest total
 * weight of distinct query terms; ties go to the window whose terms sit
 * closest together. The window is centred on the matched terms and then
 * snapped outward to line boundaries so the excerpt does not start mid-word.
 * With no term present it returns the start of the text.
 */
export function bestWindow(text: string, terms: QueryTerm[], size: number): WindowMatch {
  const lower = text.toLowerCase();
  const positions = termPositions(lower, terms);
  const events: Array<{ pos: number; term: number }> = [];
  positions.forEach((list, term) => list.forEach(pos => events.push({ pos, term })));
  events.sort((a, b) => a.pos - b.pos);

  if (events.length === 0) {
    const end = snapEnd(text, Math.min(text.length, size));
    return { start: 0, end, score: 0, hit: [], span: 0 };
  }

  // Slide over occurrences: for each left edge, extend right while inside
  // `size`, tracking which distinct terms the window holds.
  let best = { score: -1, span: Infinity, left: 0, right: 0, hit: [] as number[] };
  const counts = new Array<number>(terms.length).fill(0);
  let right = 0;
  let score = 0;
  for (let left = 0; left < events.length; left++) {
    while (right < events.length && events[right].pos - events[left].pos < size) {
      const t = events[right].term;
      if (counts[t]++ === 0) score += terms[t].weight;
      right++;
    }
    // Tightest span that still holds every term present in this window:
    // from this left edge to the last first-occurrence among its terms.
    const seen = new Set<number>();
    let lastNeeded = events[left].pos;
    for (let i = left; i < right; i++) {
      if (!seen.has(events[i].term)) {
        seen.add(events[i].term);
        lastNeeded = events[i].pos;
      }
    }
    const span = lastNeeded - events[left].pos;
    if (score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && span < best.span)) {
      best = { score, span, left: events[left].pos, right: lastNeeded, hit: Array.from(seen) };
    }
    const t = events[left].term;
    if (--counts[t] === 0) score -= terms[t].weight;
  }

  // Centre the window on the matched cluster.
  const clusterMid = Math.floor((best.left + best.right) / 2);
  let start = Math.max(0, Math.min(clusterMid - Math.floor(size / 2), text.length - size));
  start = Math.max(0, Math.min(start, best.left)); // never cut the first hit off
  let end = Math.min(text.length, start + size);
  start = snapStart(text, start);
  end = snapEnd(text, end);
  return {
    start,
    end,
    score: best.score,
    hit: best.hit.map(i => terms[i].word),
    span: best.hit.length > 1 ? best.span : 0,
  };
}

// Move a window start back to the beginning of its line, if that is close.
function snapStart(text: string, start: number): number {
  if (start <= 0) return 0;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (start - lineStart <= 100) return lineStart;
  // Long line: at least start on a word boundary.
  const space = text.indexOf(' ', start);
  return space !== -1 && space - start < 20 ? space + 1 : start;
}

// Move a window end forward to the end of its line, if that is close.
function snapEnd(text: string, end: number): number {
  if (end >= text.length) return text.length;
  const lineEnd = text.indexOf('\n', end);
  if (lineEnd !== -1 && lineEnd - end <= 100) return lineEnd;
  const space = text.lastIndexOf(' ', end);
  return space > end - 20 ? space : end;
}

// Second-person and instruction words. Walkthrough prose addresses the player
// ("you'll find", "head to", "talk to"); in-game book text, lore quotations
// and item tables do not.
const GAMEPLAY_RE =
  /\b(?:you|your|you'll|you're|youll|go|head|talk|speak|take|grab|get|find|buy|sell|loot|steal|kill|use|equip|enter|return|pick)\b/g;

/**
 * How much a piece of text reads like instructions to the player, 0..1.
 * Saturates quickly: a couple of "you ... go ... take" in a 700-character
 * excerpt is already clearly gameplay.
 */
export function gameplayScore(text: string): number {
  const words = text.length / 6; // rough word count
  if (words < 5) return 0;
  const hits = (text.toLowerCase().match(GAMEPLAY_RE) ?? []).length;
  const score = Math.min(1, hits / words / 0.05);
  // Text that is mostly quoted speech is dialogue or a transcribed in-game
  // book, where "you" addresses a character rather than the player.
  const quoteMarks = (text.match(/["\u201c\u201d]/g) ?? []).length;
  return quoteMarks >= 6 ? score * 0.4 : score;
}

/**
 * Smallest distance in characters between occurrences of two different terms
 * in lower-cased text, or null when fewer than two of the terms occur.
 */
export function closestPairDistance(lowerText: string, terms: QueryTerm[]): number | null {
  const events: Array<{ pos: number; term: number }> = [];
  termPositions(lowerText, terms).forEach((list, term) => list.forEach(pos => events.push({ pos, term })));
  events.sort((a, b) => a.pos - b.pos);
  let best: number | null = null;
  for (let i = 1; i < events.length; i++) {
    if (events[i].term !== events[i - 1].term) {
      const d = events[i].pos - events[i - 1].pos;
      if (best === null || d < best) best = d;
    }
  }
  return best;
}

/** Canonical form for spotting the same excerpt returned twice (the same
 *  guide filed under two platforms, or overlapping chunks). */
export function dedupeKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** True when two excerpts (as dedupeKey strings) are the same text or
 *  overlapping windows of the same passage. */
export function isDuplicateExcerpt(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 80) return long.includes(short);
  // Compare a few fixed slices of the shorter text: overlapping windows share
  // long runs even when their edges differ.
  const slice = Math.min(120, Math.floor(short.length / 3));
  const shares = (at: number): boolean => long.includes(short.slice(at, at + slice));
  // The middle of an excerpt is where its hit is: two excerpts are the same
  // place only if they share that, plus one of the edges. (Edges alone can
  // match by coincidence — repeated headers, table rules, boilerplate.)
  return shares(Math.floor((short.length - slice) / 2)) && (shares(0) || shares(short.length - slice));
}

/**
 * Coarse phonetic key, for matching a misheard or misspelt word against the
 * words guides actually use ("scuma" and "skooma" both give "SKM-"). Keeps the
 * first sound and the consonant skeleton; vowels after the first letter and
 * doubled letters are dropped, and letters that sound alike are merged.
 */
export function phoneticKey(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w
    .replace(/ph/g, 'f')
    .replace(/gh/g, 'g')
    .replace(/ck/g, 'k')
    .replace(/sch/g, 'sk')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/[cq]/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/v/g, 'f')
    .replace(/[dt]/g, 't')
    .replace(/[bp]/g, 'p')
    .replace(/[jg]/g, 'k')
    .replace(/[wy]/g, '');
  const first = /[aeiou]/.test(w[0] ?? '') ? 'A' : (w[0] ?? '');
  const rest = w.slice(1).replace(/[aeiouh]/g, '');
  // A sounded final vowel is part of how the word is heard ("scuma" is not
  // "scum"); a final "e" is usually silent.
  const tail = /[aiou]$/.test(w) && w.length > 1 ? '-' : '';
  return (first + rest).replace(/(.)\1+/g, '$1').toUpperCase() + tail;
}

/** Levenshtein distance, capped: returns `cap + 1` once it exceeds `cap`. */
export function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Does `text` mention the term on its own, rather than only as part of a
 * longer capitalised name? "a bunch of Moon Sugar and Skooma that Arille won't
 * touch" mentions skooma; "the Good Skooma Pipe" and "Confessions of a
 * Skooma-Eater" name something else. A neighbouring capitalised word that is
 * itself one of the query's words ("Psycho Mantis") does not count against it.
 */
export function hasStandaloneMention(text: string, stem: string, queryStems: string[]): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(stem)}[A-Za-z0-9]*`, 'gi');
  const isQueryWord = (word: string): boolean => {
    const w = word.toLowerCase();
    return queryStems.some(q => w.startsWith(q.toLowerCase()));
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 30), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
    // Next word on the same line, joined by a space or hyphen.
    const next = /^(?:-| )([A-Za-z][A-Za-z']*)/.exec(after)?.[1];
    const prev = /([A-Za-z][A-Za-z']*)(?:-| )$/.exec(before)?.[1];
    const hyphenated = after.startsWith('-') || before.endsWith('-');
    const cap = (w: string | undefined): boolean => !!w && /^[A-Z]/.test(w) && !isQueryWord(w);
    // A capitalised neighbour only signals a name when the term itself is
    // capitalised there ("Skooma Pipe"), not in running prose after a name.
    const termCapitalised = /^[A-Z]/.test(m[0]);
    // A capitalised word before the term may just be starting a sentence
    // ("Fight Psycho Mantis"); it is part of a name only mid-sentence.
    const beforePrev = before.slice(0, Math.max(0, before.length - 1 - (prev?.length ?? 0)));
    const prevInName = cap(prev) && beforePrev.trim() !== '' && !/[.!?:]\s*$/.test(beforePrev);
    const inName = hyphenated || (termCapitalised && (cap(next) || prevInName));
    if (!inName) return true;
  }
  return false;
}

// Player slang that these (mostly 1998-2010) guides write differently. The
// question's word is kept; the guides' words are added alongside it.
const SLANG: Record<string, string[]> = {
  xp: ['experience', 'exp'],
  exp: ['experience'],
  grind: ['best', 'place', 'level', 'up', 'training'],
  grinding: ['best', 'place', 'level', 'up', 'training'],
  farm: ['earn', 'fast', 'best', 'place'],
  farming: ['earn', 'fast', 'best', 'place'],
  lvl: ['level'],
  leveling: ['level', 'up'],
  levelling: ['level', 'up'],
  op: ['best', 'strongest'],
  buff: ['boost', 'increase'],
  nerf: ['weaker'],
  respec: ['reset', 'stats'],
  loot: ['items', 'treasure'],
};

/**
 * Add the words guides use for the slang a question uses ("grinding for xp" →
 * "grinding for xp best place level up training experience exp"). Returns the query
 * unchanged when it contains none. Words already present are not repeated.
 */
export function expandSlang(query: string): string {
  const words = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const have = new Set(words);
  const extra: string[] = [];
  for (const w of words) {
    for (const add of SLANG[w] ?? []) {
      if (!have.has(add)) {
        have.add(add);
        extra.push(add);
      }
    }
  }
  return extra.length > 0 ? `${query} ${extra.join(' ')}` : query;
}
