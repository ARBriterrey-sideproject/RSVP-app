import { test, expect, type Page } from "@playwright/test";

/**
 * `/photos` terms gate and the `/terms` page.
 *
 * Guests reach /photos on an anonymous session (no phone verification), so this
 * needs no OTP helper. Each Playwright test gets a fresh browser context, hence
 * a fresh anonymous uid and empty localStorage.
 *
 * The gate is a UI gate only — storage.rules do not consult the acceptance —
 * so this spec asserts the picker, not Storage.
 */

const LIVE = "/photos?tier=f&asOf=2026-12-30T11:00:00%2B05:30";

/** The Auth emulator has no reCAPTCHA Enterprise config; see CLAUDE.md. */
function isKnownEmulatorNoise(text: string): boolean {
  return /recaptcha|501|Failed to load resource/i.test(text);
}

function collectConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !isKnownEmulatorNoise(msg.text())) {
      errors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

async function setLocale(page: Page, locale: string) {
  await page.context().addCookies([
    { name: "shorelines_locale", value: locale, url: "http://127.0.0.1:" + (process.env.E2E_PORT ?? "3000") },
  ]);
}

test.describe("photo upload terms gate", () => {
  test("picker is disabled until the terms are accepted, and the tick survives a reload", async ({
    page,
  }) => {
    await page.goto(LIVE);

    const toggle = page.getByRole("switch", { name: /accept the terms/i });
    const picker = page.locator('input[type="file"]');
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(picker).toBeDisabled();

    const calls: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("acceptEventTerms")) calls.push(req.method());
    });

    // click, not check(): the box only flips once the callable has answered.
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(picker).toBeEnabled();
    expect(calls.length).toBeGreaterThan(0);
    expect(await page.evaluate(() => localStorage.getItem("terms:v1"))).toBe("1");

    await page.reload();
    await expect(page.getByRole("switch", { name: /accept the terms/i })).toBeChecked();
    await expect(page.locator('input[type="file"]')).toBeEnabled();
  });

  test("a failed acceptance keeps the toggle off and says so", async ({ page }) => {
    await page.route("**/acceptEventTerms", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { status: "INTERNAL", message: "boom" } }),
      })
    );
    await page.goto(LIVE);

    const toggle = page.getByRole("switch", { name: /accept the terms/i });
    await toggle.click();
    await expect(page.getByText(/couldn’t save that/i)).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('input[type="file"]')).toBeDisabled();
    expect(await page.evaluate(() => localStorage.getItem("terms:v1"))).toBeNull();
  });

  test("the terms link opens /terms", async ({ page }) => {
    await page.goto(LIVE);
    await page.getByRole("link", { name: /read the terms/i }).click();
    await expect(page).toHaveURL(/\/terms\?tier=f/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/terms/i);
  });
});

test.describe("/terms page", () => {
  for (const locale of ["en", "hi"]) {
    test(`renders in ${locale} with no console errors`, async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await setLocale(page, locale);
      await page.goto("/terms?tier=f");

      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      // Five sections plus contact.
      await expect(page.getByRole("heading", { level: 2 })).toHaveCount(6);
      if (locale === "hi") {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("इस आयोजन की शर्तें");
      } else {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Terms for this event");
      }
      // No unresolved catalogue keys leaking through.
      await expect(page.locator("body")).not.toContainText(/terms\.(uploading|gallery)/);
      expect(errors).toEqual([]);
    });
  }
});
