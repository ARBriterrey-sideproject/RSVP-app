/**
 * Animated keywords in chat: a few celebratory words light up in a message,
 * and a burst of emoji floats up when one arrives or is tapped. Pure text
 * matching, no network — the list is short on purpose so the room doesn't
 * turn into fireworks on every line.
 *
 * Matching is whole-word and case-insensitive, across the app's four scripts.
 * `\b` only knows ASCII, so the boundaries are Unicode lookarounds instead:
 * "love" lights up, "glove" doesn't, and neither does "प्यारा".
 */

export type KeywordEffect = "confetti" | "hearts" | "cheers" | "dance";

const EFFECTS: { effect: KeywordEffect; words: string[]; particles: string[] }[] = [
  {
    effect: "confetti",
    words: [
      "congratulations",
      "congratulation",
      "congrats",
      "congo",
      "badhai",
      "badhaai",
      "badhaiyan",
      "mubarak",
      "mubarakan",
      "बधाई",
      "बधाइयाँ",
      "ಅಭಿನಂದನೆ",
      "ಅಭಿನಂದನೆಗಳು",
      "ଅଭିନନ୍ଦନ",
      "🎉",
      "🥳",
    ],
    particles: ["🎉", "🎊", "✨", "🥳"],
  },
  {
    effect: "hearts",
    words: ["love", "loved", "lovely", "pyaar", "प्यार", "ಪ್ರೀತಿ", "ପ୍ରେମ", "❤️", "❤", "💕", "😍"],
    particles: ["❤️", "💕", "💖", "💗"],
  },
  {
    effect: "cheers",
    words: ["cheers", "toast", "🥂", "🍾"],
    particles: ["🥂", "🍾", "✨"],
  },
  {
    effect: "dance",
    words: ["dance", "dancing", "nacho", "naacho", "naach", "नाचो", "💃", "🕺"],
    particles: ["💃", "🕺", "🎶", "✨"],
  },
];

const EFFECT_OF = new Map<string, KeywordEffect>();
for (const { effect, words } of EFFECTS) {
  for (const word of words) EFFECT_OF.set(word.toLocaleLowerCase(), effect);
}

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Longest first, so "congratulations" wins over "congrats" and "❤️" (heart +
// variation selector) over a bare "❤".
const ALTERNATION = [...EFFECT_OF.keys()]
  .sort((a, b) => b.length - a.length)
  .map(escape)
  .join("|");

function keywordPattern(): RegExp {
  // A fresh RegExp per call: a shared global regex carries `lastIndex` between
  // calls and silently skips matches.
  return new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}])(${ALTERNATION})(?![\\p{L}\\p{M}\\p{N}])`,
    "giu"
  );
}

export interface TextSegment {
  text: string;
  effect?: KeywordEffect;
}

/** Splits a message into plain runs and keyword runs, in order. */
export function segmentMessage(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(keywordPattern())) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ text: text.slice(last, start) });
    segments.push({
      text: match[0],
      effect: EFFECT_OF.get(match[0].toLocaleLowerCase()),
    });
    last = start + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments;
}

/** The first keyword effect in a message, or null if it has none. */
export function firstEffect(text: string): KeywordEffect | null {
  const match = keywordPattern().exec(text);
  return match ? (EFFECT_OF.get(match[0].toLocaleLowerCase()) ?? null) : null;
}

export function particlesFor(effect: KeywordEffect): string[] {
  return EFFECTS.find((e) => e.effect === effect)?.particles ?? ["✨"];
}
