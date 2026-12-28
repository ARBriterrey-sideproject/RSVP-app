import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { freshPhone, verifyPhone } from "./helpers";

/**
 * "Suggest a poll" on /polls: an anonymous session is pointed at sign-in, a
 * verified guest sends one in and watches its status change when staff decide
 * it. The decision itself (decidePollSuggestion) is covered by the functions
 * suite; here it is applied with the Admin SDK, since what this file checks is
 * that the guest's open page follows it.
 */

const FIRESTORE_HOST = `127.0.0.1:${process.env.FIRESTORE_EMULATOR_PORT ?? 8080}`;
const POLLS = "/polls?tier=f&asOf=2026-12-29T09:00:00%2B05:30";

function app() {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  process.env.FIREBASE_AUTH_EMULATOR_HOST ??= "127.0.0.1:9099";
  return getApps()[0] ?? initializeApp({ projectId: "demo-shorelines" });
}

function db() {
  return getFirestore(app());
}

test.describe.configure({ timeout: 120_000 });

test("an anonymous session is asked to sign in before suggesting a poll", async ({ page }) => {
  await page.goto(POLLS);
  await expect(page.getByRole("heading", { name: "Polls" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("link", { name: "Sign in to suggest one" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("button", { name: "Suggest a poll" })).toHaveCount(0);
});

test("a verified guest suggests a poll and sees it added", async ({ page }) => {
  await page.goto("/rsvp?tier=f");
  await verifyPhone(page, freshPhone());
  await expect(page.getByRole("heading", { name: "Enter the code" })).toHaveCount(0, {
    timeout: 15_000,
  });

  await page.goto(POLLS);
  await page.getByRole("button", { name: "Suggest a poll" }).click({ timeout: 15_000 });
  await page.getByLabel("Event").selectOption({ label: "Sangeet" });
  const question = `Who sings first? ${Math.random().toString(36).slice(2, 7)}`;
  await page.getByLabel("Question").fill(question);
  await page.getByLabel("Choice 1").fill("Bride's side");
  await page.getByLabel("Choice 2").fill("Groom's side");
  await page.getByRole("button", { name: "Add a choice" }).click();
  await page.getByLabel("Choice 3").fill("Bride's side");

  // Repeated choices are caught before anything is sent.
  await page.getByRole("button", { name: "Send suggestion" }).click();
  await expect(page.getByText("Each choice needs to be different.")).toBeVisible();
  await page.getByLabel("Choice 3").fill("The DJ");
  await page.getByRole("button", { name: "Send suggestion" }).click();

  await expect(page.getByText("Thanks! The couple’s team will take a look.")).toBeVisible({
    timeout: 15_000,
  });
  const row = page.getByRole("listitem").filter({ hasText: question });
  await expect(row).toContainText("Waiting for review", { timeout: 15_000 });

  const snap = await db().collection("pollSuggestions").where("question", "==", question).get();
  expect(snap.size).toBe(1);
  expect(snap.docs[0].get("options")).toEqual(["Bride's side", "Groom's side", "The DJ"]);
  await snap.docs[0].ref.update({ status: "approved", pollId: "e2e" });
  await expect(row).toContainText("Added to the polls", { timeout: 15_000 });

  await snap.docs[0].ref.delete();
});

test("a coordinator tidies a guest's suggestion and adds it as a poll", async ({ page }) => {
  const id = "suggest" + randomUUID().slice(0, 8);
  const email = `${id}@example.com`;
  const password = randomUUID();
  const user = await getAuth(app()).createUser({ email, password, emailVerified: true });
  const access = db().doc(`staffAccess/email:${email}`);
  const suggestion = db().collection("pollSuggestions").doc(id);
  const tidied = `Who cries first at the wedding? ${id}`;
  try {
    await access.set({ status: "approved", role: "coordinator", uid: user.uid });
    await suggestion.set({
      question: `who cries 1st ${id}`,
      options: ["Bride", "Groom"],
      eventId: "wedding",
      authorUid: `guest-${id}`,
      authorName: `Guest ${id}`,
      status: "pending",
      createdAt: new Date(),
    });

    await page.goto("/dashboard");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: /^Polls/ }).click({ timeout: 20_000 });

    const row = page.getByTestId("poll-suggestion").filter({ hasText: `From Guest ${id}` });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.getByLabel("Question").fill(tidied);
    await row.getByRole("button", { name: "Add as poll" }).click();

    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText(tidied)).toBeVisible({ timeout: 15_000 });
    const after = await suggestion.get();
    expect(after.get("status")).toBe("approved");
    const poll = await db().collection("polls").doc(after.get("pollId")).get();
    expect(poll.get("question")).toBe(tidied);
    expect(poll.get("status")).toBe("scheduled");
    await poll.ref.delete();
  } finally {
    await suggestion.delete();
    await access.delete();
    await getAuth(app()).deleteUser(user.uid);
  }
});
