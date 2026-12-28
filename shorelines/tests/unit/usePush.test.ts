import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Changing your mind about notifications (src/lib/push/usePush.ts): off means
 * off on the server and on the phone, and signing out never waits on a stalled
 * connection. The browser half (client.ts) is mocked, and `useSyncExternalStore`
 * is reduced to "subscribe, then read", which is all the store needs to start.
 */

const client = vi.hoisted(() => ({
  currentPermission: vi.fn(() => "granted"),
  currentSupport: vi.fn(() => "supported"),
  currentUser: vi.fn(async () => ({ uid: "phone-uid" })),
  dropDevice: vi.fn(async () => {}),
  ensureRegistration: vi.fn(async () => ({})),
  ensureUser: vi.fn(async () => ({ uid: "phone-uid" })),
  fetchToken: vi.fn(async () => "token-1"),
  removeSubscription: vi.fn<(token: string) => Promise<void>>(async () => {}),
  requestPermission: vi.fn(async () => "granted"),
  saveSubscription: vi.fn<
    (token: string, prefs: unknown, locale: string, tier: string | null) => Promise<void>
  >(async () => {}),
}));
const invite = vi.hoisted(() => ({ currentInviteTier: vi.fn<() => string | null>(() => null) }));
vi.mock("@/lib/guest/inviteTier", () => invite);
vi.mock("@/lib/push/client", () => client);
vi.mock("@/lib/firebase/client", () => ({ getFirebase: () => ({}) }));
vi.mock("react", () => ({
  useSyncExternalStore: (subscribe: (l: () => void) => void, read: () => unknown) => {
    subscribe(() => {});
    return read();
  },
}));

const KEY = "shorelines_push";
const ON = {
  decision: "on",
  prefs: { polls: true, songs: true, photos: false },
  token: "token-1",
  uid: "anon-uid",
  locale: "en",
  savedAt: 0,
  deniedNoticeShown: false,
};

let storage: Map<string, string>;
const saved = () => JSON.parse(storage.get(KEY) ?? "null");

/** A fresh copy of the store, as on a page load, with this device already on. */
async function load(local: object = ON) {
  storage.set(KEY, JSON.stringify(local));
  vi.resetModules();
  const push = await import("@/lib/push/usePush");
  push.usePush();
  return push;
}

