# Pre-Wedding Master Plan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Get everything the couple needs for 28–30 Dec 2026 onto production in a safe order, in the nine days left, without a half-merged branch on the live link.

**Architecture:** Every item ships as its own small branch off `origin/production`, goes through `preview`, and reaches guests only by a `preview` → `production` merge the user approves. Client-only work (OTP messages, Tracks A+B, `/places`) goes first because it needs no functions deploy. The song/DJ/chat chain goes next because it renumbers the staff-role ladder, which the gallery then builds on. The gallery has its own plan: [2026-12-19-gallery-rollout.md](2026-12-19-gallery-rollout.md).

**Tech Stack:** Next.js 16 + React 19 + Tailwind v4, Firebase (Auth, Firestore, Storage, Functions in `asia-south1`, App Check), next-intl (en/hi/kn/or), Playwright, Vitest, Firebase emulators (`demo-shorelines`).

**Spec:** [docs/Stage_2_Status_and_Plan.md](../../Stage_2_Status_and_Plan.md) (status, being rewritten alongside this plan), the user's 19 Dec answers (table below), and `CLAUDE.md` (repo root; local only, not tracked in git) for the locked architecture.

## Decisions already made (user, 19 Dec)

| Item | Decision |
|---|---|
| Per-member phone numbers | **Dropped** — on-spot registration covers it |
| Clearer OTP messages | **Ship**, client-only |
| Per-person breakdown in Replies | **Dropped** |
| Phone check moved to the end (`feat/rsvp-phone-last`) | **Dropped** |
| Tracks A and B | Assess; fix if needed; commit |
| DJ / song request / chat / polls | Check visually from guest, DJ and admin viewpoints in dev |
| Gallery | Verify everything; push one stage at a time (own plan) |
| Add to calendar | **Skipped** for this wedding |
| Track C `/places` | Claude researches the places: touristy, off-grid, only-locals-know |
| Odia dates on a real device; ritual list vs Odia custom | **Confirmed** by the user |
| Status doc | Update (delegated, in progress) |

## Decisions since (user, 19 Dec, later)

| # | Question | Outcome |
|---|---|---|
| D1 | Rekognition vs fotoowl.ai | **Rekognition.** Unblocks G6 on D1 (still gated on D3). |
| D2 | Task owners | The user built the photos work (Vedha was assigned it); Malla was assigned DJ and chat, and the user added **Polls** to Malla's scope, which is probably not done. Task 4 checks what exists and works; defects get fixed in Task 5. |
| D3 | DPDP Act advice on children's faces before face search is switched on | **Open.** Steps in the gallery plan's G6 gate. If counsel is not reachable in time, G6 does not ship and the gallery runs without face search. |
| D4 | Does `chat-anon-keywords` (`5ed2344`) ship? | **Ask the user after Task 4's visual check.** Not decided by the controller. |
| Ranking | Who can do what | Per the user's artifact "Who can do what" (11 Dec): coordinator 2, couple 3, admin 4; photographer and DJ are rank-0 lanes. |
| Backup | `25d60a6` | Pushed to `origin/feat/songs-sangeet-only` (Task 0 done). |
| Execution | How | Subagent-driven. Pushes, merges and deploys beyond Task 0 still need explicit approval. |

## Global Constraints

