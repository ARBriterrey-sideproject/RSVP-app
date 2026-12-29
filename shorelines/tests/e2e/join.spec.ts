import { expect, test } from "@playwright/test";

/**
 * The code printed at the venue is one fixed address, `/join`, so where it
 * leads has to come from the page and not from the link. Someone who scans it
 * with nothing in the URL lands on Photos while the galleries are open, and on
 * Today otherwise. Nobody signs in (29 Dec 2026): the page makes an anonymous
 * session if there is none and moves straight on.
 */
const DURING = "2026-12-29T19:00:00%2B05:30";
const BEFORE = "2026-12-20T12:00:00%2B05:30";

test.describe("the venue QR code", () => {
  test("leads to Photos during the wedding, with nothing to sign in to", async ({
    page,
  }) => {
    await page.goto(`/join?asOf=${DURING}`);
    await page.waitForURL("**/photos?src=qr", { timeout: 20_000 });

    // A second scan from the same phone goes straight through.
    await page.goto(`/join?asOf=${DURING}`);
    await page.waitForURL("**/photos?src=qr", { timeout: 20_000 });
  });

  test("leads to Today before the wedding", async ({ page }) => {
    await page.goto(`/join?asOf=${BEFORE}`);
    await page.waitForURL("**/today?tier=f", { timeout: 20_000 });
  });

  test("ignores a next address on another site", async ({ page }) => {
    await page.goto(`/join?asOf=${BEFORE}&next=//example.com`);
    await page.waitForURL("**/today?tier=f", { timeout: 20_000 });
    expect(new URL(page.url()).hostname).toBe("127.0.0.1");
  });
});
