# Stage 2: Post-Launch Guest Experience, Status and Plan

**Status:** living document, current as of 19 December 2026.
**App:** Shorelines, the Amruta & Shubham wedding RSVP PWA. It is live at `amrutashubham.com`.
**Wedding:** 28–30 December 2026, OTDC Panthanivas, Gopalpur-on-Sea. That is 9 days away (the Engagement starts Mon 28 Dec, 17:00 IST).
**Plans:** [`2026-12-19-pre-wedding-master-plan.md`](superpowers/plans/2026-12-19-pre-wedding-master-plan.md) sets the order of work. [`2026-12-19-gallery-rollout.md`](superpowers/plans/2026-12-19-gallery-rollout.md) covers the photo gallery. This page is the status; those two are the how.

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

In plain words: a *branch* is a separate copy of the code that one change is built on. *Callables* are the app's server-side functions. The *client* is everything guests see on their phones. A change that touches only the client needs no functions deploy.

---

## 2. Status at a glance

| Feature | Status | Owner |
|---|---|---|
| Couple's feedback round 1, replied guests skip to `/today`, `/today` year-round, withdraw an RSVP, one venue | ✅ Shipped | us |
| Hide individual events from the dashboard; RSVP deadline removed; the Mehendi hidden by default | ✅ Shipped (PR #8/#9) | us |
| Landing redesign ("see colours" dress-code swatches, no curtain, no muhurat time) | ✅ Shipped (PR #8/#9) | us |
| **Remote guests**: decline screen, ceremony live-stream button, chat for remote guests | ✅ Shipped, live on production (`f7951ac`) | us |
| **Clearer OTP error messages** (client only) | 🟡 Committed in `218268e`; to be re-cut onto `feat/otp-clearer-errors` and shipped | us |
| Per-member phone numbers | Dropped 19 Dec; we rely on on-spot registration at the venue | us |
| Replies panel per-person breakdown | Dropped 19 Dec | us |
| RSVP phone check moved to the end of the form | Dropped 19 Dec; the check stays at the front, as on production | us |
| **Track A** (Today cleanup) + **Track B** (event information) | 🔨 Built on `feat/tracks-ab-merge`; 3 conflicts with production to fix, then ship through `preview` | us |
| Add to calendar | Skipped for this wedding | us |
| **Track C**: `/places` | ⬜ Not started; no longer blocked, we research the places and build it after A and B | us |
| Sangeet song requests, DJ page, chat upgrades | 🟡 Built on unmerged branches; visual check from three viewpoints before shipping | teammate |
| **Photo gallery and "find my photos"** | 🟡 Built on five unmerged branches; all of it is required; shipped one stage at a time | Andhan (see 6) |

Key: ✅ shipped · 🔨 built or being built · 🟡 committed on a branch, not yet shipped · ⬜ not started. Rows with no symbol were decided against on 19 December.

---

## 3. RSVP changes

### 3.1 Dropped (decided 19 December)
- **Per-member phone numbers.** The team will rely on on-spot registrations at the venue. The code sits in `218268e`, but that part will not ship.
- **Replies panel per-person breakdown.** Same commit, also dropped.
- **Phone check at the end of the form** (branch `feat/rsvp-phone-last`). Phone verification stays at the front, as on production. Do not merge that branch.

### 3.2 Clearer OTP error messages (kept, ships next)
- When the phone check fails, `StepPhone` now gives plain instructions and a short support code. This covers the reCAPTCHA check (the "are you a robot" step), quota limits and unknown failures. A cautious hint comes first for guests opening the link inside WhatsApp or Instagram: open it in Chrome or Safari instead.
- **Client only.** It touches `StepPhone.tsx` and the four message catalogues (`messages/en.json`, `hi.json`, `kn.json`, `or.json`). No functions deploy.
- **Plan:** a new branch `feat/otp-clearer-errors` off `origin/production`, taking only those files from `218268e`, with a fresh commit message. Leave out the one `memberPhoneLabel` string in each catalogue, and everything in the functions, the Replies panel and the party step. Then PR into `preview`, then `production`.
- Do not merge `218268e` whole. It also carries the dropped features.

---

## 4. Tracks A, B and C

### 4.1 Tracks A and B (built, to be merged onto current production)

Branch `feat/tracks-ab-merge` (14 commits, based on the 1 December production) carries both. It exists only on the local machine for now.

- **A:**
  - Today drops the events list that duplicates `/schedule`.
  - "Leave a message" moves under the countdown as a morph surface.
  - Getting there becomes a photo location card.
- **B:**
  - Each event opens a briefing: a concise popover on the landing and a full sheet on `/schedule`.
  - Copy is approved. hi/kn/or override through the catalogue.
- **Why it conflicts:** production's dress-colour redesign (`DressColours`) landed after Track B branched. The clashes are in `InviteLanding.tsx`, `ScheduleScreen.tsx` and `UpcomingScreen.tsx`.
- **Fix:**
  1. Keep **both** `DressColours` and `EventInfoSheet`.
  2. Change `today.spec.ts` to expect five events, because the Mehendi is hidden by default.
  3. Update the "keep the island count at two" line in `CLAUDE.md`. Track B adds a third client island (a small interactive piece on an otherwise server-built page).
  4. Ship through `preview`.
- **Confirmed 19 December by the user:** the Wedding's ritual list against Odia custom.
- **Still open:** no per-event images exist yet. `image` is optional and nothing renders a missing path.

### 4.2 Track C: `/places` (places to visit nearby)
- No longer waiting on the couple's links. The brief on 19 December: search for places ourselves and build it for now, "touristy, off-grid, only the locals know".
- We research the places with web search and read every distance and drive time off Maps from OTDC Panthanivas. Nothing is guessed. The descriptions are a first draft for the couple to read.
- It lands **after** A and B, because all three change the landing, schedule and upcoming screens.
- Existing plan: [`2026-09-07-track-c-places-to-visit.md`](superpowers/plans/2026-09-07-track-c-places-to-visit.md). Its "blocked on the user" steps are replaced by the brief above.

---

## 5. Add to calendar

**Skipped for this wedding** (decided 19 December). Nothing here will ship.

---

## 6. On-day features (wedding weekend)

**Printed venue QR** — Keep [the permanent /join address, artwork and release checks](venue-qr/README.md) together. Both sides of every table tent use the same address.

| Feature | Scope | Status | Owner |
|---|---|---|---|
| **Photo library** | QR entry, guest uploads to shared albums handed to the couple, a per-event gallery, all images for guests, and facial recognition so a guest can find photos of themselves. | 🟡 Built, not shipped; see 6.2 | Built by Andhan (Vedha was assigned); face search on Amazon Rekognition |
| **Music recommender for the DJ** | Guests suggest songs; an API recognises and ranks them; the ranked list is shown to the DJ. | 🟡 Built (track matching, live queue, DJ page), not shipped; see 6.1 | Mallayya |
| **Live chat** | Anonymous and named modes. Interactive touches, like animated keywords in Instagram. Group room and concierge threads exist today. | ✅ Chat for remote guests is live. 🟡 Anonymous posts and animated keywords are built, not shipped; see 6.1 | Mallayya |
| **Live polls** | Predefined and event-defined polls. Review how polls display in the app. Notification pings to alert guests when a poll opens. | ✅ Polls page and dashboard panel are on production. 🟡 Small display edits sit on `feat/chat-anon-keywords`. ⬜ Notification pings not started | Malla (unverified) |
| **Live stream** | A landing button below RSVP: "If you aren't able to make it, we have a surprise". It opens a screen with the live stream, and the recording afterwards. Couple photos may follow, depending on how the photo gallery goes. | ✅ Live with remote guests: the `/live` page, a dashboard Livestream panel and a stream-day guide. The embed is still to be tested on a real Android and iPhone | us |

### 6.1 Songs, DJ and chat: the unmerged branch chain
Each branch below is ahead of `origin/production`. None is on production yet.

| Branch | Commits ahead | What it adds |
|---|---|---|
| `feat/sangeet-songs-venue-join` | 13 | Sangeet song requests with track matching, and the venue QR sign-in |
| `feat/song-queue-voting` | 7 | A live song queue guests can upvote, plus DJ controls |
| `feat/dj-lane-role` | 14 (tip `e44041d`) | The DJ staff role, the DJ page `/dashboard/dj`, the `setSongVote` and `setSongStatus` callables, and a couple-switchable toggle for DJ guest features |
| `feat/chat-anon-keywords` | 14 | Anonymous chat posts, animated keywords, guest sign-out |

- **Status:** built. Check it visually in dev mode from three viewpoints (guest, DJ, admin) before shipping. It adds callables, so **functions first, then merge.**
- **Check before shipping:** git shows `feat/dj-lane-role` and `feat/chat-anon-keywords` as two siblings off the same commit (`218dc5a`), not one on top of the other. Combining them conflicts in `functions/src/index.ts` and `package.json`.
- **Backed up (19 Dec):** commit `25d60a6` "DJ song requests are Sangeet-only" is pushed to `origin/feat/songs-sangeet-only`. It is not yet on any shipping branch.
- **Staff ranks:** the ladder is coordinator 2, couple 3, admin 4, with the DJ as a rank-0 lane. The ranks are duplicated in four places, and a change edits all four together.

### 6.2 Gallery: the largest remaining job
All of it is required for the wedding. It is five branches, each building on production and the one before. They are pushed **one stage at a time, with a check between stages**. Inside each stage the deploy order is: indexes (database lookup settings), then rules (who may read or write what), then functions (server code), then the client. The detail is in the [gallery rollout plan](superpowers/plans/2026-12-19-gallery-rollout.md).

| Stage | Branch | Commits ahead | What it adds |
|---|---|---|---|
| 1 | `feat/single-gallery` | 2 | One approval-first gallery for the whole wedding, replacing per-event albums |
| 2 | `feat/gallery-extras` | 7 | Credits, downloads, an activity log and analytics |
| 3 | `feat/camera-relay` | 8 | A relay agent on the venue laptop for the photographers' camera uploads, and a review queue |
| 4 | `feat/relay-review-v2` | 20 | The review screen and culling (sifting out poor shots), and the photographer staff role |
| 5 | `feat/face-search` | 29 | "Find my photos" with a selfie (Amazon Rekognition), a consent screen, and the staging Firebase project `rsvp-staging-arb` |

- Stages 2 and 3 were built side by side from the same base and are joined in stage 4, so their order is flexible. `feat/face-search` is also pushed to origin and carries all five stages.
- The hi/kn/or text on the find-my-photos screens was written by Claude and needs a native speaker's read, the consent paragraph above all.
- **Decided 19 Dec:** face search uses **Amazon Rekognition** (as built). Open: legal advice on children's faces under the DPDP Act before face search is switched on (G6 gate). If it is not obtained in time, face search stays off and the gallery ships without it.
- **Owners (19 Dec):** Andhan did the photos work; Malla was assigned DJ and chat, and Polls were added to Malla's scope and are probably not done. The visual check (master plan Task 4) establishes what exists and works.

### 6.3 Notes for the "us" items
- **Poll notifications:**
  - Use Web Push through Firebase Cloud Messaging.
  - On iOS this works only when the guest has installed the app to the home screen (iOS 16.4+), and only after they grant permission. Android Chrome works from the browser.
  - Plan an in-app banner as the fallback for everyone else.
- **Live stream:**
  - It is built as an unlisted YouTube embed. The link is a runtime value (`config/live`, edited from the dashboard), so it can be set or swapped on the day without a redeploy.
  - The recording afterwards reuses the same link.

---

## 7. Risks and loose ends

**22 December 2026 · Git snapshot.** This section supersedes the branch status above. The refs below are local observations without a fetch. Each row includes the preceding row's history. Uncommitted edits are excluded.

| Ref | Tip | What Git shows |
|---|---|---|
| `origin/production` | `f7951ac` | PR #19 includes the remote guest work (`a65d404`), including chat and livestream support. The preview additions below are absent. |
| `origin/preview` | `411cf13` | Adds clearer OTP errors (`711a4d3`), Tracks A and B for location and event information (`7752c6f`), and the terms page, acceptance callable and rules (`411cf13`). The first acceptance waits for the server. |
| `origin/integration/all-features` | `fc56c1a` | Adds the gallery and face search (`bc2667e`), chat and polls (`6407f76`), DJ queue and Sangeet restriction (`53e2bdc`, `20c7982`), guest session and chat fixes (`c21e3e4`), face consent (`477aa16`), family onboarding (`5f5833f`) and push notifications (`fc56c1a`). |
| Local `integration/all-features` | `87bca69` | Seven commits ahead of the recorded remote integration tip, including documentation, desktop camera relay and revocable photographer keys (`c92f0ec`). |

**Differences to check before release**

- The verified-session and chat composer fixes (`5faaba8`, `e2e7b26`) are absent from both preview and production.
- Integration's photo onboarding (`a50fb7b`) opens the picker in the acceptance click. If the server write fails, a local tick can still unlock uploads and a later visit can retry the write.
- Integration tests expect repeat votes to succeed without increasing the count and non-Sangeet requests to return `INVALID_ARGUMENT`. The gallery analytics callable and tests allow couple rank and above. These differ from the 19 December plans.
- Integration's preview mode (`260a203`) enables guest features on screen independently of Firebase settings. A visible control alone cannot confirm server readiness.

**Unverified outside Git.** Current remote tips, deployed client and backend versions, rules and index readiness, resource locations, bucket CORS, secret configuration, venue and real-device testing, ownership, legal review and release approval remain unverified.

---

*Related:* [`Tech_Stack.md`](../Tech_Stack.md) · [`Roles_and_Access.md`](../Roles_and_Access.md) · [`Core_and_Studio.md`](../Core_and_Studio.md) · [`shorelines/docs/additional features.md`](../shorelines/docs/additional%20features.md)