- **No deploy, no merge to `preview`/`production`, no push without the user's explicit approval.** Order when approved: feature branch → `preview` → `production`. Only `preview` may merge into `production` (CI guard). Vercel deploys `production`; check live state with `git merge-base --is-ancestor <sha> origin/production`.
- **Functions, rules and indexes deploy before the client merge** (`firebase deploy --only firestore:indexes,firestore:rules,storage,functions --project prod`; indexes first and wait until built). A client that calls a callable not yet deployed 404s.
- **Never commit:** the `shorelines/firebase.json` Firestore-port change (8080→8090), `shorelines/images/`, `image set/`, `graphify-out/`, `.claude/`, `docs/color references/`.
- **No attribution lines** (no `Co-Authored-By`) in any commit message or PR body. Commit `218268e` carries one, so it is never cherry-picked with its message.
- Secrets (`RELAY_TOKEN`, Rekognition keys, weather key) live in Secret Manager via `firebase functions:secrets:set`; never in client code, `.env*` that is tracked, or git.
- The dashboard stays English-only. Guest strings exist in en, hi, kn, or; editing `messages/*.json` needs a dev-server restart.
- Keep the `demo-` project prefix for all local work. Local runs use `npm run dev` + `firebase emulators:start` + `cd functions && npm run build:watch`.
- Staff ranks are duplicated in `src/lib/auth/roles.ts`, `functions/src/index.ts` and both `.rules` files; any change edits all four in one commit.
- Dropped and skipped items (per-member phones, phone-last, per-person Replies, add-to-calendar) are not rebuilt or smuggled into another branch.
- Use `${b}:path` (not `$b:path`) when interpolating git refs in zsh.

## Review Focus

1. **In-app-browser guest on the OTP step** (WhatsApp/Instagram webview): sees the "open in Chrome or Safari" hint, and a `captcha-check-failed` shows the blocked message with its error code rather than a generic failure. Pinned in Task 2.
2. **Hidden Mehendi** (hidden by default): Track B's info sheet, the schedule and the e2e event count must not assume six events. Pinned in Task 3.
3. **A non-staff guest opening `/dashboard/dj`** gets the no-access screen, not the queue; and after the rank renumber a DJ account reads no guest data. Pinned in Task 5.
4. **Client merged before its callables exist** (`setSongVote`, `setSongStatus` 404 on live guests). Pinned in Task 5's deploy gate.
5. **A `/places` entry with no `mapsCid`**, a shortened `maps.app.goo.gl` link, or an unverified distance never reaches guests. Pinned in Task 7.

---

## File map

- Plans: `docs/superpowers/plans/` (this file, the gallery plan, the older `2026-09-07-track-*.md` which Tasks 3 and 7 reuse).
- OTP: `shorelines/src/components/rsvp/steps/StepPhone.tsx`, `shorelines/messages/{en,hi,kn,or}.json`, new `shorelines/tests/e2e/otp.spec.ts`.
- Tracks A/B: branch `feat/tracks-ab-merge`; conflicts in `InviteLanding.tsx`, `ScheduleScreen.tsx`, `UpcomingScreen.tsx`; `tests/e2e/today.spec.ts`; `CLAUDE.md`.
- Song/DJ/chat: branches in the table under Task 5; `functions/src/index.ts`, both rules files, `roles.ts`, `SongRequestsPanel.tsx`, `TodayScreen.tsx`.
- Places: `shorelines/src/content/{schema,wedding.config,wedding,weddingCopy}.ts`, `src/app/places/page.tsx`, `src/components/places/*`.

---

### Task 0: Back up the local-only commit

`25d60a6` ("feat(songs): DJ song requests are Sangeet-only") exists only on local `feat/remote-guests` in the worktree `../rsvp-remote-guests`. One disk failure loses it.

**Files:** none changed.

**Interfaces:**
- Produces: `origin/feat/songs-sangeet-only` containing `25d60a6`, which Task 5 re-applies.

- [ ] **Step 1: Ask the user to approve pushing** `25d60a6` to a new remote branch `feat/songs-sangeet-only` (nothing else; no PR).
- [ ] **Step 2: Push** `git push origin 25d60a6:refs/heads/feat/songs-sangeet-only`.
- [ ] **Step 3: Verify** `git ls-remote origin refs/heads/feat/songs-sangeet-only` prints `25d60a6…`.

### Task 1: Land the status doc and these plans

**Files:**
- Modify: `docs/Stage_2_Status_and_Plan.md` (rewritten by the delegated agent; working tree only)
- Create: this plan and the gallery plan (working tree only)

**Interfaces:**
- Consumes: working-tree files from the status-doc agent.
- Produces: branch `docs/stage2-status-and-plans` off `origin/main`.

