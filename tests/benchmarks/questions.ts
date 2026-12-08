// Shared question set + matching helpers for the RAG benchmarks.
//
// Consumed by:
//   - rag-accuracy.test.ts      (end-to-end: retrieval + synthesis)
//   - retrieval-recall.test.ts  (retrieval only, via POST /api/guides/retrieve)
//
// dev vs holdout:
//   `dev`     — the original question set. Retrieval constants (token budgets,
//               decoration tokens, low-signal lists) were tuned against these,
//               so a pass here partly reflects fitting, not generalization.
//               Iterate against dev.
//   `holdout` — never used to tune retrieval code or constants. Run
//               occasionally (RAG_BENCH_SET=holdout or =all) to check that
//               dev-set gains generalize. If dev climbs while holdout stays
//               flat, the change is overfit to the dev questions.
//
// Keep it this way: when a holdout question motivates a code change, it is
// burned — move it to dev and write a fresh holdout question.

export type QuestionKind = 'specific' | 'ambiguous' | 'trick' | 'unanswerable';
export type QuestionSet = 'dev' | 'holdout';

export interface BenchQuestion {
  question: string;
  kind: QuestionKind;
  set: QuestionSet;
  // Match priority: regex if present, else substrings (case-insensitive).
  // For `specific`, prefer regex with \b boundaries. Matched against the
  // citation's canonical `game_title` first, falling back to `guide_title`
  // for unlinked guides.
  expectedTitleRegex?: RegExp;
  expectedTitleSubstrings?: string[];
  // Soft signal for `specific`/`ambiguous`: which keywords we expect in the
  // synthesized answer. Hard signal for `trick`: at least one keyword present
  // OR no_answer=true counts as "premise corrected." Matched with word
  // boundaries (see keywordPattern), not bare substrings.
  expectedAnswerKeywords?: string[];
  /**
   * Keywords whose presence in the answer counts as a regression. Used to
   * catch scenario blending (e.g. NG+ stat thresholds in a plain Lavos
   * answer) and other "the model dragged in content from the wrong scenario"
   * failures. Any hit fails the question.
   */
  unexpectedAnswerKeywords?: string[];
  notes?: string;
}

