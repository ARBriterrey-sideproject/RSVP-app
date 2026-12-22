import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { adminAuth, adminDb } from "../functions/env";

test("a photographer hides a guest photo and can do nothing else to it", async ({ page }, info) => {
  test.setTimeout(90_000);
  const id = "hide-" + randomUUID().slice(0, 8);
  const email = id + "@example.com";
  const password = randomUUID();
  const db = adminDb();
  const user = await adminAuth().createUser({ email, password, emailVerified: true });
  const access = db.doc("staffAccess/email:" + email);
  const photo = db.collection("galleryPhotos").doc(id);
  const thumb =
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" width="400" height="300"><rect width="400" height="300" fill="#2a7f86"/></svg>`,
    );
  try {
    await access.set({ status: "approved", role: "photographer", uid: user.uid });
    await photo.set({
      ownerUid: "guest-" + id,
      status: "ready",
      visible: true,
      uploadedAt: new Date(Date.now() + 60_000),
      thumbUrl: thumb,
    });
    await page.goto("/dashboard");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: /Hide gallery photos/ }).click();

    // Every run shares one gallery, so find this test's own photo rather than the first.
    // `last()`: the dashboard's menu row is a list item too, and it wraps every card.
    const card = page
      .getByRole("listitem")
      .filter({ has: page.locator(`img[src*="${id}"]`) })
      .last();
    const hide = card.getByRole("button", { name: /^Hide photo \d+$/ });
    await expect(hide).toBeVisible({ timeout: 20_000 });
    // Anchored: the "Photographer review" menu row mentions "Approve" in its description.
    for (const name of [/^approve/i, /delete/i, /download/i, /slideshow/i]) {
      await expect(page.getByRole("button", { name })).toHaveCount(0);
    }
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("hide-panel.png") });

    page.once("dialog", (dialog) => dialog.accept());
    await hide.click();
    await expect.poll(async () => (await photo.get()).get("visible"), { timeout: 20_000 }).toBe(false);
  } finally {
    await photo.delete();
    await access.delete();
    await adminAuth().deleteUser(user.uid);
  }
});
