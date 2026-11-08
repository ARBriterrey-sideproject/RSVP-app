# Stage 2 — Post-Launch Guest Experience: Status & Plan

**Status:** Living document — reflects the repo as of 8 November 2026
**App:** Shorelines (the Amruta & Shubham wedding RSVP PWA), live at `amrutashubham.com`
**Wedding:** 28–30 December 2026, OTDC Panthanivas, Gopalpur-on-Sea — 50 days out

---

## 1. What "Stage 2" means

| | Stage 1 | Stage 2 |
|---|---|---|
| **Goal** | Get the invite and RSVP live and trustworthy | Make the app *useful to guests* once they've replied, and harden what real traffic exposed |
| **Scope** | Landing, RSVP flow, phone-OTP identity, family QR, private events, staff dashboard (12 panels), runtime overlay, Today phase-flip, chat / memories / polls / song requests / photo albums, PWA, 4 languages | Couple feedback fixes, RSVP hardening, and the "Additional Features" spec: event information, places to visit, Today-page cleanup, calendar export |
| **State** | Shipped | **Partly shipped — see below** |

Stage 2 is driven by two sources:

1. **The couple's feedback rounds** (`shorelines/docs/client inputs.md`) — mostly small, shipped quickly.
2. **The additional-features spec** (`shorelines/docs/additional features.md`) — larger, planned in three tracks on 2026-09-07 (`docs/superpowers/plans/`), **not yet built**.

> **Not part of Stage 2:** RSVP Studio — the multi-tenant platform described in
> [`RSVP_Studio_Architecture_v2.md`](RSVP_Studio_Architecture_v2.md). That is a separate product direction that
> starts *after* this wedding. Nothing here should be generalised for it ahead of time.

---

## 2. Status at a glance

| Feature | Status | Where |
|---|---|---|
| Couple's feedback round 1 (pickup/room block removed, engagement added, train no. removed, Maps links) | ✅ Shipped | `68af578` |
| Replied guests skip the invitation → `/today` | ✅ Shipped | `438b3c9` |
| `/today` available year-round (`UpcomingScreen`) | ✅ Shipped | `c834973` |
| Engagement translated (hi/kn/or) | ✅ Shipped | `44e2e68` |
| Guest can withdraw their own RSVP | ✅ Shipped | `8a29eba` |
| Venue consolidated to OTDC Panthanivas (one venue card) | ✅ Shipped | `fb404ac`, `f833b9c` |
| RSVP deadline → 15 October | ✅ Shipped | `bfdb5da` |
| Per-member phone numbers on the party step | 🟡 Built, **uncommitted** | working tree |
| Phone-OTP failure handling (reCAPTCHA / in-app-browser guidance, support codes) | 🟡 Built, **uncommitted** | working tree |
| Replies panel: per-person breakdown + search by any member's name | 🟡 Built, **uncommitted** | working tree |
| **Track A** — Today (pre-wedding) cleanup + Leave-a-message morph surface | ⬜ Planned, not started | plan A |
| **Track B** — Event information popovers (landing + schedule) | ⬜ Planned, not started — copy approved | plan B |
| **Track C** — `/places` (places to visit nearby) | ⬜ Planned, not started — **blocked on content** | plan C |
| **Schedule → add-to-calendar** | ⬜ Spec'd in one line, **no plan written** | — |

Verified on 8 Nov 2026: `npm run lint` clean (one pre-existing `<img>` warning in `PhotoAlbumsPanel`), and `tsc --noEmit` passes for both the app and `functions/`. **The Vitest rules/functions suites and the Playwright golden path have not been re-run** against the uncommitted changes.

---

## 3. Shipped and committed

Mostly small, and each is recorded in git; the ones worth knowing about because they change behaviour:

- **Returning guests.** After a guest replies, the client writes a tier letter into a `shorelines_replied` cookie; `/` reads it and redirects to `/today`. It is not a credential. `?invite=1` and `?asOf=` suppress it. (Locked design — see `CLAUDE.md`.)
- **Withdrawal.** A guest can withdraw their own RSVP from the done screen. The commit touches only `RsvpFlow`, `StepDone` and the four message catalogues — no functions change.
- **One venue.** All six events are at OTDC Panthanivas. The landing's Travel & stay section shows a single ceremony-venue card. Each event carries both `mapsQuery` and `mapsCid`; `mapsUrl` prefers the CID so "Get directions" lands on the listing rather than a results page.
- **Pickup / room block off.** Switched off at config (`LOGISTICS.shuttle.available`, `LOGISTICS.stay.available`), not deleted.