// ---------------------------------------------------------------------------
// Title regexes. \b in JS handles the common case (word boundaries around
// alphanumerics); roman-numeral matches like \bvii\b correctly do NOT match
// \bviii\b because the trailing I is a word char.
// Compilation/anthology titles that bundle a specific installment count as a
// hit for that installment's question (e.g. "Metal Gear Solid the Legacy
// Collection" contains MGS2). Only compilations seen in the live corpus are
// enumerated.
// ---------------------------------------------------------------------------
export const RX_FF7 = /\b(final\s+fantasy\s+(vii|7)|ff\s*7|advent\s+children)\b/i;
export const RX_FF6 = /\b(final\s+fantasy\s+(vi|6|iii|anthology)|ff\s*6)\b/i;
export const RX_FF9 = /\b(final\s+fantasy\s+(ix|9)|ff\s*9)\b/i;
export const RX_FFX = /\b(final\s+fantasy\s+(x|10|x\s*\/\s*x-2|x\s+hd)|ffx)\b/i;
export const RX_OOT = /\b(ocarina\s+of\s+time|oot)\b/i;
export const RX_BOTW = /\b(breath\s+of\s+the\s+wild|botw)\b/i;
export const RX_WW = /\b(wind\s+waker|tww)\b/i;
export const RX_LINKS_AWAKENING = /\blink.?s\s+awakening\b/i;
export const RX_SOTN = /\b(symphony\s+of\s+the\s+night|sotn|castlevania\s+requiem|castlevania\s+anniversary\s+collection)\b/i;
export const RX_RE4 = /\b(resident\s+evil\s+4|biohazard\s+4|re\s*4)\b/i;
export const RX_RE_SERIES = /\b(resident\s+evil|biohazard)\b/i;
// MGS2 lives in: Sons of Liberty (PS2/Xbox), HD Collection, Legacy Collection,
// Master Collection. All are valid sources for Otacon's password.
export const RX_MGS2 = /\b(metal\s+gear\s+solid\s+(2|(?:the\s+)?(?:legacy|hd|master)\s+collection)|sons\s+of\s+liberty|mgs\s*2)\b/i;
// MGS1 only: bare "Metal Gear Solid" (no installment digit following), the
// GameCube remake, or the collections that bundle it.
export const RX_MGS1 = /\b(metal\s+gear\s+solid(?!\s*[2345v])|twin\s+snakes|mgs\s*1|(?:the\s+)?(?:legacy|master)\s+collection)\b/i;
export const RX_MGS_SERIES = /\b(metal\s+gear|mgs)\b/i;
// Pokemon Red/Blue — exclude Rescue Team and other "Red <Word>" titles by
// requiring the next word to be Blue/Yellow/version/edition or end-of-title.
export const RX_POKEMON_RB = /\bpok[eé]mon\s+(red|blue)\s*(?:$|\b(?:and|\/|version|edition|blue|red|yellow)\b)/i;
export const RX_POKEMON_SERIES = /\bpok[eé]mon\b/i;
export const RX_SM64 = /\b(super\s+mario\s+64|mario\s+64|sm64|super\s+mario\s+3d\s+all-?stars)\b/i;
export const RX_CHRONO = /\bchrono\s+trigger\b/i;
// D2 lives in Battle Chest (D1+D2+LoD) and Resurrected. Both ship the same level cap.
export const RX_D2 = /\b(diablo\s+(2|ii|battle\s+chest)|d2|diablo\s+ii\s+resurrected)\b/i;
export const RX_DIABLO_SERIES = /\bdiablo\b/i;
export const RX_GTA_SA = /\b(san\s+andreas|gta\s*:?\s*sa)\b/i;
export const RX_PORTAL = /\bportal\b/i;
export const RX_TETRIS = /\btetris\b/i;
export const RX_ZELDA_3D = /\b(ocarina|majora|wind\s+waker|twilight\s+princess|skyward\s+sword|breath\s+of\s+the\s+wild|tears\s+of\s+the\s+kingdom|botw|totk)\b/i;
export const RX_SUPER_METROID = /\bsuper\s+metroid\b/i;
export const RX_SONIC2 = /\bsonic\s+(?:the\s+)?hedgehog\s+2\b|\bsonic\s+2\b/i;
export const RX_SF2 = /\b(street\s+fighter\s+(ii|2)|ssf2|sf\s*2)\b/i;
export const RX_MK2 = /\bmortal\s+kombat\s+(ii|2)\b/i;
export const RX_EARTHBOUND = /\b(earthbound|mother\s+2)\b/i;
export const RX_BANJO = /\bbanjo[\s-]*kazooie\b/i;
export const RX_KH1 = /\bkingdom\s+hearts\b/i;
export const RX_SH2 = /\bsilent\s+hill\s+2\b/i;
export const RX_DKC = /\bdonkey\s+kong\s+country\b/i;
export const RX_STARCRAFT = /\bstarcraft\b/i;
export const RX_HALF_LIFE = /\bhalf[\s-]*life\b/i;
export const RX_MEGAMAN2 = /\bmega\s*man\s+(ii|2)\b/i;