- [ ] **Step 1: Review the rewritten status doc** and update it for D1 (Rekognition, drop the fotoowl.ai mentions), D2 (owners as above; Polls unverified), the rank model and Task 0 done — line count 130–175, relative links to both plans, every claim traceable to this plan's tables, no per-member-phone or calendar work listed as pending.
- [ ] **Step 2: Create a worktree** `git worktree add ../rsvp-docs -b docs/stage2-status-and-plans origin/main`, copy the three files in. Do not commit on `wip/rsvp-flow-updates` (it carries the dropped per-member-phone work).
- [ ] **Step 3: Commit** `docs: stage 2 status (19 Dec) and pre-wedding plans`, no trailer. Push and open a PR into `main` only after the user approves.

### Task 2: Clearer OTP messages (client-only)

**Files:**
- Modify: `shorelines/src/components/rsvp/steps/StepPhone.tsx`, `shorelines/messages/{en,hi,kn,or}.json`
- Create: `shorelines/tests/e2e/otp.spec.ts`

**Interfaces:**
- Consumes: `verifyPhone`, `freshPhone`, `AUTH_EMULATOR` from `tests/e2e/helpers.ts`.
- Produces: `rsvp.phone.errors.{blocked,unavailable}`, `rsvp.phone.{browserHint,supportCode}` in all four catalogues; `humanError(caught, t): { text: string; code?: string }` and `isInAppBrowser(): boolean` inside `StepPhone.tsx`. Nothing in functions or `RsvpFlow`.

- [ ] **Step 1: Branch** `git switch -c feat/otp-clearer-errors origin/production`.
- [ ] **Step 2: Apply the two kept parts of `218268e`** — `git cherry-pick -n 218268e`, then `git checkout origin/production -- shorelines/functions/src/index.ts shorelines/src/components/dashboard/RepliesPanel.tsx shorelines/src/components/rsvp/steps/StepParty.tsx shorelines/src/components/rsvp/RsvpFlow.tsx shorelines/src/components/rsvp/types.ts shorelines/src/lib/firebase/rsvps.ts`. If `messages/*.json` conflict (production drifted +308/−39), hand-apply the new `rsvp.phone` keys. Confirm `git diff --cached --stat` lists exactly `StepPhone.tsx` and the four catalogues.
- [ ] **Step 3: Write the failing e2e** `tests/e2e/otp.spec.ts`:
  - `blocked send shows the support code`: `page.route('**/accounts:sendVerificationCode*', r => r.fulfill({status:400, contentType:'application/json', body: JSON.stringify({error:{code:400,message:'CAPTCHA_CHECK_FAILED'}})}))`, open `/rsvp?tier=f`, fill `freshPhone()`, click "Send code"; expect role `alert` to contain the `errors.blocked` text and "Error code: auth/captcha-check-failed".
  - `in-app browser sees the hint` (`test.use({ userAgent: '… Instagram 300.0 …' })`): the `browserHint` text is visible before sending; with a normal UA it is absent.
  - `expired and wrong codes keep their own messages`: with the real emulator, enter `000000` → `errors.badCode`.
  - `hint renders in hi, kn, or` : for each locale cookie, the alert text is non-empty and not the English string.
- [ ] **Step 4: Run it to see it fail** — emulators up, `cd shorelines && npx playwright test tests/e2e/otp.spec.ts`. Expected: FAIL (hint and code missing) before Step 2's files are in; after Step 2 it should only fail on anything the cherry-pick missed.
- [ ] **Step 5: Fix anything the cherry-pick missed** (verify the key count per locale — the earlier summary said four, one note said five; the test in Step 3 decides) until all four tests pass. Run `npm run lint` and `npm run build`.
- [ ] **Step 6: Run the existing golden path** `npx playwright test tests/e2e/rsvp.spec.ts` — must still pass (phone-first flow unchanged).
- [ ] **Step 7: Commit** `feat(rsvp): clearer phone-verification errors and in-app-browser hint` (no trailer). Ask the user before opening a PR into `preview`.

### Task 3: Tracks A and B on top of today's production

