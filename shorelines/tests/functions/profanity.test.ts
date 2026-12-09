import { describe, expect, it } from "vitest";
import { isProfane } from "../../functions/src/profanity";

/**
 * Pure unit coverage for the chat filter — no emulator needed, but it lives
 * beside the callable suite because sendChatMessage is its only caller.
 * The allow-list cases are the ones that matter most: a filter that blocks
 * "class" or the venue's own name is worse than no filter at all.
 */
describe("isProfane", () => {
  it.each([
    ["plain English", "what the fuck"],
    ["spaced letters", "f u c k"],
    ["leetspeak", "sh1t"],
    ["upper case", "FUCK"],
    ["stretched letters", "fuuuck"],
    ["stretched romanised Hindi", "chuuutiya"],
    ["punctuation around a word", "you're a bastard!"],
    ["romanised Hindi", "chutiya hai tu"],
    ["romanised Odia", "tu magiha"],
    ["romanised Kannada", "nin amman sule"],
    ["Devanagari", "तू चूतिया है"],
    ["Odia script", "ତୁ ବାଣ୍ଡ"],
    ["Kannada script", "ಸೂಳೆ ಮಗ"],
  ])("blocks %s", (_label, text) => {
    expect(isProfane(text)).toBe(true);
  });

  it.each([
    "class",
    "assassin",
    "Gopalpur",
    "Congratulations!",
    "shubh vivah",
    "See you at the Sangeet — so happy for you both!",
    "a b c",
    "Scunthorpe",
    "what a lovely tune",
    "my sole wish",
    "Tulu speakers",
    "flights via Niger",
    "",
  ])("allows %j", (text) => {
    expect(isProfane(text)).toBe(false);
  });
});