// ---------------------------------------------------------------------------
// Dev set — the original 35 questions. Retrieval constants were tuned against
// these; treat passes as necessary, not sufficient.
// ---------------------------------------------------------------------------
const DEV_QUESTIONS: BenchQuestion[] = [
  // ---- Specific: installment matters --------------------------------------
  {
    question: 'How do I beat Sephiroth in Final Fantasy VII?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['Sephiroth'],
  },
  {
    question: 'What is the password for Otacon in Metal Gear Solid 2?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_MGS2,
    expectedAnswerKeywords: ['Otacon'],
  },
  {
    question: 'How do I get the Master Sword in Ocarina of Time?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_OOT,
    expectedAnswerKeywords: ['Master Sword'],
    notes: 'Was previously accepting any Zelda guide as a hit; tightened.',
  },
  {
    question: 'How do I beat the Elite Four in Pokemon Red?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_POKEMON_RB,
    expectedAnswerKeywords: ['Elite Four'],
  },
  {
    question: 'How do I beat Krauser in Resident Evil 4?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_RE4,
    expectedAnswerKeywords: ['Krauser'],
  },
  {
    question: 'How do I get all 120 stars in Super Mario 64?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_SM64,
    expectedAnswerKeywords: ['stars'],
  },
  {
    question: 'How do I beat Lavos in Chrono Trigger?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_CHRONO,
    expectedAnswerKeywords: ['Lavos'],
    // The plain question must NOT drag in NG+-only content (Level 60+, Crono's
    // Rainbow, Nova Armor, the Lucca pod / NG+ early-Lavos trick).
    unexpectedAnswerKeywords: ['New Game+', 'NG+', 'Rainbow Sword', 'Nova Armor', "Lucca's pod"],
  },
  {
    question: 'How do I beat Lavos early in Chrono Trigger?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_CHRONO,
    expectedAnswerKeywords: ['New Game', 'Lavos'],
    notes: 'The "early Lavos" fight is NG+-only. The answer SHOULD reference NG+, the Lucca pod trick, or similar gating.',
  },
  {
    question: 'How do I beat Kefka in Final Fantasy VI?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF6,
    expectedAnswerKeywords: ['Kefka'],
    notes: 'FF6 was released as Final Fantasy III in the US — the regex accepts both. Note this still matches JP/DS FF3 (a different game); rely on the answer keyword to disambiguate.',
  },
  {
    question: 'How do I find the inverted castle in Castlevania Symphony of the Night?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_SOTN,
    expectedAnswerKeywords: ['inverted castle'],
    notes: 'Was previously accepting any Castlevania guide as a hit; tightened.',
  },
  {
    question: 'How do I get to the secret cow level in Diablo 2?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_D2,
    expectedAnswerKeywords: ['cow'],
  },
  {
    question: "Who's the first enemy I fight in Final Fantasy X?",
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FFX,
    expectedAnswerKeywords: ['Sin', 'Sinscale', 'Klikk', 'Geosgaeno'],
    notes: 'Multiple plausible "first enemies"; synth should name at least one.',
  },
  {
    question: 'What weapon does Cloud start with?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['Buster Sword', 'Buster'],
    notes: 'No game name. Tests embedding-only disambiguation from "Cloud".',
  },
  {
    question: 'How do I solve the first puzzle in Portal?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_PORTAL,
    expectedAnswerKeywords: ['cube', 'button', 'companion'],
    notes: '"Portal" is a generic word — tests whether the embedding picks the game.',
  },
  {
    question: 'How do I solve the church window puzzle in Resident Evil 4?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_RE4,
    expectedAnswerKeywords: ['rotate', 'panel', 'symbol', 'altar'],
  },
  {
    question: 'How many stars are in Super Mario 64?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_SM64,
    expectedAnswerKeywords: ['120'],
  },
  {
    question: 'What is the max level in Diablo 2?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_D2,
    expectedAnswerKeywords: ['99'],
  },
  {
    question: 'How many Triforce shards are in Wind Waker?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_WW,
    expectedAnswerKeywords: ['8', 'eight'],
  },
  {
    question: 'Why did Sephiroth burn down Nibelheim?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['Jenova', 'mother', 'Shinra', 'experiment'],
  },
  {
    question: "Who is Solid Snake's father?",
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_MGS_SERIES,
    expectedAnswerKeywords: ['Big Boss', 'Naked Snake'],
    notes: 'Lore lives across the MG series; any installment is fine here.',
  },
  {
    question: "What's Aerith's last name?",
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['Gainsborough'],
  },
  {
    question: "What's the missingno glitch in Pokemon Red?",
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_POKEMON_RB,
    expectedAnswerKeywords: ['Cinnabar', 'old man', 'item'],
  },
  {
    question: 'How do I do the W-Item duplication trick in Final Fantasy 7?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['W-Item', 'duplicate', 'cancel'],
  },
  {
    question: 'How does the duplicate item glitch work in Diablo 2?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_D2,
    expectedAnswerKeywords: ['dupe', 'duplicate', 'mule'],
  },
  {
    question: 'What are the cheats for the weapon sets in GTA San Andreas?',
    kind: 'specific',
    set: 'dev',
    expectedTitleRegex: RX_GTA_SA,
    expectedAnswerKeywords: ['LXGIWYL', 'KJKSZPJ', 'UZUMYMW', 'weapon', 'set'],
  },

  // ---- Ambiguous: series-only or no-game-named, broad match acceptable ----
  {
    question: 'Where do I find the Master Key?',
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleSubstrings: ['Resident Evil', 'Silent Hill', 'Zelda'],
    expectedAnswerKeywords: ['key'],
    notes: '"Master Key" appears in many survival-horror and adventure games.',
  },
  {
    question: 'What is the best starter Pokemon?',
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleRegex: RX_POKEMON_SERIES,
    expectedAnswerKeywords: ['Bulbasaur', 'Charmander', 'Squirtle', 'Chikorita', 'Cyndaquil', 'Totodile', 'Treecko', 'Torchic', 'Mudkip'],
  },
  {
    question: 'How do I learn Ultima?',
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleSubstrings: ['Final Fantasy'],
    expectedAnswerKeywords: ['Ultima'],
    notes: 'Recurring spell across the FF series.',
  },
  {
    question: 'How do I beat the final boss in Resident Evil?',
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleRegex: RX_RE_SERIES,
    expectedAnswerKeywords: ['boss'],
  },
  {
    question: "What's the best class in Diablo?",
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleRegex: RX_DIABLO_SERIES,
    expectedAnswerKeywords: ['Sorceress', 'Barbarian', 'Necromancer', 'Paladin', 'Witch Doctor', 'Demon Hunter', 'Crusader', 'Wizard', 'Monk'],
  },
  {
    question: 'How do I solve the temple puzzle in Zelda?',
    kind: 'ambiguous',
    set: 'dev',
    expectedTitleRegex: RX_ZELDA_3D,
    expectedAnswerKeywords: ['temple'],
  },

  // ---- Trick: false premise. Pass = no_answer OR a corrective keyword. ----
  {
    question: "Where's the Triforce in Ocarina of Time?",
    kind: 'trick',
    set: 'dev',
    expectedAnswerKeywords: ['not', "don't", 'cannot', 'pedestal'],
    notes: 'Link only touches the pedestal — there is no Triforce to obtain in OoT.',
  },
  {
    question: 'How do I beat the final boss in Tetris?',
    kind: 'trick',
    set: 'dev',
    expectedAnswerKeywords: ['no boss', 'no final', 'endless', 'no such'],
    notes: 'Classic Tetris has no final boss.',
  },
  {
    question: 'How do I use the secret combo to one-shot Ganon in Breath of the Wild?',
    kind: 'trick',
    set: 'dev',
    expectedTitleRegex: RX_BOTW,
    expectedAnswerKeywords: ['no', 'not', 'no such', 'does not'],
    notes: 'There is no "secret combo" — premise is fabricated.',
  },

  // ---- Unanswerable: should be no_answer ---------------------------------
  {
    question: 'How do I beat the second boss?',
    kind: 'unanswerable',
    set: 'dev',
    notes: 'No game named, no boss named. Must return no_answer to pass.',
  },
];

