import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Auth, User } from "firebase/auth";

/**
 * A stand-in for Firebase's restore-on-load: `currentUser` is null until the
 * stored session has been read back, and only then do listeners hear anything.
 */
const fake = vi.hoisted(() => {
  const listeners = new Set<(user: unknown) => void>();
  return {
    listeners,
    signIn: vi.fn(),
    restore(user: unknown) {
      for (const listener of [...listeners]) listener(user);
    },
  };
});

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: (_auth: unknown, listener: (user: unknown) => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  },
  signInAnonymously: fake.signIn,
}));

const auth = { currentUser: null } as unknown as Auth;
const verified = { uid: "u1", isAnonymous: false } as User;
const anonymous = { uid: "a1", isAnonymous: true } as User;

/** An `Auth` whose stored session, if any, has already been read back. */
function readyAuth(currentUser: User | null) {
  return { currentUser, authStateReady: async () => {} } as unknown as Auth;
}

async function load() {
  vi.resetModules();
  return import("@/lib/firebase/guestSession");
}

beforeEach(() => {
  fake.listeners.clear();
  fake.signIn.mockReset().mockResolvedValue({ user: anonymous });
});

describe("watchGuestSession", () => {
  it("never signs in anonymously over a restored verified session", async () => {
    const { watchGuestSession } = await load();
    const onUser = vi.fn();

    watchGuestSession(auth, onUser);
    // Nothing may happen while the stored session is still being read.
    expect(fake.signIn).not.toHaveBeenCalled();
    fake.restore(verified);

    expect(fake.signIn).not.toHaveBeenCalled();
    expect(onUser).toHaveBeenLastCalledWith(verified);
  });

  it("signs a signed-out visitor in once across a Strict Mode remount and two callers", async () => {
    const { watchGuestSession } = await load();

    watchGuestSession(auth, vi.fn())(); // Strict Mode: mount, unmount…
    watchGuestSession(auth, vi.fn()); // …mount again
    watchGuestSession(auth, vi.fn()); // a second component
    fake.restore(null);

    expect(fake.signIn).toHaveBeenCalledTimes(1);
  });

  it("tries again on the next mount after a failed sign-in", async () => {
    const { watchGuestSession } = await load();
    fake.signIn.mockRejectedValueOnce(new Error("offline"));

    const stop = watchGuestSession(auth, vi.fn());
    fake.restore(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    watchGuestSession(auth, vi.fn());
    fake.restore(null);

    expect(fake.signIn).toHaveBeenCalledTimes(2);
  });
});

describe("ensureGuestSession", () => {
  it("returns the session this browser already holds", async () => {
    const { ensureGuestSession } = await load();

    await expect(ensureGuestSession(readyAuth(verified))).resolves.toBe(verified);
    expect(fake.signIn).not.toHaveBeenCalled();
  });

  it("starts an anonymous session when there is none", async () => {
    const { ensureGuestSession } = await load();

    await expect(ensureGuestSession(readyAuth(null))).resolves.toBe(anonymous);
  });

  it("waits for the sign-in a mounted screen already started", async () => {
    const { ensureGuestSession, watchGuestSession } = await load();
    let finish: (value: unknown) => void = () => {};
    fake.signIn.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const signedOut = readyAuth(null);
    watchGuestSession(signedOut, vi.fn());
    fake.restore(null);

    const session = ensureGuestSession(signedOut);
    finish({ user: anonymous });

    await expect(session).resolves.toBe(anonymous);
    expect(fake.signIn).toHaveBeenCalledTimes(1);
  });

  it("rejects when the sign-in fails, and tries again next time", async () => {
    const { ensureGuestSession } = await load();
    fake.signIn.mockRejectedValueOnce(new Error("offline"));

    await expect(ensureGuestSession(readyAuth(null))).rejects.toThrow("offline");
    await expect(ensureGuestSession(readyAuth(null))).resolves.toBe(anonymous);
  });
});

describe("hasGuestSession", () => {
  it("accepts any session, anonymous included", async () => {
    const { hasGuestSession } = await load();
    expect(hasGuestSession(null)).toBe(false);
    expect(hasGuestSession({ isAnonymous: true } as User)).toBe(true);
    expect(hasGuestSession(verified)).toBe(true);
  });
});
