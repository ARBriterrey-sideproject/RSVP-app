/**
 * The group-chat profanity filter — `sendChatMessage`'s only dependency here.
 *
 * REVIEW BEFORE THE WEDDING: these lists are a seed, not a finished product.
 * They were drafted without a native speaker. The romanised and native-script
 * Hindi, Odia and Kannada entries in particular need checking by someone who
 * speaks each language — for terms that are missing, for spellings people
 * actually type, and above all for entries that collide with an innocent word
 * (a false positive tells a guest their blessing is obscene). The couple or the
 * chat moderator should own this list; edit it here and rebuild functions.
 *
 * What it is for: keeping casual abuse out of a room the couple's grandparents
 * read. It is not a security boundary — a determined guest will get past any
 * word list, which is why staff can also hide a message after the fact.
 *
 * How it matches, and why:
 *  - Whole tokens only, never substrings, so "class", "assassin" and
 *    "Scunthorpe" pass. The one exception is a run of single letters
 *    ("f u c k", "f.u.c.k"), which is collapsed and then searched for any
 *    listed word of four or more letters — that is the spacing trick, and a
 *    run of lone letters is not something innocent text produces at length.
 *  - Latin text is lowercased and common leetspeak is undone first
 *    (0→o 1→i 3→e 4→a 5→s 7→t @→a $→s), and a token also matches with
 *    repeated letters squeezed ("fuuuck") — the guest's token only, compared
 *    against the list as written, so a listed double letter ("tunne") never
 *    collapses onto an innocent word ("tune").
 *  - English entries are stems that also match with a common suffix
 *    ("fucking", "shitty", "bitches"); romanised Indic entries match exactly,
 *    since their spellings vary too much for a suffix rule to help.
 *  - Native-script entries are compared after NFC normalisation, with
 *    zero-width joiners stripped, so the same word typed on two keyboards
 *    compares equal (e.g. a precomposed vs combining nukta).
 */

/** English stems. Each also matches with one suffix from ENGLISH_SUFFIXES. */
const ENGLISH_STEMS = [
  "fuck", "fuk", "fck", "motherfuck", "motherfucker",
  "shit", "bullshit", "horseshit",
  "bitch", "bastard", "cunt", "twat", "wank", "wanker",
  "asshole", "arsehole", "dumbass", "jackass", "dickhead",
  "cocksucker", "slut", "whore",
  "nigger", "nigga", "faggot", "fag", "retard",
];

const ENGLISH_SUFFIXES = [
  "", "s", "es", "ed", "er", "ers", "ing", "in", "y", "ty", "ting", "head",
  "heads", "face", "hole", "holes",
];

/**
 * Romanised Hindi, Odia and Kannada, matched as exact tokens. Deliberately
 * leaves out words with a common innocent meaning ("kutta" is a dog, "saala"
 * a brother-in-law, "gandi" is "dirty", "chod" is "leave", "boli" is "said",
 * Odia "loda" is "needed" and "thika" is "right", Kannada "tatte" is a plate,
 * "mc"/"bc" are a master of ceremonies and a year) — the cost of a false positive in a wedding chat is higher than
 * the cost of a missed mild insult.
 */
const ROMANISED_INDIC = [
  // Hindi
  "chutiya", "chutiye", "chootiya", "chutia", "madarchod", "maderchod",
  "madarchot", "behenchod", "bhenchod", "behnchod", "bhenchot", "bhosdike",
  "bhosdi", "bhosda", "bhosadi", "lund", "lauda", "lavda", "lowda",
  "gaand", "gandu", "gaandu", "randi", "harami", "haramkhor",
  "chodu", "chudai", "jhant", "jhaant", "kamine",
  // Odia
  "magiha", "maghia", "biaa", "gihana", "gihha",
  // Kannada
  "sule", "soole", "sulemaga", "soolemaga", "bolimaga", "bolimagane",
  "tullu", "tunne", "ninamman", "ninnamman", "keytha",
];

/** Native-script Hindi (Devanagari), Odia and Kannada, matched as exact tokens. */
const NATIVE_INDIC = [
  // Devanagari
  "चूतिया", "चुतिया", "चूतिये", "चुतिये", "मादरचोद", "बहनचोद", "बहेनचोद",
  "भेनचोद", "भोसडीके", "भोसड़ीके", "भोसड़ा", "भोसडा", "लंड", "लौड़ा", "लौडा",
  "लवड़ा", "गांड", "गाँड", "गांडू", "गाँडू", "रंडी", "हरामी", "हरामखोर",
  "चुदाई", "झांट", "झाँट",
  // Odia
  "ମାଗିହା", "ମଘିଆ", "ବିଆ", "ବାଣ୍ଡ", "ବାଣ୍ଡିଆ", "ଗିହା",
  // Kannada
  "ಸೂಳೆ", "ಸೂಳೆಮಗ", "ಸೂಳೆಮಗನೆ", "ಬೋಳಿಮಗ", "ಬೋಳಿಮಗನೆ", "ತುಲ್ಲು", "ತುಣ್ಣೆ",
  "ಕೇಯ್ತ",
];

const LEET: Record<string, string> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s",
};

const ZERO_WIDTH = /[​-‍﻿]/g;
const TOKEN_SPLIT = /[^\p{L}\p{M}]+/u;
const LATIN_LETTER = /^[a-z]$/;

function squeeze(word: string): string {
  return word.replace(/(.)\1+/gu, "$1");
}

function normalise(text: string): string {
  return text.normalize("NFC").replace(ZERO_WIDTH, "");
}

const englishPattern = new RegExp(
  `^(?:${ENGLISH_STEMS.join("|")})(?:${ENGLISH_SUFFIXES.filter(Boolean).join("|")})?$`
);
const exactWords = new Set(
  [...ROMANISED_INDIC, ...NATIVE_INDIC].map((word) => normalise(word).toLowerCase())
);
/** What the collapsed single-letter run is searched for: long enough not to occur by accident. */
const spacedTargets = [...ENGLISH_STEMS, ...ROMANISED_INDIC].filter(
  (word) => word.length >= 4
);

function tokenIsProfane(token: string): boolean {
  if (!token) return false;
  if (exactWords.has(token) || englishPattern.test(token)) return true;
  // Squeeze only the guest's token, never the list: squeezing "tunne" or
  // "nigger" would collapse them onto "tune" and "niger".
  const squeezed = squeeze(token);
  return exactWords.has(squeezed) || englishPattern.test(squeezed);
}

export function isProfane(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;

  const cleaned = normalise(text)
    .toLowerCase()
    .replace(/[013457@$]/g, (ch) => LEET[ch] ?? ch);

  const tokens = cleaned.split(TOKEN_SPLIT).filter(Boolean);

  let run = "";
  const flushRun = (): boolean => {
    const collapsed = run;
    run = "";
    if (collapsed.length < 2) return false;
    return (
      tokenIsProfane(collapsed) ||
      spacedTargets.some((word) => collapsed.includes(word))
    );
  };

  for (const token of tokens) {
    if (LATIN_LETTER.test(token)) {
      run += token;
      continue;
    }
    if (flushRun()) return true;
    if (tokenIsProfane(token)) return true;
  }
  return flushRun();
}