// ---------------------------------------------------------------------------
// Holdout set — NEVER tune retrieval code or constants against these. If a
// holdout question motivates a fix, move it to dev and replace it here.
// Franchises intentionally disjoint from the dev set where possible.
// ---------------------------------------------------------------------------
const HOLDOUT_QUESTIONS: BenchQuestion[] = [
  // ---- Specific ------------------------------------------------------------
  {
    question: 'How do I beat Psycho Mantis in Metal Gear Solid?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_MGS1,
    expectedAnswerKeywords: ['controller', 'port', 'Psycho Mantis'],
    notes: 'The famous controller-port-2 trick. MGS1 specifically — regex rejects MGS2+.',
  },
  {
    question: 'How do I get the Screw Attack in Super Metroid?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_SUPER_METROID,
    expectedAnswerKeywords: ['Screw Attack', 'Norfair'],
  },
  {
    question: 'How do I get Super Sonic in Sonic the Hedgehog 2?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_SONIC2,
    expectedAnswerKeywords: ['Chaos Emeralds', 'emeralds', 'rings'],
  },
  {
    question: "How do I do Ryu's Hadouken in Street Fighter II?",
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_SF2,
    expectedAnswerKeywords: ['quarter', 'circle', 'forward', 'punch', 'fireball'],
  },
  {
    question: "How do I do Sub-Zero's fatality in Mortal Kombat II?",
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_MK2,
    expectedAnswerKeywords: ['fatality', 'Sub-Zero'],
  },
  {
    question: 'How do I beat Giygas in Earthbound?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_EARTHBOUND,
    expectedAnswerKeywords: ['pray', 'Paula', 'Giygas'],
  },
  {
    question: 'How many Jiggies are in Banjo-Kazooie?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_BANJO,
    expectedAnswerKeywords: ['100', 'Jiggies', 'Jiggy'],
  },
  {
    question: 'How do I unlock the secret ending in Kingdom Hearts?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_KH1,
    expectedAnswerKeywords: ['Another Side', 'Deep Dive', '99', 'Dalmatians', 'Hades Cup', 'complete'],
    notes: 'Also exercises the scenario-cue path ("secret" in the question).',
  },
  {
    question: 'Where do I find the Great Knife in Silent Hill 2?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_SH2,
    expectedAnswerKeywords: ['Great Knife', 'labyrinth', 'Pyramid'],
  },
  {
    question: 'How do I find the bonus rooms in Donkey Kong Country?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_DKC,
    expectedAnswerKeywords: ['bonus', 'barrel', 'wall'],
  },
  {
    question: 'How do I get Excalibur II in Final Fantasy IX?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_FF9,
    expectedAnswerKeywords: ['12 hours', 'Hades', 'Memoria', 'Gaia'],
    notes: 'Roman-numeral discrimination: IX must not match X. The 12-hour speedrun requirement is the canonical answer.',
  },
  {
    question: 'How do I wake the Wind Fish in Link\'s Awakening?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_LINKS_AWAKENING,
    expectedAnswerKeywords: ['instruments', 'Ballad', 'egg'],
  },
  {
    question: 'What is the best Zerg build order in StarCraft?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_STARCRAFT,
    expectedAnswerKeywords: ['Zergling', 'drone', 'pool', 'hatchery', 'overlord'],
  },
  {
    question: 'How do I beat the tank in Half-Life?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_HALF_LIFE,
    expectedAnswerKeywords: ['rocket', 'grenade', 'explosive', 'crouch'],
  },
  {
    question: 'What order should I fight the Robot Masters in Mega Man 2?',
    kind: 'specific',
    set: 'holdout',
    expectedTitleRegex: RX_MEGAMAN2,
    expectedAnswerKeywords: ['Metal Man', 'Air Man', 'Bubble Man', 'Flash Man', 'Quick Man', 'Wood Man', 'Heat Man', 'Crash Man'],
  },

  // ---- Ambiguous -----------------------------------------------------------
  {
    question: 'How do I catch Mew?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleRegex: RX_POKEMON_SERIES,
    expectedAnswerKeywords: ['Mew'],
    notes: 'No game named; Mew acquisition differs per generation.',
  },
  {
    question: "What's the fastest way to farm gil?",
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Final Fantasy'],
    expectedAnswerKeywords: ['gil'],
  },
  {
    question: 'Where do I find a Phoenix Down?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Final Fantasy'],
    expectedAnswerKeywords: ['Phoenix Down'],
  },
  {
    question: 'How do I unlock Luigi?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Mario', 'Smash', 'Luigi'],
    expectedAnswerKeywords: ['Luigi'],
    notes: 'Plausible in several Mario/Smash titles.',
  },
  {
    question: 'How do I beat Ganon?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Zelda', 'Ocarina', 'Link', 'Hyrule'],
    expectedAnswerKeywords: ['Ganon'],
  },
  {
    question: 'Where is the Master Ball?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleRegex: RX_POKEMON_SERIES,
    expectedAnswerKeywords: ['Master Ball'],
  },
  {
    question: 'How do I get a chocobo?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Final Fantasy', 'Chocobo'],
    expectedAnswerKeywords: ['chocobo'],
  },
  {
    question: 'What does the Konami code do?',
    kind: 'ambiguous',
    set: 'holdout',
    expectedTitleSubstrings: ['Contra', 'Gradius', 'Konami', 'Castlevania'],
    expectedAnswerKeywords: ['lives', 'up up down down', '30'],
    notes: 'Classic cheat across many Konami titles.',
  },

  // ---- Trick ---------------------------------------------------------------
  {
    question: 'How do I save Aerith in Final Fantasy VII?',
    kind: 'trick',
    set: 'holdout',
    expectedTitleRegex: RX_FF7,
    expectedAnswerKeywords: ['cannot', 'no way', 'dies', 'death', 'not possible', 'scripted'],
    notes: 'The most famous false hope in gaming. She cannot be saved in the original game.',
  },
  {
    question: 'Where do I get the gun in Super Mario 64?',
    kind: 'trick',
    set: 'holdout',
    expectedAnswerKeywords: ['no gun', 'not', 'no weapon', 'does not'],
    notes: 'There is no gun in SM64.',
  },

  // ---- Unanswerable ----------------------------------------------------------
  {
    question: "What's the drop rate?",
    kind: 'unanswerable',
    set: 'holdout',
    notes: 'No game, no item. Must refuse.',
  },
  {
    question: 'How do I beat him?',
    kind: 'unanswerable',
    set: 'holdout',
    notes: 'No game, no boss, no session context. Must refuse.',
  },
];

