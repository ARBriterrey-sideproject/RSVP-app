import { describe, expect, it } from "vitest";
import { EVENTS, isTier, tierCode } from "@/content/wedding";
import { MAX_QUESTION_CHARS, pollResultsText, truncateText } from "../../functions/src/pushCatalogue";
import { EVENT_TIERS, TIERS, tierHref, tierIncludes } from "../../functions/src/tiers";

/**
 * The pure server halves of a push: cutting a long poll question
 * (functions/src/pushCatalogue.ts) and the invite tiers the functions keep a
 * copy of (functions/src/tiers.ts).
 */

/** No half of a surrogate pair anywhere: FCM refuses a message that has one. */
const wellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

describe("truncating a poll question", () => {
  it("leaves a question that fits alone, and marks one that doesn't", () => {
    expect(truncateText("Best toast?", 120)).toBe("Best toast?");
    const exact = "a".repeat(120);
    expect(truncateText(exact, 120)).toBe(exact);
    expect(truncateText("a".repeat(121), 120)).toBe(`${"a".repeat(119)}…`);
    expect(truncateText("one two three", 9)).toBe("one two…");
  });

  it("never cuts an emoji in half, wherever the cut lands", () => {
    // The case from the review: a surrogate pair straddling the 119th unit.
    const question = `${"a".repeat(118)}🎉 and then some more words`;
    expect(question.slice(0, 119)).toMatch(/\uD83C$/);
    expect(truncateText(question, 120)).toBe(`${"a".repeat(118)}…`);

    // Skin tones, a joined family and a flag are one emoji each.
    for (const emoji of ["👍🏽", "👩‍👩‍👧‍👦", "🇮🇳"]) {
      for (let max = 4; max <= 5 + emoji.length; max += 1) {
        const cut = truncateText(`abc${emoji}${"z".repeat(40)}`, max);
        expect(wellFormed(cut)).toBe(true);
        expect(cut.length).toBeLessThanOrEqual(max);
        const body = cut.slice(0, -1);
        expect(body === "abc".slice(0, body.length) || body.startsWith(`abc${emoji}`), `${emoji} at ${max}`).toBe(true);
      }
    }
  });

  it("never cuts a Devanagari, Kannada or Odia letter group", () => {
    // Each word split into the groups a reader sees as one letter.
    const words = {
      hi: ["क्ष", "त्रि", "य"],
      kn: ["ಕ್ಷೇ", "ತ್ರ"],
      or: ["ଅ", "ଭ୍ୟ", "ର୍ଥ", "ନା"],
    };
    for (const [locale, groups] of Object.entries(words)) {
      const word = groups.join("");
      const whole = groups.map((_, i) => groups.slice(0, i).join(""));
      for (let max = 1; max <= word.length; max += 1) {
        const cut = truncateText(`${word}${" x".repeat(30)}`, max);
        expect([...whole, word], `${locale} at ${max}`).toContain(cut.slice(0, -1));
      }
    }
  });

  it("keeps the notification body within its cap in every language", () => {
    const question = "ಯಾವ ನೃತ್ಯ ಕ್ಷೇತ್ರದಲ್ಲಿ ಅತ್ಯುತ್ತಮ 🎉 ".repeat(12);
    const { body } = pollResultsText("kn", question);
    expect(body.length).toBeLessThanOrEqual(MAX_QUESTION_CHARS);
    expect(body.length).toBeGreaterThan(MAX_QUESTION_CHARS - 12);
    expect(body.endsWith("…")).toBe(true);
    expect(wellFormed(body)).toBe(true);
    expect(body).not.toMatch(/\u0CCD…$/);
  });
});

describe("invite tiers in the functions", () => {
  it("match the app's config: same tiers, same events, same link codes", () => {
    expect(TIERS.every(isTier)).toBe(true);
    expect(new Set(EVENTS.flatMap((event) => event.tiers))).toEqual(new Set(TIERS));
    expect(EVENT_TIERS).toEqual(Object.fromEntries(EVENTS.map((event) => [event.id, event.tiers])));
    for (const tier of TIERS) expect(tierHref("/polls", tier)).toBe(`/polls?tier=${tierCode(tier)}`);
  });

  it("treat no reply as the whole invite, and an unknown event as nobody's", () => {
    expect(tierHref("/polls", null)).toBe("/polls");
    expect(tierIncludes(null, "sangeet")).toBe(true);
    expect(tierIncludes("reception_only", "sangeet")).toBe(false);
    expect(tierIncludes("full", "after-party")).toBe(false);
    expect(tierIncludes("full", "constructor")).toBe(false);
  });
});