Track B = event cultural briefing sheet; Track A = Today screen cleanup. `feat/tracks-ab-merge` is 14 commits on the 1 Dec production; a trial merge onto `origin/production` conflicts in three files because the dress-colour redesign landed after Track B branched.

**Files:**
- Modify: `shorelines/src/components/invite/InviteLanding.tsx`, `shorelines/src/components/schedule/ScheduleScreen.tsx`, `shorelines/src/components/today/UpcomingScreen.tsx`, `shorelines/tests/e2e/today.spec.ts`, `CLAUDE.md`

**Interfaces:**
- Consumes: `DressColours` (production), `EventInfoSheet` (Track B), `event.dressPalette`, `event.accent`.
- Produces: branch `feat/tracks-ab-on-production`; schedule rows render **both** the colour palette and the info sheet.

- [ ] **Step 1: Branch and merge** `git switch -c feat/tracks-ab-on-production origin/production && git merge feat/tracks-ab-merge`; expect conflicts in exactly the three files above.
- [ ] **Step 2: Failing test first.** In `today.spec.ts` change the events-count assertion to expect **five** events (Mehendi is hidden by default); add `schedule row keeps dress colours and the info button`: on `/schedule?tier=f`, the Haldi row shows both the "See colours" toggle and the info-sheet trigger; opening the sheet for each visible event shows its briefing text; with `?asOf=` inside the wedding window `/today` shows the photo location card and no events list.
- [ ] **Step 3: Resolve** by keeping both. In `ScheduleScreen`, render `<DressColours …/>` (with `onDark` in the dark variant) and `<EventInfoSheet event={event} label={infoLabel} />` (`tone="onDark"` in the dark variant). In `InviteLanding` and `UpcomingScreen` keep production's dress-colour block and Track B's `LocationCard`/info trigger.
- [ ] **Step 4: Update CLAUDE.md** — the "keep the island count at two" sentence now names the third island (the Track B info sheet) and why it is client-side.
- [ ] **Step 5: Verify** `npm run lint`, `npm run build`, `npx playwright test tests/e2e/today.spec.ts tests/e2e/rsvp.spec.ts`; then eyeball `/`, `/schedule`, `/today` in en and or at 390 px wide with the Playwright MCP.
- [ ] **Step 6: Commit** the merge (`merge: tracks A and B onto current production`), no trailer. Ask before PR into `preview`.

### Task 3b: Terms & conditions page + photos accept toggle

The couple asked for a `/terms` page and an "I accept the terms" toggle on `/photos` for this event. Built on a fresh worktree off `origin/production` (independent of Task 3), before gallery G6, which also edits `src/app/photos/page.tsx`. Terms text is a **draft** for the couple and counsel (D3); hi/kn/or need a native-speaker read.

**Files:**
- Create: `shorelines/src/app/terms/page.tsx` (server-rendered, `AppShell`-free or plain shell, tier-aware back link), `shorelines/src/lib/terms.ts` (`TERMS_VERSION = 1`, `termsStorageKey`), `shorelines/tests/rules/terms.test.ts`, `shorelines/tests/functions/terms.test.ts`, `shorelines/tests/e2e/terms.spec.ts`
- Modify: `shorelines/src/components/photos/PhotoUploadScreen.tsx`, `shorelines/functions/src/index.ts` (callable `acceptEventTerms`), `shorelines/firestore.rules` (`termsAcceptances/{uid}`), `shorelines/messages/{en,hi,kn,or}.json` (`terms.*`, `photos.terms*`), `shorelines/src/app/sitemap.ts`

**Interfaces:**
- Produces: callable `acceptEventTerms({version:number}) -> {ok:true}` (signed-in, anonymous allowed; rejects a version != `TERMS_VERSION`); doc `termsAcceptances/{uid}` = `{version, acceptedAt}`; rules: owner `get` only, no `list`, no client writes (admin included).
- Consumes: `signInAnonymously` session already used by `PhotoUploadScreen`; `ENFORCE_APP_CHECK`/`REGION` pattern of the other callables.

