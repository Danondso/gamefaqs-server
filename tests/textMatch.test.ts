import { describe, it, expect } from 'vitest';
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
} from '../src/services/textMatch';

const term = (word: string, weight = 1, anchor = false, stem = word): QueryTerm => ({ word, stem, weight, anchor });

describe('stemRegex', () => {
  it('matches the stem at a word start with any ending, not inside another word', () => {
    const hits = (text: string) => text.match(stemRegex('sell')) ?? [];
    expect(hits('he sells it, selling more; the seller resells')).toEqual(['sells', 'selling', 'seller']);
  });
});

describe('bestWindow', () => {
  const filler = (n: number) => 'lorem ipsum dolor sit amet. '.repeat(n);

  it('centres the excerpt on the terms and keeps it near the requested size', () => {
    const text = `${filler(40)}You can buy skooma from the trader in Balmora.\n${filler(40)}`;
    const win = bestWindow(text, [term('skooma', 3, true), term('balmora', 3, true)], 300);
    const excerpt = text.slice(win.start, win.end);
    expect(excerpt).toContain('skooma');
    expect(excerpt).toContain('Balmora');
    expect(excerpt.length).toBeGreaterThan(250);
    expect(excerpt.length).toBeLessThan(420);
    expect(win.hit.sort()).toEqual(['balmora', 'skooma']);
  });

  it('prefers the window holding more distinct terms over repeats of one', () => {
    const text = `skooma skooma skooma skooma.\n${filler(30)}Find skooma in the Balmora warehouse.\n${filler(5)}`;
    const win = bestWindow(text, [term('skooma', 3, true), term('balmora', 3, true), term('warehouse')], 200);
    expect(text.slice(win.start, win.end)).toContain('Balmora warehouse');
  });

  it('prefers the tighter cluster when two windows hold the same terms', () => {
    const loose = `skooma ${'x '.repeat(80)}balmora`;
    const text = `${loose}\n${filler(40)}skooma in balmora\n${filler(3)}`;
    const win = bestWindow(text, [term('skooma'), term('balmora')], 220);
    expect(win.span).toBeLessThan(20);
    expect(text.slice(win.start, win.end)).toContain('skooma in balmora');
  });

  it('weights terms: one heavy term beats two light ones', () => {
    const text = `find and get things here.\n${filler(40)}the skooma is here.\n${filler(3)}`;
    const win = bestWindow(text, [term('skooma', 3, true), term('find', 0.4), term('get', 0.4)], 150);
    expect(win.hit).toEqual(['skooma']);
  });

  it('starts on a line boundary rather than mid-word', () => {
    const text = `${filler(20)}\nSecond line starts here and mentions skooma once.\n${filler(20)}`;
    const win = bestWindow(text, [term('skooma')], 120);
    expect(win.start === 0 || text[win.start - 1] === '\n' || text[win.start - 1] === ' ').toBe(true);
  });

  it('returns the start of the text when no term occurs', () => {
    const text = filler(60);
    const win = bestWindow(text, [term('skooma')], 200);
    expect(win.start).toBe(0);
    expect(win.hit).toEqual([]);
    expect(win.score).toBe(0);
    expect(win.end).toBeLessThan(320);
  });

  it('handles text shorter than the window', () => {
    const win = bestWindow('skooma here', [term('skooma')], 700);
    expect([win.start, win.end]).toEqual([0, 11]);
  });
});

describe('gameplayScore', () => {
  it('is high for instructions to the player and low for lore, tables and quoted speech', () => {
    const walkthrough = "Head to the warehouse and pick the lock. You can grab a bunch of skooma there, then sell it to Ajira when you get to Balmora.";
    const lore = 'The Khajiit of Elsweyr can vary in appearance from nearly Elven to the cathay-raht. Khajiit of all breeds have a weakness for sweets, especially the drug known as skooma.';
    const table = 'potion_skooma_01\n    Skooma\n    Alchemy\n    1.00\n    500\n    p_drain_luck_q\n    Spoiled Cure Disease Potion';
    const dialogue = '"Sheggorath, you are the Skooma Cat, for what is crazier than a cat on skooma?"\n"Merrunz, you are the Ja\'Khajiit."\n"Mafala, you are the Clan Mother."\n"Take your rest, you who go."';
    expect(gameplayScore(walkthrough)).toBeGreaterThan(0.9);
    expect(gameplayScore(lore)).toBeLessThan(0.2);
    expect(gameplayScore(table)).toBe(0);
    expect(gameplayScore(dialogue)).toBeLessThan(0.5);
  });
});

