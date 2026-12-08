// Unit tests for the benchmark scoring helpers — these decide pass/fail for
// every bench question, so they get real coverage even though the benches
// themselves are gated behind RAG_BENCH=1.

import { describe, it, expect } from 'vitest';
import {
  keywordPattern,
  countKeywordHits,
  checkTitleRecall,
  selectQuestions,
  ALL_QUESTIONS,
  ANSWER_PATTERNS,
  RX_FF9,
  RX_MGS1,
  type BenchQuestion,
} from './benchmarks/questions';

describe('keywordPattern', () => {
  it('does not match inside words (the substring bugs)', () => {
    expect(keywordPattern('no').test('I know the answer')).toBe(false);
    expect(keywordPattern('no').test('you cannot do that')).toBe(false);
    expect(keywordPattern('not').test('another thing')).toBe(false);
    expect(keywordPattern('8').test('released in 1989')).toBe(false);
    expect(keywordPattern('8').test('about 80% done')).toBe(false);
  });

  it('matches at word boundaries', () => {
    expect(keywordPattern('no').test('No, there is none')).toBe(true);
    expect(keywordPattern('8').test('there are 8 shards')).toBe(true);
    expect(keywordPattern('not').test('it is not possible')).toBe(true);
    expect(keywordPattern('no boss').test('there is no boss in Tetris')).toBe(true);
  });

  it('handles keywords with non-word edge characters', () => {
    expect(keywordPattern('NG+').test('only in NG+ runs')).toBe(true);
    expect(keywordPattern('W-Item').test('use the W-Item materia')).toBe(true);
    expect(keywordPattern('NG+').test('WRONG+ thing')).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(keywordPattern('buster sword').test('the BUSTER SWORD is')).toBe(true);
  });
});

describe('countKeywordHits', () => {
  it('counts each matching keyword once', () => {
    expect(countKeywordHits('Sub-Zero fatality: press down', ['fatality', 'Sub-Zero', 'Scorpion'])).toBe(2);
  });
  it('returns 0 for empty/undefined keyword lists', () => {
    expect(countKeywordHits('anything', undefined)).toBe(0);
    expect(countKeywordHits('anything', [])).toBe(0);
  });
});

describe('checkTitleRecall', () => {
  const q: BenchQuestion = {
    question: 'test',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: /\bdiablo\s+(2|ii)\b/i,
  };

  it('matches the canonical game_title first', () => {
    const r = checkTitleRecall(q, [
      { guide_title: 'Diablo II — Sashanan', game_title: 'Diablo II' },
    ]);
    expect(r.hit).toBe(true);
    expect(r.matchedTitle).toBe('Diablo II');
  });

  it('does NOT consult guide_title when game_title is present (author collisions)', () => {
    // Author byline contains "Diablo 2" but the linked game is something else:
    // must not count as recall.
    const r = checkTitleRecall(q, [
      { guide_title: 'Some Game — author known as Diablo 2 Fan', game_title: 'Some Game' },
    ]);
    expect(r.hit).toBe(false);
  });

  it('falls back to guide_title only for unlinked guides', () => {
    const r = checkTitleRecall(q, [
      { guide_title: 'Diablo II strategy compendium', game_title: null },
    ]);
    expect(r.hit).toBe(true);
  });

  it('supports substring expectations', () => {
    const amb: BenchQuestion = {
      question: 'test',
      kind: 'ambiguous',
      set: 'dev',
      expectedTitleSubstrings: ['Final Fantasy'],
    };
    expect(checkTitleRecall(amb, [{ guide_title: 'x', game_title: 'Final Fantasy Tactics' }]).hit).toBe(true);
    expect(checkTitleRecall(amb, [{ guide_title: 'x', game_title: 'Chrono Trigger' }]).hit).toBe(false);
  });
});

describe('title regexes (installment discrimination)', () => {
  it('FF9 does not match FFX or FF VIII', () => {
    expect(RX_FF9.test('Final Fantasy IX')).toBe(true);
    expect(RX_FF9.test('Final Fantasy X')).toBe(false);
    expect(RX_FF9.test('Final Fantasy VIII')).toBe(false);
  });

  it('MGS1 regex rejects later installments but accepts bundling collections', () => {
    expect(RX_MGS1.test('Metal Gear Solid')).toBe(true);
    expect(RX_MGS1.test('Metal Gear Solid: The Twin Snakes')).toBe(true);
    expect(RX_MGS1.test('Metal Gear Solid the Legacy Collection')).toBe(true);
    expect(RX_MGS1.test('Metal Gear Solid 2 Sons of Liberty')).toBe(false);
    expect(RX_MGS1.test('Metal Gear Solid 3 Snake Eater')).toBe(false);
  });
});

describe('selectQuestions', () => {
  it('defaults to dev, supports holdout and all', () => {
    const dev = selectQuestions(undefined);
    const holdout = selectQuestions('holdout');
    const all = selectQuestions('all');
    expect(dev.every(q => q.set === 'dev')).toBe(true);
    expect(holdout.every(q => q.set === 'holdout')).toBe(true);
    expect(all.length).toBe(dev.length + holdout.length);
    expect(all.length).toBe(ALL_QUESTIONS.length);
  });

  it('rejects unknown set names', () => {
    expect(() => selectQuestions('prod')).toThrow(/RAG_BENCH_SET/);
  });

  it('every question has a recall expectation or is trick/unanswerable', () => {
    for (const q of ALL_QUESTIONS) {
      if (q.kind === 'specific' || q.kind === 'ambiguous') {
        expect(
          !!q.expectedTitleRegex || (q.expectedTitleSubstrings?.length ?? 0) > 0,
          `${q.question} has no title expectation`
        ).toBe(true);
      }
    }
  });

  it('every answer pattern is keyed by an existing question', () => {
    const texts = new Set(ALL_QUESTIONS.map(q => q.question));
    for (const question of Object.keys(ANSWER_PATTERNS)) {
      expect(texts.has(question), `ANSWER_PATTERNS key is not a question: ${question}`).toBe(true);
    }
  });

  it('question texts are unique (baseline keys on them)', () => {
    const texts = ALL_QUESTIONS.map(q => q.question);
    expect(new Set(texts).size).toBe(texts.length);
  });
});