- [ ] **Step 1: Failing tests first.** Rules: owner can `get` own `termsAcceptances/{uid}`, cannot `get` another's, cannot `list`, cannot write (even couple/admin). Functions: `acceptEventTerms` writes `{version:1, acceptedAt}`; a second call is idempotent; version 99 is `invalid-argument`; unauthenticated is refused. E2E: on `/photos?tier=f&asOf=<inside window>` the "Choose a photo" control is disabled until the toggle is on; ticking it calls the callable and enables the input; reload keeps it ticked (localStorage + server doc); the terms link opens `/terms` in en and hi with no console errors.
- [ ] **Step 2: Implement** the callable, rule and `lib/terms.ts`. Keep `TERMS_VERSION` independent of the future `FACE_CONSENT_VERSION`.
- [ ] **Step 3: `/terms` page** with sections: uploading photos (only what you took or may share; nobody's private moments; the couple may use shared photos; you keep ownership and grant a licence; removal on request), gallery visibility and face search (points to the separate face-search consent; retention to a placeholder date, 29 Jan 2027, to be confirmed), children's images, phone-number privacy, conduct in chat/memories, contact route. All strings via `next-intl` in four locales.
- [ ] **Step 4: Toggle in `PhotoUploadScreen`** above the picker: a labelled switch ("I accept the terms", with a link to `/terms`); picker `disabled` and `handleFiles` early-returns until accepted; on tick call `acceptEventTerms` and store `terms:v1` in localStorage; if the callable fails, keep the toggle off with an inline error. Document in a code comment that Storage rules do not enforce acceptance.
- [ ] **Step 5: Verify** `npm run lint`, `npm run build`, `npm run test:emulators`, `npx playwright test tests/e2e/terms.spec.ts`; eyeball `/photos` and `/terms` at 390 px in en and or.
- [ ] **Step 6: Commit** (no trailer). Callable + rules deploy before the client merge. Ask before any PR into `preview`.

### Task 4: Visual check of song, DJ, chat and polls (dev mode)

Read-only. Produces a findings list that gates Task 5; it changes no code.

**Files:** none changed; findings go in `docs/superpowers/plans/2026-12-19-song-dj-chat-findings.md` (working tree).

**Interfaces:**
- Produces: a pass/fail row per surface per viewpoint, plus the D4 recommendation.

- [ ] **Step 1: Check out `origin/feat/chat-anon-keywords` in a scratch worktree** (it is a *sibling* of `dj-lane-role`: both are one commit above `218dc5a`, so it does not contain the lane role; to see the anonymous-chat screens, check it out on its own, and to see the DJ and admin screens, check out `origin/feat/dj-lane-role` in a second worktree); run emulators, `build:watch`, `npm run dev`.
- [ ] **Step 2: Seed** a guest reply for the Sangeet, one `dj` account, one `couple` account, via the emulator Auth UI and the owner-token curl in CLAUDE.md.
- [ ] **Step 3: Walk each viewpoint at 390 px, in en and or**, with `?asOf=` to open the Sangeet window:
  - Guest: `/today` song banner and queue (request, upvote, repeat-request count), `/chat`, `/polls`, `/join`.
  - DJ: `/dashboard/dj` (queue ordering, now playing, Stop, swipe); a guest hitting this URL sees no-access.
  - Admin/couple: `SongRequestsPanel`, `LiveChatPanel`, `PollsPanel`, `StaffAccessPanel` (DJ role assignable; coordinator cannot assign).
- [ ] **Step 4: Record** screenshots (Playwright MCP) and fill the findings table; list defects with file:line. Flag D4 with a recommendation.

### Task 5: Ship the song/DJ/chat chain

Ship order: `sangeet-songs-venue-join` → `song-queue-voting` → `dj-lane-role` (14 commits, rank ladder renumbered 1/2/3 → 2/3/4, DJ lane at rank 0) → re-applied `25d60a6` → (D4) `5ed2344`, cherry-picked onto the chain (it is a sibling of `dj-lane-role`; expect conflicts in `functions/src/index.ts` and `package.json`).

**Files:**
- Modify: `shorelines/functions/src/index.ts` (incl. `setSongVote`, `setSongStatus`), `shorelines/firestore.rules`, `shorelines/storage.rules`, `shorelines/src/lib/auth/roles.ts`, `shorelines/tests/functions/callables.test.ts`, `shorelines/tests/rules/firestore.test.ts`, `shorelines/tests/rules/storage.test.ts`, `SongRequestsPanel.tsx`, `TodayScreen.tsx`, `Roles_and_Access.md`
- Create: `shorelines/firestore.indexes.json` entries as the branch defines them

**Interfaces:**
- Consumes: Task 0's `origin/feat/songs-sangeet-only`; Task 4's findings.
- Produces: `STAFF_ROLES = ["dj","coordinator","couple","admin"]`, `RANK = { coordinator: 2, couple: 3, admin: 4 }`, rules `isStaff()>=2`, `isCouple()>=3`, `isAdmin()>=4`, `isDj()`; callables `setSongVote`, `setSongStatus`; config key `djGuestFeatures`. The gallery plan's G5 adds `photographer` to this exact table.

- [ ] **Step 1: Branch** `feat/song-dj-chain` off `origin/production`; merge the chain in the order above, one merge per commit so each is bisectable. (The local `8166713` and `origin/feat/sangeet-songs-venue-join` tip `218dc5a` overlap — take the origin chain, drop the stale local duplicate.)
- [ ] **Step 2: Failing rules tests for the renumber** in `tests/rules/firestore.test.ts`: a `dj` account cannot `get` or `list` `rsvps`; a `coordinator` can; a `couple` can write `polls`; an `admin` can read `staffAccess` through `getStaffRoster` only; an account with no role ranks 0; a `coordinator` cannot read `memories`; a `couple` can read `memories`; the callable `decideStaffAccess` refuses a `couple` approving `couple` or `admin` ("below couple" only) and refuses a `couple` changing anyone at its own rank — if the branch does not implement these, add the check and the fix. (The retention-date admin-only test belongs to the gallery plan, where that field first appears.) Run `npm run test:rules` — expect FAIL until the merge is complete and conflicts resolved; then PASS.
- [ ] **Step 3: Failing callable tests** in `callables.test.ts`: `setSongVote` twice by one uid → second rejected; `setSongStatus` as `dj` allowed, as an unroled guest `permission-denied`; with `djGuestFeatures:false` a DJ account calling `submitRsvp` is refused; `submitSongRequest` for a non-Sangeet event → `failed-precondition` (re-applied `25d60a6`). Run `npm run test:functions`.
- [ ] **Step 4: Re-apply `25d60a6`** onto the merged tree (`git cherry-pick 25d60a6`, resolve in `index.ts`, `SongRequestsPanel.tsx`, `TodayScreen.tsx`, `Roles_and_Access.md`; do not take its old install-prompt diffs). Re-run Steps 2–3 tests.
- [ ] **Step 5: Update `Roles_and_Access.md`** and the rank comment block in all four rank locations in the same commit.
- [ ] **Step 6: Full gate** `npm run lint`, `npm run build`, `npm run test:emulators`, `npx playwright test tests/e2e/chat.spec.ts tests/e2e/today.spec.ts`; repeat Task 4's walk for any defect found.
- [ ] **Step 7: Deploy gate (needs approval).** Ask the user to approve deploying indexes, rules and the `setSongVote`/`setSongStatus` callables to the prod project first (`firebase deploy --only firestore:indexes,firestore:rules,storage,functions --project prod`); verify with `firebase functions:list --project prod`; only then PR into `preview`. Pre-existing roster admins keep their role: confirm with `syncRole` for the real admin account after deploy.
- [ ] **Step 8: Commit** per merge step, no trailers.

### Task 6: `/places` research

**Files:**
- Create: `docs/superpowers/plans/2026-12-19-places-research.md` (working tree; the data that Task 7 puts in config)

**Interfaces:**
- Produces: a table of five places, each with name, one-line why, category (touristy / off-grid / local-only), `mapsQuery`, `mapsCid`, distance in km and drive time **from OTDC Panthanivas, Gopalpur**, and a source URL.

- [ ] **Step 1: Load WebSearch** via ToolSearch; run standard searches, one per angle (Gopalpur-on-Sea sights; Taptapani, Tampara Lake, Chilika/Rushikulya turtle coast, Berhampur silk; local-only spots), then extended searches for the off-grid and locals-only picks.
- [ ] **Step 2: Fill the table** — at least two touristy, two off-grid, one only-locals-know; discard anything unverifiable. Resolve each place to a Maps listing and record `mapsQuery` (the address, never a `maps.app.goo.gl` link) and the numeric `mapsCid`.
- [ ] **Step 3: Compute distance and drive time** from OTDC Panthanivas and cross-check against a second source; mark any figure that is an estimate.
- [ ] **Step 4: Show the user the table** and wait for approval before Task 7.

### Task 7: Build `/places` (Track C)

Reuses [2026-09-07-track-c-places-to-visit.md](2026-09-07-track-c-places-to-visit.md) Tasks 2–8; its Task 1 (resolve the five places) is replaced by Task 6 above. Lands after Task 3 (shared files: `InviteLanding`, `schema.ts`, `wedding.config.ts`, `weddingCopy.ts`, `ScheduleScreen`, catalogues).

**Files:** as listed in the Track C plan — `schema.ts`, `wedding.config.ts`, `wedding.ts`, `weddingCopy.ts`, `src/app/places/page.tsx`, `src/components/places/{PlaceCard,PlacesScreen,PlacesEntryCard}.tsx`, `messages/*.json`, landing/schedule/`UpcomingScreen` entry points.

**Interfaces:**
- Consumes: Task 6's approved table; `mapsUrl()` (prefers `mapsCid`, falls back to `?q=`).
- Produces: `NearbyPlace` contract, `PLACES`, `placeCopy`, route `/places`, the `"places"` member of the `Tab` union (no `TABS` entry).

- [ ] **Step 1: Branch** `feat/places` off the Task 3 branch's tip (or `origin/production` once Task 3 is live).
- [ ] **Step 2: Failing tests** in a new `tests/e2e/places.spec.ts`: five cards render at `/places?tier=f`; every "Get directions" href matches `https://www.google.com/maps?cid=\d+` or, for an entry with no CID, `?q=`; no href contains `maps.app.goo.gl`; no card shows `0 km` or an empty drive time; the page renders in hi, kn and or without falling back to English strings; the entry card appears on the landing, schedule foot and `/today` Upcoming.
- [ ] **Step 3: Implement** per Track C Tasks 2–6; **Step 4: translate** hi/kn/or (Track C Task 7); **Step 5: verify** (`lint`, `build`, `npx playwright test tests/e2e/places.spec.ts tests/e2e/today.spec.ts`).
- [ ] **Step 6: Native-speaker read** of hi/kn/or place copy before it ships (flag to the user; these are proper nouns plus short prose).
- [ ] **Step 7: Commit**, ask before PR into `preview`.

### Task 8: Freeze and readiness (Sun 27 Dec)

**Files:** none changed; updates `docs/Stage_2_Status_and_Plan.md` §7.

**Interfaces:**
- Consumes: every earlier task's merged state and the gallery plan's G7.

- [ ] **Step 1: Confirm what is live** — `git merge-base --is-ancestor` for each shipped sha against `origin/production`; `firebase functions:list --project prod` lists every callable the client uses.
- [ ] **Step 2: Real-device pass** on one Android and one iPhone: OTP in a WhatsApp in-app browser, `/rsvp` golden path, Odia date rendering, install banner, offline schedule.
- [ ] **Step 3: Rehearse the on-day runbook** — change a ceremony time on the dashboard (no redeploy), un-hide the Mehendi, open Sangeet song requests, DJ screen, one chat message, one poll.
- [ ] **Step 4: Freeze** — no merges to `production` after Sun 27 Dec 18:00 IST except a user-approved hotfix.
