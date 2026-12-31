import { beforeEach, expect, it, vi } from "vitest";

/**
 * On a first visit the anonymous sign-in is still under way when a quick guest
 * presses Send, and the callable refuses anyone without a session.
 */
const fake = vi.hoisted(() => ({
  auth: { currentUser: null as unknown, authStateReady: async () => {} },
  signIn: vi.fn(),
  /** Who was signed in each time the callable was reached. */
  sentAs: [] as unknown[],
}));

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: vi.fn(),
  signInAnonymously: fake.signIn,
}));
vi.mock("firebase/firestore", () => ({}));
vi.mock("firebase/functions", () => ({
  httpsCallable: () => async () => {
    fake.sentAs.push(fake.auth.currentUser);
  },
}));
vi.mock("@/lib/firebase/client", () => ({
  getFirebase: () => ({ auth: fake.auth, functions: {}, db: {} }),
}));

const guest = { uid: "a1", isAnonymous: true };

async function load() {
  vi.resetModules();
  return import("@/lib/firebase/feedback");
}

beforeEach(() => {
  fake.auth.currentUser = null;
  fake.sentAs.length = 0;
  fake.signIn.mockReset().mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    fake.auth.currentUser = guest;
    return { user: guest };
  });
});

it("sends a first-time visitor's feedback only once they have a session", async () => {
  const { submitFeedback } = await load();

  await submitFeedback({ rating: 5, comment: "" });

  expect(fake.sentAs).toEqual([guest]);
});

it("sends nothing, and says so, when no session can be started", async () => {
  const { submitFeedback } = await load();
  fake.signIn.mockRejectedValue(new Error("offline"));

  await expect(submitFeedback({ rating: 5, comment: "" })).rejects.toThrow("offline");
  expect(fake.sentAs).toEqual([]);
});