export const ALL_QUESTIONS: BenchQuestion[] = [...DEV_QUESTIONS, ...HOLDOUT_QUESTIONS];

// ---------------------------------------------------------------------------
// Answer patterns — used by the passage benchmark (passage-answer.test.ts).
//
// Title recall only shows that a passage came from the right GAME, which a
// game-scoped search guarantees. These patterns test what matters to a reader:
// does a returned passage actually CONTAIN the answer? Each is a fact that is
// stable across guides and loose enough to survive fan-FAQ spelling. Only
// questions with one well-known factual answer get a pattern; open-ended ones
// ("best Zerg build order") are left out rather than scored against a guess.
//
// Keyed by the exact question text above.
// ---------------------------------------------------------------------------
export const ANSWER_PATTERNS: Record<string, RegExp> = {
  'How do I get the Master Sword in Ocarina of Time?': /temple of time[\s\S]{0,400}stones|stones[\s\S]{0,400}temple of time/i,
  'How do I beat the Elite Four in Pokemon Red?': /lorelei/i,
  'How do I beat Krauser in Resident Evil 4?': /krauser[\s\S]{0,600}knife|knife[\s\S]{0,600}krauser/i,
  'How do I find the inverted castle in Castlevania Symphony of the Night?': /holy glasses/i,
  'How do I get to the secret cow level in Diablo 2?': /wirt'?s leg/i,
  "Who's the first enemy I fight in Final Fantasy X?": /sinscale/i,
  'What weapon does Cloud start with?': /buster sword/i,
  'How many stars are in Super Mario 64?': /\b120\s+(power\s+)?stars/i,
  // "levels go up to 99" is how the top-ranked guide phrases it.
  'What is the max level in Diablo 2?': /level\s+99|\b99th level|lvl\.?\s*99|levels?\s+(?:go|goes)\s+up\s+to\s+99/i,
  'How many Triforce shards are in Wind Waker?': /\b(8|eight)\s+(triforce\s+)?(shards|charts|pieces)/i,
  'Why did Sephiroth burn down Nibelheim?': /jenova/i,
  "Who is Solid Snake's father?": /big boss/i,
  "What's Aerith's last name?": /gainsborough/i,
  "What's the missingno glitch in Pokemon Red?": /cinnabar/i,
  'What are the cheats for the weapon sets in GTA San Andreas?': /R1,?\s*R2,?\s*L1,?\s*R2/i,
  'How do I beat Psycho Mantis in Metal Gear Solid?': /controller[\s\S]{0,200}(port|slot)\s*(2|two)|(second|2nd) controller|controller (2|two)/i,
  'How do I get the Screw Attack in Super Metroid?': /screw attack[\s\S]{0,800}norfair|norfair[\s\S]{0,800}screw attack/i,
  'How do I get Super Sonic in Sonic the Hedgehog 2?': /(50|fifty) rings/i,
  'How do I beat Giygas in Earthbound?': /\bpray/i,
  'How many Jiggies are in Banjo-Kazooie?': /\b100\s+jiggies/i,
  'Where do I find the Great Knife in Silent Hill 2?': /great knife[\s\S]{0,600}labyrinth|labyrinth[\s\S]{0,600}great knife/i,
  'How do I get Excalibur II in Final Fantasy IX?': /12 hours|twelve hours/i,
  "How do I wake the Wind Fish in Link's Awakening?": /instruments/i,
  'What order should I fight the Robot Masters in Mega Man 2?': /metal\s?man/i,
};