/** A promise settled by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  storage = new Map();
  vi.stubEnv("NEXT_PUBLIC_FIREBASE_VAPID_KEY", "test-key");
  vi.stubGlobal("window", { addEventListener: () => {} });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  Object.values(client).forEach((fn) => fn.mockClear());
  invite.currentInviteTier.mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("turning notifications off", () => {
  it("takes the device off the server and stops it receiving pushes at all", async () => {
    const push = await load();
    await push.turnOff();
    expect(client.removeSubscription).toHaveBeenCalledWith("token-1");
    expect(client.dropDevice).toHaveBeenCalled();
    expect(saved()).toMatchObject({ decision: "off", token: null });
  });

  it("stays on, and says so, when the server couldn't be told", async () => {
    client.removeSubscription.mockRejectedValueOnce(new Error("offline"));
    const push = await load();
    await push.turnOff();
    expect(push.usePush()).toMatchObject({ error: true, busy: false, local: { decision: "on" } });
    expect(client.dropDevice).not.toHaveBeenCalled();
  });

  it("waits for a re-save already on its way, so it can't undo the change", async () => {
    const save = deferred();
    client.saveSubscription.mockImplementationOnce(() => save.promise);
    const push = await load();

    const resync = push.resync("en");
    await vi.waitFor(() => expect(client.saveSubscription).toHaveBeenCalledTimes(1));
    const off = push.turnOff();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.removeSubscription).not.toHaveBeenCalled();

    save.resolve();
    await Promise.all([resync, off]);
    expect(client.removeSubscription).toHaveBeenCalledTimes(1);
    expect(saved()).toMatchObject({ decision: "off", token: null });
  });

  it("saves one switched-off type after a re-save in flight, not before it", async () => {
    const save = deferred();
    client.saveSubscription.mockImplementationOnce(() => save.promise);
    const push = await load();
    const resync = push.resync("en");
    await vi.waitFor(() => expect(client.saveSubscription).toHaveBeenCalledTimes(1));
    const change = push.changePrefs({ polls: true, songs: false, photos: false }, "en");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.saveSubscription).toHaveBeenCalledTimes(1);

    save.resolve();
    await Promise.all([resync, change]);
    expect(client.saveSubscription.mock.lastCall?.[1]).toEqual({ polls: true, songs: false, photos: false });
    expect(saved().prefs).toEqual({ polls: true, songs: false, photos: false });
  });
});

describe("the invite that goes with a subscription", () => {
  const savedTierArg = () => client.saveSubscription.mock.lastCall?.[3];
  const FRESH = { ...ON, uid: "phone-uid", savedAt: Date.now() };
  const BOTH = { polls: true, songs: true, photos: false };

  it("is sent when this visit names one, and left out when nothing ever has", async () => {
    invite.currentInviteTier.mockReturnValue("reception_only");
    const push = await load({ decision: null });
    expect(await push.turnOn(BOTH, "en")).toBe("on");
    expect(savedTierArg()).toBe("reception_only");
    expect(saved()).toMatchObject({ decision: "on", tier: "reception_only" });

    invite.currentInviteTier.mockReturnValue(null);
    const walkIn = await load({ decision: null });
    await walkIn.turnOn(BOTH, "en");
    expect(savedTierArg()).toBeNull();
  });

  it("survives a visit that doesn't say: a toggle, a new account, off and on again", async () => {
    const push = await load({ ...ON, tier: "reception_only" });
    await push.changePrefs({ ...BOTH, songs: false }, "en");
    expect(savedTierArg()).toBe("reception_only");

    // Signed in at the venue QR since: the re-save is under a new uid.
    const signedIn = await load({ ...FRESH, uid: "anon-uid", tier: "reception_only" });
    await signedIn.resync("en");
    expect(savedTierArg()).toBe("reception_only");

    await signedIn.turnOff();
    await signedIn.turnOn(BOTH, "en");
    expect(savedTierArg()).toBe("reception_only");
  });

  it("is saved again when they come in on a different invite, and only then", async () => {
    const same = await load({ ...FRESH, tier: "wedding_only" });
    await same.resync("en");
    invite.currentInviteTier.mockReturnValue("wedding_only");
    await same.resync("en");
    expect(client.saveSubscription).not.toHaveBeenCalled();

    // The next screen, on the new link: no reload needed.
    invite.currentInviteTier.mockReturnValue("full");
    await same.resync("en");
    expect(savedTierArg()).toBe("full");
    expect(saved().tier).toBe("full");
  });
});

describe("signing out", () => {
  it("doesn't wait on a stalled connection, and still stops this phone's pings", async () => {
    const push = await load();
    vi.useFakeTimers();
    client.removeSubscription.mockImplementationOnce(() => new Promise(() => {}));
    let done = false;
    const forget = push.forgetOnSignOut().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await forget;
    expect(done).toBe(true);
    expect(client.dropDevice).toHaveBeenCalled();
    expect(storage.has(KEY)).toBe(false);
  });

  it("does nothing on a phone that never opted in", async () => {
    const push = await load({ ...ON, decision: "later", token: null });
    await push.forgetOnSignOut();
    expect(client.removeSubscription).not.toHaveBeenCalled();
    expect(client.dropDevice).not.toHaveBeenCalled();
  });
});

describe("dropDevice", () => {
  const real = async () =>
    (await vi.importActual<typeof import("@/lib/push/client")>("@/lib/push/client")).dropDevice;
  const withSubscription = (subscription: unknown) =>
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) },
    });

  it("ends the browser's push subscription", async () => {
    const unsubscribe = vi.fn(async () => true);
    withSubscription({ unsubscribe });
    await (await real())();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("never fails or hangs: no service worker, nothing subscribed, an error, a stall", async () => {
    const dropDevice = await real();
    vi.stubGlobal("navigator", {});
    await dropDevice();
    withSubscription(null);
    await dropDevice();
    withSubscription({ unsubscribe: async () => Promise.reject(new Error("no")) });
    await dropDevice();

    vi.useFakeTimers();
    withSubscription({ unsubscribe: () => new Promise(() => {}) });
    const stalled = dropDevice();
    await vi.advanceTimersByTimeAsync(3_100);
    await stalled;
  });
});
