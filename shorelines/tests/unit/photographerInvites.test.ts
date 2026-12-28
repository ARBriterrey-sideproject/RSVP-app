import { expect, it } from "vitest";
import { inviteFromFragment, cameraSlug } from "../../src/lib/photographerInvites";

it("reads only a complete invite from the fragment", () => {
  const token = "Ab1".repeat(6) + "yz_" + "af".repeat(32);
  expect(inviteFromFragment("#invite=" + token)).toBe(token);
  for (const bad of [
    "",
    "?invite=" + token,
    "#invite=x",
    "#invite=" + token + "a",
    "#invite=" + token.slice(1),
  ]) {
    expect(inviteFromFragment(bad)).toBeNull();
  }
});

it("turns names into bounded slugs while allowing the next word", () => {
  expect(cameraSlug("  Alex / CAMERA 2")).toBe("alex-camera-2");
  expect(cameraSlug("Alex ")).toBe("alex-");
  expect(cameraSlug("!!")).toBe("");
  expect(cameraSlug("A".repeat(40))).toBe("a".repeat(32));
});
