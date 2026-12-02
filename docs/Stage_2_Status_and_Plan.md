# Stage 2: Post-Launch Guest Experience, Status and Plan

**Status:** living document, current as of 2 December 2026.
**App:** Shorelines, the Amruta & Shubham wedding RSVP PWA. It is live at `amrutashubham.com`.
**Wedding:** 28–30 December 2026, OTDC Panthanivas, Gopalpur-on-Sea. That is 26 days away.

---

## 1. What "Stage 2" means

| | Stage 1 | Stage 2 |
|---|---|---|
| **Goal** | Get the invite and RSVP live and trustworthy. | Make the app useful to guests after they reply, fix what real traffic exposed, and get the on-day features ready for the wedding weekend. |
| **State** | Shipped. | In progress; see below. |

> **Not part of Stage 2:** RSVP Studio, the multi-tenant platform described in
> [`RSVP_Studio_Architecture_v2.md`](RSVP_Studio_Architecture_v2.md). It is a separate product that starts after this wedding.

### How code reaches guests

1. A feature branch merges into `preview`.
2. `preview` merges into `production`. A CI guard blocks any merge into `production` that doesn't come from `preview`.
3. Vercel deploys `production` to `amrutashubham.com`.

`main` tracks `production` and holds the docs. Callables ship separately with `firebase deploy --only functions --project prod`. When a change touches both the client and the functions, **deploy the functions first, then merge.**

---

## 2. Status at a glance

| Feature | Status | Owner |
|---|---|---|
| Couple's feedback round 1, replied guests skip to `/today`, `/today` year-round, withdraw an RSVP, one venue | ✅ Shipped | us |
| Hide individual events from the dashboard; RSVP deadline removed; the Mehendi hidden by default | ✅ Shipped (PR #8/#9) | us |
| Landing redesign ("see colours" dress-code swatches, no curtain, no muhurat time) | ✅ Shipped (PR #8/#9) | us |
| Per-member phone numbers, clearer OTP errors, Replies panel per-person breakdown | 🟡 Committed (`218268e`), being integrated | us |
| **RSVP: phone verification moves to the end of the form** | 🔨 In progress | us |
| **Track A** (Today cleanup) + **Track B** (event information) | 🔨 Built; being merged onto `production` | us |
| **Add to calendar** | 🔨 In progress | us |
| **Track C**: `/places` | ⬜ Blocked on content | us |
| Sangeet song requests, venue QR `/join`, Google sign-in for chat | 🟡 Branch `feat/sangeet-songs-venue-join`, being worked on | teammate |

---

## 3. RSVP changes in flight

### 3.1 Per-member phones, OTP errors, Replies panel (`218268e`)
- `PartyMember` gets an optional `phone`. It is validated as E.164 by `submitRsvp`. It is **never mirrored into `invites/{shareCode}`.**
- `StepPhone` turns reCAPTCHA, quota and unknown failures into instructions plus a support code. A conservative `isInAppBrowser()` hint appears first.
- The Replies panel expands each party per person and searches every member's name.
- **Deploy the functions before the client.** An old callable would silently drop the member phones.

### 3.2 Phone verification at the end (decided 2 Dec)
- The wizard opens on the guest's choices. Phone OTP becomes the **last** step, just before submit.
- RSVP **stays phone-only.** Google sign-in is for the venue `/join` and chat only. One number is still one reply.
- **Returning guests:**
  - Step 1 carries an "Already replied? Sign in to see your reply" link. It verifies up front and opens the saved reply.
  - If a guest verifies at the end and that number already has a reply, they are asked "You already replied. Replace it with this one?" before anything is written.
- The form state must survive the OTP step. It all lives in `RsvpFlow`, so nothing about the flow unmounts it.

---

## 4. Tracks A and B (built, being merged)

Branch `feat/track-b-event-information` contains Track A, so one merge carries both. They were built against September's `production`; the merge conflicts are in `InviteLanding`, `wedding.config.ts`, `weddingCopy.ts` and `today.spec.ts`.

- **A:**
  - Today drops the events list that duplicates `/schedule`.
  - "Leave a message" moves under the countdown as a morph surface.
  - Getting there becomes a photo location card.
- **B:**
  - Each event opens a briefing: a concise popover on the landing and a full sheet on `/schedule`.
  - Copy is approved. hi/kn/or override through the catalogue.
- **Still open from B's plan:**
  - The Wedding's ritual list is written from general Hindu convention; the couple or priest should confirm it against Odia custom.
  - No per-event images exist yet. `image` is optional and nothing renders a missing path.
  - Track B adds the landing's third client island, as a documented exception.

---

## 5. Add to calendar

- Built client-side from the **merged runtime overlay**, so a moved ceremony exports its new time.
- Times use `Asia/Kolkata`.
- Each event offers Google Calendar and `.ics`.
- A stable `UID` per event means a re-download replaces the entry rather than duplicating it.
- Hidden events are excluded, because they're already filtered out of the overlay.

---

## 6. On-day features (wedding weekend)

| Feature | Scope | Owner |
|---|---|---|
| **Photo library** | QR entry, guest uploads to shared albums handed to the couple, a per-event gallery, all images for guests, and facial recognition so a guest can find photos of themselves. | Vedha, with fotoowl.ai |
| **Music recommender for the DJ** | Guests suggest songs; an API recognises and ranks them; the ranked list is shown to the DJ. | Mallayya |
| **Live chat** | Anonymous and named modes. Interactive touches, like animated keywords in Instagram. Group room and concierge threads exist today. | Mallayya |
| **Live polls** | Predefined and event-defined polls. Review how polls display in the app. Notification pings to alert guests when a poll opens. | us |
| **Live stream** | A landing button below RSVP: "If you aren't able to make it, we have a surprise". It opens a screen with the live stream, and the recording afterwards. Couple photos may follow, depending on how the photo gallery goes. | us |

**Notes for the "us" items:**
- **Poll notifications:**
  - Use Web Push through Firebase Cloud Messaging.
  - On iOS this works only when the guest has installed the app to the home screen (iOS 16.4+), and only after they grant permission. Android Chrome works from the browser.
  - Plan an in-app banner as the fallback for everyone else.
- **Live stream:**
  - The host is not decided yet.
  - The stream URL should be a runtime value (`config/live`, dashboard-editable), not compiled in, so it can be set or swapped on the day without a redeploy.

---

## 7. Risks and loose ends

1. **26 days to go.** Protect the live-day path (chat, photos, polls, song requests, live stream) over nice-to-haves. Each needs a real-device test before the weekend.
2. **Odia dates on real devices.** They are still unchecked outside Playwright's Chromium. Calendar export adds more date output; check it on a real Android and iOS browser.
3. **Untracked `shorelines/images/`.** It holds personal photos, some 0.7–4.5 MB. Decide what gets committed, and compress it first.
4. **`shorelines/firebase.json`.** The emulator port change (8080 → 8090) in the main checkout is local-only. Never ship it.

---

*Related:* [`Tech_Stack.md`](../Tech_Stack.md) · [`Roles_and_Access.md`](../Roles_and_Access.md) · [`Core_and_Studio.md`](../Core_and_Studio.md) · [`shorelines/docs/additional features.md`](../shorelines/docs/additional%20features.md)
