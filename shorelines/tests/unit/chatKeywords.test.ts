import { describe, expect, it } from "vitest";
import { firstEffect, segmentMessage } from "../../src/lib/chat/keywords";

describe("chat keywords", () => {
  it("lights up whole words, case-insensitively", () => {
    expect(segmentMessage("Congratulations you two!! So much LOVE")).toEqual([
      { text: "Congratulations", effect: "confetti" },
      { text: " you two!! So much " },
      { text: "LOVE", effect: "hearts" },
    ]);
  });

  it("ignores a keyword inside a longer word", () => {
    expect(firstEffect("lost a glove")).toBeNull();
    expect(firstEffect("lovely")).toBe("hearts");
    expect(firstEffect("प्यारा")).toBeNull();
  });

  it("matches the Indic scripts and emoji", () => {
    expect(firstEffect("बधाई हो")).toBe("confetti");
    expect(firstEffect("ಅಭಿನಂದನೆಗಳು!")).toBe("confetti");
    expect(firstEffect("so happy ❤️")).toBe("hearts");
    expect(segmentMessage("🥂🍾")).toEqual([
      { text: "🥂", effect: "cheers" },
      { text: "🍾", effect: "cheers" },
    ]);
  });

  it("prefers the longest word and keeps the text intact", () => {
    const text = "congrats & congratulations, let's dance 💃";
    const segments = segmentMessage(text);
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(segments.filter((s) => s.effect).map((s) => s.text)).toEqual([
      "congrats",
      "congratulations",
      "dance",
      "💃",
    ]);
  });

  it("leaves plain messages alone", () => {
    expect(segmentMessage("see you at the reception")).toEqual([
      { text: "see you at the reception" },
    ]);
    expect(firstEffect("")).toBeNull();
  });
});
