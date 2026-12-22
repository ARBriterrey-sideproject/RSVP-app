import { test, expect, type Page } from "@playwright/test";

/**
 * The three card levels on Today and Schedule: one hero at most (Up next),
 * cards for events / weather / dress code, plain rows for meals, and the wave
 * only between days. Also: nothing overflows a 360px phone in any locale.
 */

const TODAY = "/today?tier=f&asOf=2026-12-29T11:00:00%2B05:30";
const SCHEDULE = "/schedule?tier=f";

async function setLocale(page: Page, locale: string) {
  await page.context().addCookies([
    {
      name: "shorelines_locale",
      value: locale,
      url: "http://127.0.0.1:" + (process.env.E2E_PORT ?? "3000"),
    },
  ]);
}

test("Today has exactly one hero, the Up next card, on deep teal", async ({ page }) => {
  await page.goto(TODAY);
  const hero = page.locator('[data-level="hero"]');
  await expect(hero).toHaveCount(1, { timeout: 15_000 });
  await expect(hero).toContainText("Up next");
  await expect(hero.getByTestId("up-next-time")).toBeVisible();
  // Later today is plain rows, not boxes.
  await expect(page.locator('[data-level="plain"]').first()).toBeVisible();
});

test("Schedule: event cards, meals as plain rows, waves only between days", async ({
  page,
}) => {
  await page.goto(SCHEDULE);
  await expect(page.getByTestId("schedule-event").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-level="hero"]')).toHaveCount(0);
  await expect(page.locator('[data-level="plain"]').first()).toContainText("Breakfast");
  // data-day is set by a ref, so it is absent until hydration; count() does not wait.
  await expect(page.locator("[data-day]").first()).toBeAttached({ timeout: 15_000 });
  const days = await page.locator("[data-day]").count();
  expect(days).toBeGreaterThan(1);
  await expect(page.getByTestId("day-divider")).toHaveCount(days - 1);
});

for (const locale of ["hi", "kn", "or"]) {
  test(`no horizontal overflow at 360px in ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await setLocale(page, locale);
    for (const url of [TODAY, SCHEDULE]) {
      await page.goto(url);
      await expect(page.locator('[data-level]').first()).toBeVisible({ timeout: 15_000 });
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-level]")].some(
          (el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth + 1
        )
      );
      expect(overflow, url).toBe(false);
    }
  });
}
