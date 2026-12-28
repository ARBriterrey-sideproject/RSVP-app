import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { adminAuth, adminDb } from "../functions/env";

test("admin invites a photographer who connects a camera in a fresh session", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const camera = "lens-" + randomUUID().slice(0, 8);
  const password = randomUUID();
  const admin = camera + "-admin@example.com";
  const photographer = camera + "@example.com";
  const db = adminDb();
  const users = await Promise.all(
    [admin, photographer].map((email) =>
      adminAuth().createUser({ email, password, emailVerified: true }),
    ),
  );
  const context = await browser.newContext();
  async function signIn(tab: Page, email: string) {
    await tab.getByLabel("Email", { exact: true }).fill(email);
    await tab.getByLabel("Password", { exact: true }).fill(password);
    await tab.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  try {
    await db
      .doc("staffAccess/email:" + admin)
      .set({ status: "approved", role: "admin", uid: users[0].uid });
    await page.goto("/dashboard");
    await signIn(page, admin);
    await page.getByRole("button", { name: /Invite a photographer/ }).click();
    await page.getByLabel("Camera name").fill(camera);
    await page.getByRole("button", { name: "Create invite" }).click();
    const link = await page
      .locator("code")
      .filter({ hasText: "/dashboard/camera#invite=" })
      .innerText();
    const laptop = await context.newPage();
    await laptop.goto(link);
    await expect(laptop).toHaveURL(/\/dashboard\/camera$/);
    await signIn(laptop, photographer);
    await expect(laptop.getByRole("heading", { name: "Connect your camera" })).toBeVisible({
      timeout: 20000,
    });
    await expect(laptop.getByText(camera, { exact: true }).first()).toBeVisible();
    await laptop.getByRole("button", { name: "Make my key" }).click();
    await expect(laptop.getByRole("button", { name: "Copy camera key" })).toBeVisible();
    await expect(
      laptop.locator("code").filter({ hasText: /^srk_[A-Za-z0-9]{20}_[a-f0-9]{64}$/ }),
    ).toHaveCount(1);
    await laptop.reload();
    await expect(laptop.getByRole("button", { name: "Make a new key" })).toBeVisible();
    await expect(laptop.getByRole("button", { name: "Copy camera key" })).toHaveCount(0);
  } finally {
    await context.close();
    const batch = db.batch();
    for (const user of users) batch.delete(db.doc("staffAccess/email:" + user.email));
    for (const [collection, field] of [
      ["photographerInvites", "camera"],
      ["relayKeys", "photographer"],
    ]) {
      const rows = await db.collection(collection).where(field, "==", camera).get();
      for (const row of rows.docs) batch.delete(row.ref);
    }
    await batch.commit();
    await Promise.all(users.map((user) => adminAuth().deleteUser(user.uid)));
  }
});