describe('duplicate detection', () => {
  const a = 'Before you are finished in Seyda Neen you will probably have a bunch of Moon Sugar and Skooma that Arille will not touch. Ajira at the Balmora Mages Guild will happily buy it all. Eventually you have to head there anyway.';

  it('treats formatting-only differences as the same excerpt', () => {
    expect(dedupeKey('  Moon  Sugar,\r\nand SKOOMA! ')).toBe('moon sugar and skooma');
    expect(isDuplicateExcerpt(dedupeKey(a), dedupeKey(a.replace(/ /g, '  ')))).toBe(true);
  });

  it('treats overlapping windows of one passage as duplicates', () => {
    const shifted = `${a.slice(40)} So why not pay her a visit while you are in town?`;
    expect(isDuplicateExcerpt(dedupeKey(a), dedupeKey(shifted))).toBe(true);
  });

  it('keeps different passages apart', () => {
    const other = 'Raid the excise office warehouse using the lockpick you got. In there you can get a bunch of moonsugar and skooma, which will be worth some good money later on in the game for sure.';
    expect(isDuplicateExcerpt(dedupeKey(a), dedupeKey(other))).toBe(false);
  });
});

describe('phoneticKey / editDistance', () => {
  it('gives misheard and correct spellings the same key', () => {
    expect(phoneticKey('scuma')).toBe(phoneticKey('skooma'));
    expect(phoneticKey('skuma')).toBe(phoneticKey('skooma'));
    expect(phoneticKey('balmorra')).toBe(phoneticKey('balmora'));
  });

  it('keeps words that sound different apart', () => {
    expect(phoneticKey('scum')).not.toBe(phoneticKey('skooma')); // no final vowel
    expect(phoneticKey('skooma')).not.toBe(phoneticKey('skaal'));
    expect(phoneticKey('balmora')).not.toBe(phoneticKey('caldera'));
  });

  it('computes a capped edit distance', () => {
    expect(editDistance('scuma', 'skooma', 3)).toBe(3);
    expect(editDistance('skooma', 'skooma', 3)).toBe(0);
    expect(editDistance('skooma', 'morrowind', 3)).toBe(4); // capped
  });
});

describe('hasStandaloneMention', () => {
  const q = ['skooma', 'find'];
  it('accepts a mention in running prose or as a list entry', () => {
    expect(hasStandaloneMention("a bunch of Moon Sugar and Skooma that Arille won't touch", 'skooma', q)).toBe(true);
    expect(hasStandaloneMention('you can get moonsugar and skooma, which sells well', 'skooma', q)).toBe(true);
    expect(hasStandaloneMention('Skooma\n    Alchemy', 'skooma', q)).toBe(true);
    expect(hasStandaloneMention('Head to Balmora. Skooma is illegal there', 'skooma', q)).toBe(true);
  });

  it('rejects a term that only appears inside a longer name', () => {
    expect(hasStandaloneMention("selling off the Good Skooma Pipe and the rest", 'skooma', q)).toBe(false);
    expect(hasStandaloneMention('Confessions of a Skooma-Eater', 'skooma', q)).toBe(false);
    expect(hasStandaloneMention("Take Tsiya's Skooma Pipe and the Note", 'skooma', q)).toBe(false);
  });

  it('does not count a neighbouring query word, or a sentence-starting word, as a name', () => {
    const boss = ['psycho', 'manti'];
    expect(hasStandaloneMention('Fight Psycho Mantis in the lab', 'psycho', boss)).toBe(true);
    expect(hasStandaloneMention('Fight Psycho Mantis in the lab', 'manti', boss)).toBe(true);
  });
});

describe('closestPairDistance', () => {
  it('measures the nearest occurrences of two different terms', () => {
    const terms = [term('skooma'), term('balmora')];
    expect(closestPairDistance('skooma far away '.repeat(3) + 'then skooma in balmora', terms)).toBe(10);
    expect(closestPairDistance('only skooma skooma here', terms)).toBeNull();
  });
});

describe('expandSlang', () => {
  it('adds the words guides use, keeps the question, and repeats nothing', () => {
    expect(expandSlang('grinding for xp')).toBe('grinding for xp best place level up training experience exp');
    expect(expandSlang('best place to level up xp')).toBe('best place to level up xp experience exp');
  });

  it('leaves a query without slang untouched', () => {
    expect(expandSlang('How do I beat Lavos?')).toBe('How do I beat Lavos?');
  });
});