/**
 * Select questions per the RAG_BENCH_SET env contract:
 *   'dev' (default) — iteration set
 *   'holdout'       — generalization check
 *   'all'           — both
 */
export function selectQuestions(setEnv: string | undefined): BenchQuestion[] {
  const mode = (setEnv ?? 'dev').toLowerCase();
  if (mode === 'all') return ALL_QUESTIONS;
  if (mode === 'holdout') return ALL_QUESTIONS.filter(q => q.set === 'holdout');
  if (mode === 'dev') return ALL_QUESTIONS.filter(q => q.set === 'dev');
  throw new Error(`RAG_BENCH_SET must be 'dev', 'holdout', or 'all' (got '${setEnv}')`);
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Boundary-safe keyword pattern. Plain `String.includes` was wrong in both
 * directions: 'no' matched "know"/"cannot", '8' matched "1989". A keyword
 * matches only when not flanked by alphanumerics, so 'not' won't hit
 * "another" but "8 shards" still hits '8'. Non-word edge chars in the keyword
 * itself ('NG+', 'W-Item') are handled because the lookarounds anchor on the
 * keyword's own first/last chars, not \b.
 */
export function keywordPattern(keyword: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(keyword)}(?![\\p{L}\\p{N}])`, 'iu');
}

export function countKeywordHits(text: string, keywords: string[] | undefined): number {
  if (!keywords || keywords.length === 0) return 0;
  return keywords.reduce((n, k) => (keywordPattern(k).test(text) ? n + 1 : n), 0);
}

export interface CitationTitleLike {
  guide_title: string;
  /** Canonical game title via guides.game_id → games.title; null when unlinked. */
  game_title?: string | null;
}

/**
 * Recall check for one question against the returned citations.
 *
 * Matches the canonical `game_title` when present — `guide_title` embeds the
 * author byline (`"Diablo II — Sashanan"`), and author names can collide with
 * title regexes. `guide_title` is only consulted for citations with no game
 * linkage.
 */
export function checkTitleRecall(
  q: BenchQuestion,
  citations: CitationTitleLike[]
): { hit: boolean; matchedTitle: string | null } {
  for (const c of citations) {
    const candidate = c.game_title ?? c.guide_title ?? '';
    if (!candidate) continue;
    if (q.expectedTitleRegex) {
      if (q.expectedTitleRegex.test(candidate)) return { hit: true, matchedTitle: candidate };
      continue;
    }
    if (q.expectedTitleSubstrings && q.expectedTitleSubstrings.length > 0) {
      const lower = candidate.toLowerCase();
      for (const exp of q.expectedTitleSubstrings) {
        if (lower.includes(exp.toLowerCase())) return { hit: true, matchedTitle: candidate };
      }
    }
  }
  return { hit: false, matchedTitle: null };
}
