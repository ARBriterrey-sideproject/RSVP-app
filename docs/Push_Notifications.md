# Push notifications

Guests are asked once whether they want a ping for **poll results** and for
**song requests opening**. If they say yes, the app sends both as web push
through Firebase Cloud Messaging. A third type, **new photos of you**, has its
storage in place but nothing sends it yet (see "Photos of you" below).

| Piece | Where |
|---|---|
| Opt-in card (RSVP done screen, Today, Upcoming) | `shorelines/src/components/push/PushOptInCard.tsx` |
| Bell with per-type toggles (every screen with a tab bar, plus /polls) | `shorelines/src/components/push/PushBell.tsx`, mounted in `AppShell` |
| Card logic, iOS detection, device memory (pure, unit-tested) | `shorelines/src/lib/push/state.ts` |
| Browser half: service worker, FCM token, callables | `shorelines/src/lib/push/client.ts`, `usePush.ts` |
| Which invite a device can say its guest is on | `shorelines/src/lib/guest/inviteTier.ts` |
| Showing the notification and opening the link | `shorelines/public/sw.js` (`push`, `notificationclick`) |
| Callables, poll trigger, song schedule, FCM sender | `shorelines/functions/src/notifications.ts` |
| Invite tiers and tier links, as the functions know them | `shorelines/functions/src/tiers.ts` |
| Notification wording in en/hi/kn/or | `shorelines/functions/src/pushCatalogue.ts` (hi/kn/or are machine drafts) |

## Turning it on (owner, once per Firebase project)

Nothing shows until a key exists. No key has been created.

1. Firebase Console → the project → Project settings → **Cloud Messaging** →
   Web configuration → **Web Push certificates** → **Generate key pair**.
2. Copy the public "Key pair" value.
3. In Vercel, set `NEXT_PUBLIC_FIREBASE_VAPID_KEY` to it for the environment
   that talks to that project, then redeploy (it's inlined at build time).
   - `shorelines-rsvp-app` → Production (amrutashubham.com).
   - `rsvp-staging-arb` → Preview. Each project needs its own key pair.
4. If that project's browser API key is restricted by API (Google Cloud Console
   → APIs & Services → Credentials), its list must also allow the **Firebase
   Installations API** and the **FCM Registration API**. Without them "Turn on"
   fails.
