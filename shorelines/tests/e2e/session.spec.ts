import { test, expect, type Page } from "@playwright/test";
import { freshPhone, verifyPhone } from "./helpers";

/**
 * A verified guest's session has to survive a full page load of the screens
 * that sign visitors in anonymously. `auth.currentUser` is null until the
 * stored session is restored, so a screen that tested it straight away
 * replaced the guest with an anonymous account and they were asked for an OTP
 * again.
 */

const SCREENS = ["/memories", "/photos", "/polls", "/chat", "/songs"].map(
  // Inside the weekend, so the event-only screens render their real selves.
  (path) => `${path}?tier=f&asOf=2026-12-30T11:00:00%2B05:30`
);

/** The phone number on the session Firebase has persisted, if any. */
function storedPhone(page: Page): Promise<string | null> {
  return page.evaluate(
    () =>
      new Promise<string | null>((resolve, reject) => {
        const open = indexedDB.open("firebaseLocalStorageDb");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result
            .transaction("firebaseLocalStorage")
            .objectStore("firebaseLocalStorage")
            .getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            open.result.close();
            resolve(all.result[0]?.value?.phoneNumber ?? null);
          };
        };
      })
  );
}

/** Counts new Auth accounts being asked for — an anonymous sign-in is one. */
function countSignUps(page: Page): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("accounts:signUp")) {
      count += 1;
    }
  });
  return () => count;
}

test("a verified session survives full loads of every anonymous-friendly screen", async ({
  page,
}) => {
  const phone = freshPhone();
  await page.goto("/rsvp?tier=f");
  await verifyPhone(page, phone);
  await expect.poll(() => storedPhone(page), { timeout: 15_000 }).toBe(phone);

  const signUps = countSignUps(page);
  for (const screen of SCREENS) {
    await page.goto(screen);
    // Long enough for a restore, and for a wrong sign-in to have landed.
    await page.waitForTimeout(3_000);
    expect(signUps(), `anonymous sign-in on ${screen}`).toBe(0);
    expect(await storedPhone(page), `session lost on ${screen}`).toBe(phone);
  }
});

test("a signed-out visitor gets exactly one anonymous sign-in", async ({ page }) => {
  const signUps = countSignUps(page);
  await page.goto(SCREENS[0]);
  await expect.poll(signUps, { timeout: 15_000 }).toBe(1);
  await page.waitForTimeout(2_000);
  expect(signUps()).toBe(1);
});
