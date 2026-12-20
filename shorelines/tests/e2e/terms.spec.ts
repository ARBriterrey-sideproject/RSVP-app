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

/**
 * The Auth emulator answers the reCAPTCHA Enterprise config endpoint with 501
 * (see CLAUDE.md). Match only that: a broad "Failed to load resource" pattern
 * would also swallow a real 404/5xx.
 */
function isKnownEmulatorNoise(text: string): boolean {
  return /recaptcha/i.test(text) || /Failed to load resource.*\b501\b/i.test(text);
}

const FIRESTORE_REST = `http://127.0.0.1:${process.env.NEXT_PUBLIC_FIRESTORE_EMULATOR_PORT ?? "8080"}/v1/projects/demo-shorelines/databases/(default)/documents`;

/** The anonymous uid Firebase Auth persisted for this page (IndexedDB). */
async function anonymousUid(page: Page): Promise<string> {
  return await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("firebaseLocalStorageDb");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result
            .transaction("firebaseLocalStorage")
            .objectStore("firebaseLocalStorage")
            .getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            const row = (all.result as { fbase_key: string; value: { uid?: string } }[]).find(
              (r) => r.fbase_key.startsWith("firebase:authUser:")
            );
            if (row?.value.uid) resolve(row.value.uid);
            else reject(new Error("no persisted auth user"));
          };
        };
      })
  );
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

  test("a local tick with no server record is backfilled for the fresh uid", async ({
    page,
    request,
  }) => {
    // localStorage survives, but this browser context's anonymous uid is new:
    // no termsAcceptances doc exists for it.
    await page.addInitScript(() => localStorage.setItem("terms:v1", "1"));
    await page.goto(LIVE);

    const picker = page.locator('input[type="file"]');
    await expect(page.getByRole("switch", { name: /accept the terms/i })).toBeChecked();
    await expect(picker).toBeEnabled();

    await expect.poll(() => anonymousUid(page).catch(() => ""), { timeout: 15_000 }).not.toBe("");
    const uid = await anonymousUid(page);

    await expect
      .poll(
        async () => {
          const res = await request.get(`${FIRESTORE_REST}/termsAcceptances/${uid}`, {
            headers: { Authorization: "Bearer owner" },
          });
          if (!res.ok()) return null;
          const body = (await res.json()) as {
            fields?: { version?: { integerValue?: string } };
          };
          return body.fields?.version?.integerValue ?? null;
        },
        { timeout: 15_000 }
      )
      .toBe("1");
  });

  test("the accept toggle is disabled until the anonymous session exists", async ({ page }) => {
    // Hold the sign-in request so uid stays null, then release it.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/identitytoolkit.googleapis.com/**signUp**", async (route) => {
      await gate;
      await route.continue();
    });
    await page.goto(LIVE);
    const toggle = page.getByRole("switch", { name: /accept the terms/i });
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeDisabled();
    release();
    await expect(toggle).toBeEnabled({ timeout: 15_000 });
  });

  test("a hint explains the greyed picker until the terms are accepted", async ({ page }) => {
    await page.goto(LIVE);
    const hint = page.getByText("Accept the terms above to add photos.");
    await expect(hint).toBeVisible();
    const toggle = page.getByRole("switch", { name: /accept the terms/i });
    await expect(toggle).toBeEnabled({ timeout: 15_000 });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(hint).toHaveCount(0);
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
