import { test, expect } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

/**
 * `/live` — the ceremony stream for guests who aren't there.
 *
 * The stream id is seeded straight into `config/live` through the Admin SDK
 * (the rules deny every client write to it, so this is the only way a test can
 * set it without driving the dashboard). The page reads that document through
 * a one-minute fetch cache, so each state is reached with a distinct `asOf`
 * and the seed is applied before the first request of the file.
 */

const VIDEO_ID = "dQw4w9WgXcQ";
const FIRESTORE_HOST = `127.0.0.1:${process.env.FIRESTORE_EMULATOR_PORT ?? 8080}`;

function db() {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app =
    getApps()[0] ?? initializeApp({ projectId: "demo-shorelines" });
  return getFirestore(app);
}

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.describe("/live", () => {
  test.afterAll(async () => {
    await db().doc("config/live").set({ stream: FieldValue.delete() }, { merge: true });
  });

  test("with no stream set, says so and renders no iframe", async ({ page }) => {
    await db().doc("config/live").set({ stream: FieldValue.delete() }, { merge: true });
    // Past the wedding start so only the missing id can explain the state.
    // The overlay read is cached for a minute, so a previous run's stream can
    // outlive the delete above: reload until the page catches up.
    await expect
      .poll(
        async () => {
          await page.goto("/live?asOf=2026-12-30T11:00:00%2B05:30");
          return page.getByText("The live stream starts soon").count();
        },
        { timeout: 90_000, intervals: [2_000, 5_000] }
      )
      .toBe(1);
    await expect(page.locator("iframe")).toHaveCount(0);
  });

  test("with a stream set and the ceremony underway, embeds it", async ({
    page,
  }) => {
    await db().doc("config/live").set({ stream: { videoId: VIDEO_ID, event: "wedding" } }, { merge: true });
    await expect
      .poll(
        async () => {
          await page.goto("/live?asOf=2026-12-30T11:00:00%2B05:30");
          return page
            .locator(`iframe[src*="youtube-nocookie.com/embed/${VIDEO_ID}"]`)
            .count();
        },
        { timeout: 90_000, intervals: [2_000, 5_000] }
      )
      .toBe(1);
    // During the ceremony the tab bar carries Chat, so a remote guest can
    // watch and chat without going back to Today.
    await expect(page.locator('a[href^="/chat"]').first()).toBeAttached();
  });

  test("with a Facebook live set, plays it and links to it", async ({ page }) => {
    const url = "https://www.facebook.com/facebook/videos/10153231379946729/";
    await db()
      .doc("config/live")
      .set({ stream: { facebookUrl: url, event: "wedding", videoId: FieldValue.delete() } }, { merge: true });
    // Loaded once and left alone: a guest who is already waiting on the page
    // has to get the new video without reloading it.
    await page.goto("/live?asOf=2026-12-30T11:00:00%2B05:30");
    await expect(
      page.locator(`iframe[src*="facebook.com/plugins/video.php"][src*="${encodeURIComponent(url)}"]`)
    ).toHaveCount(1, { timeout: 110_000 });
    const link = page.getByRole("link", { name: /Watch it on Facebook/ });
    await expect(link).toHaveAttribute("href", url);
    await expect(page.locator('iframe[src*="youtube"]')).toHaveCount(0);
  });

  test("Today links to it", async ({ page }) => {
    await page.goto("/today?asOf=2026-12-30T11:00:00%2B05:30");
    await expect(page.locator('a[href^="/live"]').first()).toBeAttached();
  });

  test("before the ceremony, shows a countdown and no iframe", async ({
    page,
  }) => {
    await db()
      .doc("config/live")
      .set({ stream: { videoId: VIDEO_ID, event: "wedding", facebookUrl: FieldValue.delete() } }, { merge: true });
    await page.goto("/live?asOf=2026-12-01T09:00:00%2B05:30");
    await expect(page.getByTestId("live-countdown")).toBeVisible({ timeout: 110_000 });
    await expect(page.locator("iframe")).toHaveCount(0);
  });
});
