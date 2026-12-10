import { describe, expect, it } from "vitest";
import { parseYouTubeId } from "@/lib/wedding/youtube";

describe("parseYouTubeId", () => {
  it.each([
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?t=30",
    "https://www.youtube.com/live/dQw4w9WgXcQ",
    "https://youtube.com/embed/dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
  ])("extracts the id from %s", (input) => {
    expect(parseYouTubeId(input)).toBe("dQw4w9WgXcQ");
  });

  it.each([
    "",
    "hello",
    "https://example.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/playlist?list=PLabcdefghijk",
  ])("rejects %j", (input) => {
    expect(parseYouTubeId(input)).toBeNull();
  });
});
