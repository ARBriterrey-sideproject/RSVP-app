import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { freshPhone } from "./helpers";

/**
 * How the phone gate talks to a guest when something goes wrong.
 *
 * The happy path is covered by rsvp.spec.ts. What this file pins is the other
 * half: a failed reCAPTCHA / send must say *something specific* and carry a
 * code the couple can look up, an embedded browser (WhatsApp, Instagram) must
 * be told up front to switch, and the older messages must survive.
 *
 * The Auth emulator never fails a send, so the failure is manufactured by
 * intercepting the identitytoolkit request the SDK makes. Everything else
 * (the reCAPTCHA container, the SDK's error mapping, the catalogue lookup)
 * is real.
 */

type PhoneCatalogue = {
  numberLabel: string;
  send: string;
  codeLabel: string;
  verify: string;
  browserHint: string;
  supportCode: string;
  errors: Record<string, string>;
};

function phoneCatalogue(locale: string): PhoneCatalogue {
  const file = path.join(process.cwd(), "messages", `${locale}.json`);
  const phone: PhoneCatalogue = JSON.parse(readFileSync(file, "utf8")).rsvp.phone;
  // A missing key would turn every text match below into a match on
  // "undefined" and let the tests pass or fail for the wrong reason.
  for (const [key, value] of [
    ["browserHint", phone.browserHint],
    ["supportCode", phone.supportCode],
    ["errors.blocked", phone.errors.blocked],
    ["errors.unavailable", phone.errors.unavailable],
  ]) {
    if (!value) throw new Error(`${locale}.json is missing rsvp.phone.${key}`);
  }
  return phone;
}

async function setLocale(page: Page, locale: string) {
  await page.context().addCookies([
    {
      name: "shorelines_locale",
      value: locale,
      domain: "127.0.0.1",
      path: "/",
    },
  ]);
}

/** Makes the SDK's "send the SMS" call fail the way a rejected reCAPTCHA does. */
async function failSendWithCaptcha(page: Page) {
  await page.route("**/accounts:sendVerificationCode*", (route) =>
    route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: 400, message: "CAPTCHA_CHECK_FAILED" },
      }),
    })
  );
}

async function submitNumber(page: Page, c: PhoneCatalogue) {
  await page.getByLabel(c.numberLabel).fill(freshPhone());
  await page.getByRole("button", { name: c.send, exact: true }).click();
}

// Next's own route announcer is also role=alert; match ours by its text.
function alertWith(page: Page, text: string) {
  return page.getByRole("alert").filter({ hasText: text });
}

const IN_APP_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/120.0.0.0 Mobile Safari/537.36 Instagram 300.0.0.29.110 Android";

test.describe("phone verification errors", () => {
  test("blocked send shows the support code", async ({ page }) => {
    const en = phoneCatalogue("en");
    await failSendWithCaptcha(page);
    await page.goto("/rsvp?tier=f");

    await submitNumber(page, en);

    const alert = alertWith(page, en.errors.blocked);
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(alert).toContainText("Error code: auth/captcha-check-failed");
  });

  test.describe("in-app browser", () => {
    test.use({ userAgent: IN_APP_UA });

    test("sees the hint before sending", async ({ page }) => {
      const en = phoneCatalogue("en");
      await page.goto("/rsvp?tier=f");
      await expect(page.getByLabel(en.numberLabel)).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText(en.browserHint)).toBeVisible();
    });
  });

  test("an ordinary browser does not see the hint", async ({ page }) => {
    const en = phoneCatalogue("en");
    await page.goto("/rsvp?tier=f");
    await expect(page.getByLabel(en.numberLabel)).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(en.browserHint)).toHaveCount(0);
  });

  test("expired and wrong codes keep their own messages", async ({ page }) => {
    const en = phoneCatalogue("en");
    await page.goto("/rsvp?tier=f");

    // Real emulator: a code that was never issued is refused as a wrong code.
    const phone = freshPhone();
    await page.getByLabel(en.numberLabel).fill(phone);
    await page.getByRole("button", { name: en.send, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter the code" })
    ).toBeVisible({ timeout: 15_000 });

    await page.getByLabel(en.codeLabel).fill("000000");
    await page.getByRole("button", { name: en.verify, exact: true }).click();

    const wrong = alertWith(page, en.errors.badCode);
    await expect(wrong).toBeVisible({ timeout: 15_000 });
    // A wrong code is the guest's to fix: no support code on it.
    await expect(wrong).not.toContainText("Error code");

    // The emulator can't age a code, so say it has: the same endpoint the
    // SDK posts to, answered the way production answers a stale one.
    await page.route("**/accounts:signInWithPhoneNumber*", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: 400, message: "CODE_EXPIRED" },
        }),
      })
    );
    await page.getByLabel(en.codeLabel).fill("111111");
    await page.getByRole("button", { name: en.verify, exact: true }).click();

    await expect(alertWith(page, en.errors.expired)).toBeVisible({
      timeout: 15_000,
    });
  });

  for (const locale of ["hi", "kn", "or"]) {
    test(`hint renders in ${locale}`, async ({ page }) => {
      const en = phoneCatalogue("en");
      const loc = phoneCatalogue(locale);
      await setLocale(page, locale);
      await failSendWithCaptcha(page);
      await page.goto("/rsvp?tier=f");

      await submitNumber(page, loc);

      const alert = alertWith(page, loc.errors.blocked);
      await expect(alert).toBeVisible({ timeout: 15_000 });

      const text = (await alert.innerText()).trim();
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain(en.errors.blocked);
      expect(text).not.toContain("Error code:");
      expect(text).toContain("auth/captcha-check-failed");
    });
  }
});
