import { expect, test, type Page } from "@playwright/test";
import { AUTH_EMULATOR, PROJECT_ID, freshPhone } from "./helpers";

/**
 * The code printed at the venue is one fixed address, `/join`, so where it
 * leads has to come from the page and not from the link. Someone who scans it
 * with nothing in the URL signs in and lands on Photos while the galleries are
 * open, and on Today otherwise.
 */
const DURING = "2026-12-29T19:00:00%2B05:30";
const BEFORE = "2026-12-20T12:00:00%2B05:30";

async function signInAtTheDoor(page: Page) {
  const phone = freshPhone();
  await expect(
    page.getByRole("heading", { name: "Join the celebration" })
  ).toBeVisible({ timeout: 15_000 });
  await page
    .getByRole("button", { name: "Use my phone number instead" })
    .click();
  await page.getByLabel("Mobile number").fill(phone);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByLabel("6-digit code")).toBeVisible({ timeout: 15_000 });

  const res = await page.request.get(
    `${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/verificationCodes`
  );
  const { verificationCodes } = (await res.json()) as {
    verificationCodes: { phoneNumber: string; code: string }[];
  };
  const code = verificationCodes
    .filter((c) => c.phoneNumber === phone)
    .at(-1)?.code;
  expect(code, `no emulator OTP for ${phone}`).toBeTruthy();
  await page.getByLabel("6-digit code").fill(code!);
  await page.getByRole("button", { name: "Verify" }).click();
}

test.describe("the venue QR code", () => {
  test("leads to Photos during the wedding, without asking twice", async ({
    page,
  }) => {
    await page.goto(`/join?asOf=${DURING}`);
    await signInAtTheDoor(page);
    await page.waitForURL("**/photos?src=qr", { timeout: 20_000 });

    // A second scan from the same phone goes straight through.
    await page.goto(`/join?asOf=${DURING}`);
    await page.waitForURL("**/photos?src=qr", { timeout: 20_000 });
  });

  test("leads to Today before the wedding", async ({ page }) => {
    await page.goto(`/join?asOf=${BEFORE}`);
    await signInAtTheDoor(page);
    await page.waitForURL("**/today?tier=f", { timeout: 20_000 });
  });

  test("ignores a next address on another site", async ({ page }) => {
    await page.goto(`/join?asOf=${BEFORE}&next=//example.com`);
    await signInAtTheDoor(page);
    await page.waitForURL("**/today?tier=f", { timeout: 20_000 });
    expect(new URL(page.url()).hostname).toBe("127.0.0.1");
  });
});
