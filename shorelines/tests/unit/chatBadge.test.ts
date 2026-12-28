import { expect, it } from "vitest";
import en from "../../messages/en.json";
import hi from "../../messages/hi.json";
import kn from "../../messages/kn.json";
import or from "../../messages/or.json";

it("labels staff as the wedding team across roles and languages", () => {
  expect([en, hi, kn, or].map((messages) => messages.chat.staffBadge)).toEqual([
    "Wedding team", "शादी की टीम", "ಮದುವೆಯ ತಂಡ", "ବିବାହ ଟିମ୍",
  ]);
});