---

## 4. Built but not committed

Twelve modified files in the working tree. They hang together as one change — "make phone verification fail gracefully, and capture who is actually coming":

### 4.1 Per-member phone numbers
- `PartyMember` gains an optional `phone` ([types.ts](../shorelines/src/components/rsvp/types.ts)); `StepParty` shows a "Phone (optional)" field under each *additional* member (the lead already has the contact field).
- `submitRsvp` validates each with the existing `optionalPhone` (E.164) and stores it on the party member. It is **never mirrored into `invites/{shareCode}`** — the mirror still maps `({ name, ageGroup })` only, and the comment now says so.
- `RsvpRecord.party[]` in [rsvps.ts](../shorelines/src/lib/firebase/rsvps.ts) carries `phone: string | null`.
- **Old replies have no `phone` on their party members.** `hydrateParty` defaults it to `""`; the dashboard treats absent as nothing to show. Nothing needs migrating.

### 4.2 OTP failure handling ([StepPhone.tsx](../shorelines/src/components/rsvp/steps/StepPhone.tsx))
- Errors become `{ text, code? }`. reCAPTCHA failures (`auth/invalid-app-credential`, `missing-app-credential`, `captcha-check-failed`) now say *what to do* (open in Chrome/Safari, not inside WhatsApp) instead of "try again", which cannot work.
- Quota / provider-disabled (`auth/quota-exceeded`, `operation-not-allowed`) tell the guest it isn't their fault.
- Unexplained failures show the raw Firebase code ("Error code: …") so a guest can report something the couple can look up.
- A narrow `isInAppBrowser()` check shows a proactive hint before the guest hits the wall. It is deliberately conservative: a false positive is worse than a miss.
- Four new strings per catalogue (`browserHint`, `supportCode`, `errors.blocked`, `errors.unavailable`, plus `memberPhoneLabel`). `en` is updated, and hi/kn/or each have the same keys added.

### 4.3 Replies panel ([RepliesPanel.tsx](../shorelines/src/components/dashboard/RepliesPanel.tsx))
- Each reply expands to a per-person list: name, Veg / Non-veg, and — for staff with `viewContactDetails` — the member's phone.
- The filter now searches **every** party member's name, not just the lead's. (`leadName` is no longer used by the filter.)

### 4.4 One change that is *not* part of this and shouldn't ship with it
`shorelines/firebase.json` moves the Firestore emulator from **8080 → 8090**. That's a local-machine fix. `CLAUDE.md` and every emulator curl in it say 8080. Either revert it, or commit it deliberately and update `CLAUDE.md`, `functions` tests and the e2e config together.

### 4.5 Shipping order (important)
A push to `main` goes straight to guests via Vercel; the callables go separately via `firebase deploy`. For this change:

1. `cd functions && npm run build`, then `firebase deploy --only functions` — the callable must accept per-member `phone` **first**.
2. Then push to `main`. Old clients keep working against the new callable (the field is optional); a new client against the *old* callable would have its member phones silently dropped.

---

## 5. Not started

### 5.1 Track A — Today (pre-wedding) cleanup
Plan: [`2026-09-07-track-a-today-screen-cleanup.md`](superpowers/plans/2026-09-07-track-a-today-screen-cleanup.md). Touches `UpcomingScreen.tsx` only.

- Remove "Your days with us" (duplicates `/schedule`) and the redundant "View schedule" link.
- Promote "Leave a message" to just under the countdown, as a morph surface.
- Give "Getting there" the landing's photo-card treatment (lift `LocationCard` out of `InviteLanding` into a shared component).
- **Gotcha:** the Playwright golden path counts `data-testid="upcoming-event"` rows to prove a declined event dropped out. Removing the rows means updating that spec in the same change.

### 5.2 Track B — Event information
Plan: [`…track-b-event-information.md`](superpowers/plans/2026-09-07-track-b-event-information.md).