5. Deploy the functions (`notifyPollResults`, `notifySongRequestsOpen`,
   `savePushSubscription`, `removePushSubscription`) and `firestore.rules`.
   The scheduled function needs Cloud Scheduler, which the Blaze plan already
   has. Check that the Firestore database lives in `asia-south1` (the
   trigger's region), the same check as the other Firestore triggers.

## How it behaves

- **Asking.** Nothing calls `Notification.requestPermission()` without a tap
  on "Turn on" or a bell toggle. "Not now" is remembered on the device
  (`localStorage.shorelines_push`) and the card doesn't come back. A browser
  block is explained once, with how to allow notifications again, and then
  never again.
- **iOS.** Web push only works for a Home Screen app on iOS 16.4+. In Safari
  the card says to add the app to the Home Screen first. Before 16.4 there's
  no card and no bell.
- **Who.** Any signed-in account, anonymous included. A guest with no session
  who taps "Turn on" gets an anonymous one. A token is kept under one uid only:
  when an anonymous voter later verifies their number, the bell re-saves the
  token under the phone uid and the server takes it off the old one. "Not you?
  Sign out", and turning everything off, take the device off the list and end
  the browser's own push subscription.
- **Invites.** Nobody is pinged about something their invite leaves out. The
  tier on a guest's reply decides which events they hear about. Until they
  reply, it's the tier of the invite link they came in on, which their device
  saves with the subscription (`pushSubscriptions.tier`). Their links carry its
  code (`/polls?tier=w`, `/today?tier=r`), because `/polls` trusts the link.
  - The device saves `full` only when the page was opened on `?tier=f` from
    outside the app (`shorelines/src/lib/guest/inviteTier.ts`). A bare visit
    and the venue QR also end up on `?tier=f`, and that says nothing about the
    guest's invite. A save without a tier keeps the one already stored.
  - With neither a reply nor a saved tier (a walk-in from the venue QR), they
    hear about every event and get a bare link, which shows the full invite.
- **Poll results.** When a poll goes `open` → `closed`, the `prefs.polls`
  subscribers who can see that poll on `/polls` get "Poll results are in" + the
  question. That means the poll's event is on their invite, and they haven't
  declined every ceremony. Once per close; a reopened poll that closes again
  announces again. Skipped: polls on hidden events, polls closed before they
  ever opened or with no votes, and polls closed after the wedding's live
  window ends (six hours after the last event), when `/polls` is locked again.
- **Song requests.** Every 5 minutes, for each event that takes requests (today
  only the Sangeet, the one `submitSongRequest` accepts), not hidden, queue
  not switched off: once, when now is in [start − 3 h, start − 30 min), using
  the overlay-adjusted start. Recipients are subscribers with `prefs.songs`
  attending that event per their reply, plus subscribers with no reply at all
  (walk-ins). Moving the event sends it again at the new time. Links to
  `/today`. If FCM accepts none of it, the next run tries again.
- **Sending.** Data-only messages (`title`, `body`, `link`, `tag`) via
  `sendEachForMulticast`, 500 tokens a batch, grouped by language and link.
  Tokens that come back `registration-token-not-registered` or
  `invalid-registration-token` are deleted. `invalid-argument` never deletes
  one: FCM says it about a malformed message too, so it's logged as our mistake
  and counted as `rejected`. Tokens are never logged; `notificationLog` holds
  counts only.
- **Tapping.** The link only ever opens this site; anything else opens the home
  page. A tap reuses a tab already on `/`, `/today`, `/schedule` or `/polls`,
  and otherwise opens a new one, so it never replaces a half-filled form.

## Testing locally

- **Unit and emulator tests.** `npx vitest run tests/unit/push.test.ts`;
  `tests/functions/push.test.ts` and the `push notification collections` block
  in `tests/rules/firestore.test.ts` need the emulators. The emulator has no
  FCM: the senders take a `PushTransport`, the tests pass a recording one, and
  under the Functions emulator `FakePushTransport` writes to `_fakePushOutbox`
  (token *tags*, not tokens). Tokens starting `dead-` fail like stale FCM tokens
  and are pruned; ones starting `bad-` fail like a refused message and are kept.
- **Seeing the UI.** Put any non-empty `NEXT_PUBLIC_FIREBASE_VAPID_KEY` in
  `.env.local` and restart `next dev`: the card and bell appear. "Turn on"
  can't finish against the `demo-` project, since getting an FCM token needs a
  real project.
- **A real push end to end.** Point `.env.local` at the staging project
  (`rsvp-staging-arb`) with its real VAPID key and run `next dev`. On opt-in the
  app registers `/sw.js?push-only=1`: in `next dev` `ServiceWorkerRegister`
  registers nothing, and the push-only worker has no fetch handler, so Fast
  Refresh keeps working. In production `/sw.js` is already registered and the
  same worker receives the push. Send a data message to the token from the
  Admin SDK, or close a poll on staging. Unregister the worker in DevTools →
  Application when you're done.

## Photos of you (not built)

`prefs.photos` is stored (always `false`, no toggle) so the third notification
needs no migration. Selfies are never stored, so sending it means first
deciding to remember which indexed faces belong to which guest. That is a
privacy decision the owner hasn't made. Once it is made, the sender is: resolve
the matching uids, load their subscriptions with `prefs.photos`, and call
`sendToSubscribers(...)` with a `notificationLog` key per (uid, photo batch).
Then show the third toggle in `PushBell` and add `photos` to the card copy.
None of the face logic belongs in `notifications.ts`.
