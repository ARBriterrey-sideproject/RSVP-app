// Minimal offline shell cache — no Workbox, hand-rolled to keep the
// dependency surface at zero. Two strategies, chosen per request:
//
//  - Static, content-hashed assets (`/_next/static/*`, `/icons/*`) are
//    cache-first: the hash in the URL guarantees a cache hit is never stale.
//  - Everything else same-origin (pages, RSC payloads) is network-first with
//    a cache fallback: a guest on good Wi-Fi always gets the current
//    schedule/contacts, and a guest on bad venue Wi-Fi gets whatever was
//    last fetched instead of a broken screen.
//
// Deliberately scoped away from:
//  - /dashboard — staff, not guests, and not the offline requirement.
//  - /manifest/[code] — `Cache-Control: private, no-store` by design; a
//    stale cached manifest could keep pointing a re-installed icon at a
//    tier or start_url that no longer matches the guest's actual reply.
//  - Cross-origin requests (Firestore, Cloud Functions, the weather API) —
//    left untouched. Caching a write endpoint or a live weather call would
//    be actively wrong, not just unhelpful.
//
// It also shows push notifications (poll results, song requests opening —
// see functions/src/notifications.ts). The messages are data-only, so this
// file decides how they look; FCM's own firebase-messaging-sw.js is not used.
//
// Registered as `/sw.js?push-only=1` in `next dev` (src/lib/push/client.ts,
// only once a guest turns notifications on): push works, and there's no fetch
// handler, so Fast Refresh isn't fighting a cache.
const CACHE_NAME = "shorelines-shell-v1";
const PUSH_ONLY = new URL(self.location.href).searchParams.has("push-only");
const ICON = "/icons/icon-192.png";

// /join is the venue-QR sign-in: it must always hit the network, since a cached
// copy would replay a stale sign-in state. /__/auth is Firebase's own redirect
// helper (relevant if the auth domain is ever this origin).
const EXCLUDED_PATH_PREFIXES = ["/dashboard", "/manifest", "/join", "/__/auth"];

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

if (!PUSH_ONLY) {
  self.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET") return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (EXCLUDED_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return;

    const isStaticAsset =
      url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/");

    event.respondWith(isStaticAsset ? cacheFirst(request) : networkFirst(request));
  });
}

// FCM delivers `{ data: { title, body, link, tag }, from, fcmMessageId, … }`.
// Browsers require every push to show something, so a payload that can't be
// read still shows a plain notification rather than nothing.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    const payload = event.data ? event.data.json() : {};
    data = (payload && payload.data) || {};
  } catch {
    data = {};
  }
  // The fallback is `appName` from wedding.config.ts; the server always sends a title.
  const title = typeof data.title === "string" && data.title ? data.title : "Shorelines";
  const options = {
    body: typeof data.body === "string" ? data.body : "",
    icon: ICON,
    badge: ICON,
    tag: typeof data.tag === "string" && data.tag ? data.tag : undefined,
    data: { link: safeLink(data.link) },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Focus a tab that's already open on the app (navigating it to the link), or
// open a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = safeLink(event.notification.data && event.notification.data.link);
  const target = new URL(link, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      const same = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (same) {
        try {
          const navigated = await same.navigate(target);
          return (navigated || same).focus();
        } catch {
          return same.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});

/** Same-origin paths only: a push can never send a guest off-site. */
function safeLink(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//")
    ? value
    : "/today";
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}