- Every event card opens: a concise line + image on the landing, the full briefing (what it is / what to wear / what to expect) on `/schedule`.
- Copy is **approved and verbatim** in `additional features.md`. English lives in `wedding.config.ts` behind a new `EventInfo` type; hi/kn/or override through the catalogue, falling back to English. **Not** in the runtime overlay — a typed string has no translation.
- Landing gets a **third** client island (the invariant was "two"). This is a documented, deliberate exception: a leaf wrapping one card.
- **Open item:** the ritual list under the Wedding is written from general Hindu convention. Odia customs may differ — the couple or priest must read it before it ships.
- **Open item:** no per-event images exist. The `image` field is optional and nothing may render a missing path.

### 5.3 Track C — Places to visit
Plan: [`…track-c-places-to-visit.md`](superpowers/plans/2026-09-07-track-c-places-to-visit.md).

- New `/places` route; entry cards from the landing's Travel & stay block, the foot of the schedule, and the Today screen.
- **Blocked on the couple / on you:**
  1. The Konark link (`share.google/…`) wouldn't resolve from the build network — the copy now says it *is* the Sun Temple, but a `maps.app.goo.gl` link or place ID is still needed.
  2. Place descriptions are an **unreviewed draft** — Track B's copy went through review rounds; this has had none.
  3. **No distances yet**, deliberately: read each off Google Maps *from OTDC Panthanivas*, once. Konark may be an overnight, not a day trip.
- Store the resolved address (`mapsQuery`) and numeric id (`mapsCid`) — never a shortened link.

### 5.4 Schedule → calendar events
Spec'd as a single line ("convert schedule into calendar events to directly add to a user's calendar"); **no plan exists**. Proposed shape, for a decision:

- Generate `.ics` (RFC 5545) client-side from `EVENTS` + `SCHEDULE_ITEMS`, **from the merged runtime overlay**, so a rescheduled Mehendi exports the new time. An export of compiled-in times would go stale the moment the couple edits `config/live`.
- Use the real IANA zone (`Asia/Kolkata`, no DST) rather than floating times.
- Offer "add this event" per card and "add all my events" scoped to the guest's `perEventAttendance`.
- Caveat to design around: a calendar entry **does not update** when times change afterwards. Say so in the UI, or include a stable `UID` and `SEQUENCE` so a re-download replaces rather than duplicates.

---

## 6. Risks and loose ends

1. **The RSVP deadline has passed.** `rsvpDeadline` is `2026-10-15` and today is 8 November. Check what the app does for a guest arriving now (the soft-deadline copy "you can change this until {date}" included) and whether the couple want it extended or turned into "contact the couple". `CLAUDE.md` still calls the deadline `2026-10-01` — stale.
2. **Fifty days to the wedding.** Tracks A–C and the calendar export compete with the live-day features (chat, photos, polls, song requests), which have had little real-device testing. If time is short, protect the live-day path first.
3. **Untracked `shorelines/images/`** contains personal photos (including a `.avif` resort image the landing deliberately dropped). Decide what, if anything, is committed — and compress before it ships; the JPEGs are 0.7–4.5 MB each.
4. **Odia dates on real devices.** Still unchecked outside Playwright's Chromium (see `CLAUDE.md`). Any new date/time UI — the calendar export in particular — should be verified on an actual Android and iOS browser.
5. **Doc drift.** `CLAUDE.md` should be refreshed after the uncommitted work lands (per-member phone, OTP error handling, emulator port). `OWED.md` (the couple/owner-only to-do list) should be re-read against what has since shipped.

---

## 7. Suggested order

1. **Commit the §4 work** (minus `firebase.json`), re-run `npm run test:emulators` and `npm run test:e2e`, deploy functions, then push.
2. **Settle the deadline question** (§6.1) — it affects what guests see today.
3. **Track B** — copy is approved, no external blockers except the ritual caveat; highest guest value.
4. **Track A** — small, single file, can ride along with B (shared popover/morph primitives).
5. **Calendar export** — write the plan, then build; do it after B so event info and calendar entries share descriptions.
6. **Track C** — last, because it can't start until the couple supply the Konark link, approve copy, and distances are measured.

---

*Related:* [`Tech_Stack.md`](../Tech_Stack.md) · [`Roles_and_Access.md`](../Roles_and_Access.md) · [`Core_and_Studio.md`](../Core_and_Studio.md) · [`OWED.md`](../OWED.md) · [`shorelines/docs/additional features.md`](../shorelines/docs/additional%20features.md)
