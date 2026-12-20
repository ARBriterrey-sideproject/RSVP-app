import { test, expect, type Page } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { freshPhone, verifyPhone } from "./helpers";

/**
 * `/chat` — the group room as remote guests will meet it.
 *
 * Another guest's message is seeded straight into Firestore through the Admin
 * SDK (the rules refuse every client write to chat), and the staff "hide" is
 * applied the same way: the dashboard's moderation callable is covered by the
 * functions suite, and what this file cares about is that the guest's open
 * page drops the message the moment it is hidden.
 *
 * `chatOpen` lives in `config/live`, which every guest route reads through a
 * one-minute fetch cache, so each state is reached by reloading until the page
 * catches up — and a previous run's `false` can outlive its own cleanup.
 *
 * Chromium-desktop only: `config/live.chatOpen` is one global switch, and the
 * mobile project running this file in parallel would have its sends refused
 * while the desktop run has the room paused.
 */

const FIRESTORE_HOST = `127.0.0.1:${process.env.FIRESTORE_EMULATOR_PORT ?? 8080}`;
const LIVE = "/chat?tier=f&asOf=2026-12-30T11:00:00%2B05:30";

function db() {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps()[0] ?? initializeApp({ projectId: "demo-shorelines" });
  return getFirestore(app);
}

function tag(): string {
  return Math.random().toString(36).slice(2, 8);
}

async function seedGuestMessage(text: string): Promise<string> {
  const ref = await db()
    .collection("chats")
    .doc("group")
    .collection("messages")
    .add({
      ownerUid: `e2eOther${tag()}`,
      authorRole: "guest",
      name: "Asha",
      text,
      createdAt: FieldValue.serverTimestamp(),
      flagged: false,
      hidden: false,
      reportCount: 0,
    });
  return ref.id;
}

/** The phone's uid in the Auth emulator — what its concierge thread is keyed by. */
async function uidFor(phone: string): Promise<string> {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
  db(); // initialises the Admin app
  return (await getAuth(getApps()[0]).getUserByPhoneNumber(phone)).uid;
}

/** The newest bubble must end above the top of the fixed composer. */
async function expectClearOfComposer(page: Page, text: string) {
  const row = page.getByTestId("chat-message").filter({ hasText: text });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => {
      const message = await row.boundingBox();
      const composer = await page.getByTestId("chat-composer").boundingBox();
      return Math.ceil(message!.y + message!.height - composer!.y);
    })
    .toBeLessThanOrEqual(0);
}

/** Reload until the cached `config/live` read says the room is open. */
async function gotoOpenChat(page: Page) {
  await expect
    .poll(
      async () => {
        await page.goto(LIVE);
        await page.getByRole("heading", { name: "Chat" }).waitFor();
        return page.getByText("Chat is paused").count();
      },
      { timeout: 90_000, intervals: [2_000, 5_000] }
    )
    .toBe(0);
}

test.describe.configure({ mode: "serial", timeout: 150_000 });

test.describe("/chat", () => {
  test.beforeAll(async ({}, info) => {
    test.skip(
      info.project.name !== "chromium",
      "config/live.chatOpen is global state; one project at a time"
    );
    await db().doc("config/live").set({ chatOpen: true }, { merge: true });
  });

  test.afterAll(async ({}, info) => {
    if (info.project.name !== "chromium") return;
    await db().doc("config/live").set({ chatOpen: FieldValue.delete() }, { merge: true });
  });

  test("an anonymous session reads the room but is asked to verify before posting", async ({
    page,
  }) => {
    const text = `Hello from the beach ${tag()}`;
    await seedGuestMessage(text);

    await gotoOpenChat(page);

    await expect(page.getByText(text)).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole("link", { name: "Verify your number to join" })
    ).toBeVisible();
    await expect(page.getByPlaceholder("Message everyone")).toHaveCount(0);
    // Report is a verified guest's action, never an anonymous one.
    await expect(page.getByRole("button", { name: "Report" })).toHaveCount(0);
  });

  test("a verified guest posts, is refused kindly for a blocked word, and can report another guest", async ({
    page,
  }) => {
    const otherText = `Anyone seen the sea? ${tag()}`;
    const otherId = await seedGuestMessage(otherText);

    await page.goto("/rsvp?tier=f");
    await verifyPhone(page, freshPhone());
    // The gate hands over to the wizard once the number is proven.
    await expect(page.getByRole("heading", { name: "Enter the code" })).toHaveCount(0, {
      timeout: 15_000,
    });

    await gotoOpenChat(page);
    const composer = page.getByPlaceholder("Message everyone");
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Verify your number to join")).toHaveCount(0);

    const mine = `Congratulations both ${tag()}`;
    await composer.fill(mine);
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(mine)).toBeVisible({ timeout: 15_000 });
    // Never offered on your own message.
    await expect(
      page.getByTestId("chat-message").filter({ hasText: mine }).getByRole("button", { name: "Report" })
    ).toHaveCount(0);

    await expect(composer).toHaveValue("");
    await composer.fill("sh1t happens");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByText("Please keep it kind — that message wasn’t sent.")
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("profanity")).toHaveCount(0);

    const otherRow = page.getByTestId("chat-message").filter({ hasText: otherText });
    await expect(otherRow).toBeVisible();
    await otherRow.getByRole("button", { name: "Report" }).click();
    await expect(otherRow.getByText("Reported")).toBeVisible({ timeout: 15_000 });

    const reported = await db().doc(`chats/group/messages/${otherId}`).get();
    expect(reported.get("reportCount")).toBe(1);

    // A coordinator hides it from the dashboard; the guest's open page drops it.
    await db().doc(`chats/group/messages/${otherId}`).update({ hidden: true });
    await expect(page.getByText(otherText)).toHaveCount(0, { timeout: 15_000 });
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 360, height: 640 },
  ]) {
    test(`the newest message clears the composer at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      for (let i = 0; i < 12; i++) await seedGuestMessage(`Filler ${i} ${tag()}`);
      const newest = `Newest in the room ${tag()}`;
      await seedGuestMessage(newest);

      // Signed out: the composer is the taller "verify to join" block.
      await gotoOpenChat(page);
      await expect(
        page.getByRole("link", { name: "Verify your number to join" })
      ).toBeVisible({ timeout: 15_000 });
      await expectClearOfComposer(page, newest);

      const phone = freshPhone();
      await page.goto("/rsvp?tier=f");
      await verifyPhone(page, phone);
      await expect(page.getByRole("heading", { name: "Enter the code" })).toHaveCount(0, {
        timeout: 15_000,
      });
      await gotoOpenChat(page);
      const composer = page.getByPlaceholder("Message everyone");
      await expect(composer).toBeVisible({ timeout: 15_000 });
      await expectClearOfComposer(page, newest);

      // The error line makes the composer grow.
      await composer.fill("sh1t happens");
      await page.getByRole("button", { name: "Send" }).click();
      await expect(
        page.getByText("Please keep it kind — that message wasn’t sent.")
      ).toBeVisible({ timeout: 15_000 });
      await expectClearOfComposer(page, newest);

      const uid = await uidFor(phone);
      const thread = db().collection("chats").doc(`dm_${uid}`).collection("messages");
      let last = "";
      for (let i = 0; i < 13; i++) {
        last = `Concierge ${i} ${tag()}`;
        await thread.add({
          ownerUid: uid,
          authorRole: "guest",
          name: "Guest",
          text: last,
          createdAt: FieldValue.serverTimestamp(),
          flagged: false,
          hidden: false,
          reportCount: 0,
        });
      }
      await page.getByRole("button", { name: "Message the coordinators" }).click();
      await expectClearOfComposer(page, last);
    });
  }

  test("with chatOpen=false the composer is replaced by a paused notice", async ({
    page,
  }) => {
    await db().doc("config/live").set({ chatOpen: false }, { merge: true });
    await expect
      .poll(
        async () => {
          await page.goto(LIVE);
          await page.getByRole("heading", { name: "Chat" }).waitFor();
          return page.getByText("Chat is paused").count();
        },
        { timeout: 90_000, intervals: [2_000, 5_000] }
      )
      .toBe(1);
    await expect(page.getByPlaceholder("Message everyone")).toHaveCount(0);
  });
});
