# Gallery Rollout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Push the five stacked gallery branches (`single-gallery` → `gallery-extras` → `camera-relay` → `relay-review-v2` → `face-search`) to production one stage at a time, each verified before the next, so photos from the Engagement (28 Dec) onward are captured, reviewed and shared.

**Architecture:** The branches are stacked increments over `origin/production` (the last one contains the rest). Each stage becomes its own PR branch off current production, is proven on the emulators and then on the staging Firebase project `rsvp-staging-arb`, and only then goes to production: indexes → rules → functions → client. The staff-role ladder is renumbered by the DJ chain in the [master plan](2026-12-19-pre-wedding-master-plan.md) Task 5; this plan adds the `photographer` lane to that table.

**Tech Stack:** Next.js 16, Firebase (Firestore, Storage, Functions v2 in `asia-south1`, Cloud Scheduler, Secret Manager), Amazon Rekognition (ap-south-1), a Python relay agent on the venue laptop, Vitest, Playwright.

**Spec:** [docs/Single_Gallery_Plan.md](../../Single_Gallery_Plan.md), [docs/face-search/Camera_Relay.md](../../face-search/Camera_Relay.md), [docs/face-search/Gallery_Extras.md](../../face-search/Gallery_Extras.md), [docs/Face_Search_Build.md](../../Face_Search_Build.md), [docs/rekognition-face-search-setup.md](../../rekognition-face-search-setup.md) (these live on `feat/face-search`; the last is untracked in the working tree), and the memory notes on gallery decisions (9 Dec).

## Gallery decisions in force

Approval-first gallery (no "Uncategorized" for guests); credits "by <name>" asked once at first share, plus a hidden leaderboard of most-hearted photos; undo on review and multiple best shots per burst; photographers get their own role and account on the venue laptop; AI-culled frames are **never uploaded** (kept on the laptop, handed to the couple); retention is a 3-month base to about 30 Mar 2027, extendable by an admin date; standard-size downloads ON and full size OFF until after the weekend; activity-log retention 90 days; couple deliverables are an album per event plus guest-liked images; photographers may run the slideshow; the guest "Mine" chip is now "Your uploads". Screenshots cannot be prevented — say so in person.

## Global Constraints

- **No deploy, no merge to `preview`/`production`, no push without the user's explicit approval**, per stage. Production order per stage: `firebase deploy --only firestore:indexes` (wait until every index is built) → `firestore:rules,storage` → `functions` → merge client PR into `preview` → `production`.
- **A stage does not start until the previous stage's gate (below) passes on staging and its production smoke passes.**
- The gallery branches are based on the 1 Dec production. Each stage is **rebuilt on current `origin/production` + the DJ chain**, not merged wholesale from the old base; the cumulative conflict count against `dj-lane-role` is 5, 5, 6, 9, 11 files.
- `firebase.json` changes are only the `"scripts"` addition to the functions `ignore` list; **never** the local Firestore-port change.
- Staff ranks live in four places (`roles.ts`, `functions/src/index.ts` or `shared.ts`, both `.rules`); change together. Lane roles (`dj`, `photographer`) rank **0** on the ladder and pass only checks that name them.
- `RELAY_TOKEN`, `REKOGNITION_ACCESS_KEY_ID`, `REKOGNITION_SECRET_ACCESS_KEY` are Secret Manager secrets only. The relay function is `invoker: "public"`; the bearer token is the sole gate, so it is long, random and rotated after the event.
- Guest strings in en/hi/kn/or; dashboard English-only; no attribution lines in commits.
- Storage and Firestore trigger regions must equal the production bucket and database locations (currently **unverified**; Task G0).
- `.firebaserc` projects: `default: demo-shorelines`, `prod: shorelines-rsvp-app`, `staging: rsvp-staging-arb` (staging entry and its App Check skip are in `6348f05`, only on `feat/face-search`).

## Review Focus

1. **A guest must never see an unapproved or hidden photo, nor someone else's face-search result**: rules and callable tests for `status != approved`, `hidden`, and cross-uid reads. Pinned in G1, G2, G6.
2. **A photographer/DJ account sees no guest data and a photographer cannot touch another camera's shots** (`ownsCamera` fails closed with no `cameras` claim). Pinned in G5.
3. **A trigger deployed in the wrong region** silently never fires (no thumbnails, no face index). Pinned in G0 and re-checked in G1/G6 with a real upload on staging.
4. **Relay on bad venue Wi-Fi**: a dropped upload resumes without duplicating, a wrong/expired token is refused, and culled frames stay on the laptop. Pinned in G3 and G7.
5. **Face search with no consent, a selfie with no face, or the quota exhausted** returns a clear message and stores nothing. Pinned in G6.

---

### Task G0: Prerequisites and decisions (before any stage)

**Files:** none changed; results recorded in `docs/superpowers/plans/2026-12-19-gallery-rollout-checks.md` (working tree).

**Interfaces:**
- Produces: the production bucket name and location, Firestore database location, billing plan, D1 outcome. G1–G6 read these.

- [ ] **Step 1: Billing** — confirm the prod project is on Blaze (Scheduler and Secret Manager need it); record the answer.
- [ ] **Step 2: Locations (without `timeout`, which macOS lacks)** — `firebase firestore:databases:list --project prod` and `gcloud storage buckets describe gs://<bucket> --format="value(location)"` (or the console). Expected: both resolve to a region compatible with `asia-south1` triggers; if either is multi-region or elsewhere, set `GALLERY_TRIGGER_REGION` accordingly before G1.
- [ ] **Step 3: Staging** — `firebase use staging`; confirm the project exists, has Auth phone sign-in on, Firestore + Storage created, and App Check enforcement skipped (`6348f05`). Cherry-pick `6348f05` onto the G1 branch.
- [ ] **Step 4: Bucket CORS** — read `shorelines/storage.cors.json`, verify origins (live domain, `www.`, localhost), run `gsutil cors set` then `gsutil cors get gs://<bucket>` against **staging first**; the prod bucket is done at G1 deploy. See Single_Gallery_Plan §13 on `appspot.com` vs `firebasestorage.app`.
- [x] **Step 5: D1 decided (19 Dec): Amazon Rekognition.** G6 proceeds as built; it remains gated on D3 (DPDP advice on children's faces). The retention-date field (admin-only to extend) first appears in the gallery chain; its rules test (couple cannot extend, admin can) belongs to the stage that introduces it.
- [ ] **Step 6: Per-stage test baseline** — on `origin/production` run `npm run test:emulators` and `npx playwright test`; record green so later failures are attributable.

### Task G1: Stage 1 — `feat/single-gallery` (53 files, +5,380/−855)

Approval-first single gallery: guest upload, review, approved feed, `/photos`.

**Files (touched by the stage):** `firestore.rules`, `storage.rules`, `functions/src/index.ts`, `src/lib/auth/roles.ts`, `package.json`, `src/app/photos/page.tsx`, gallery components, `tests/{functions,rules,unit}`.

**Interfaces:**
- Consumes: G0's bucket name/region; the DJ chain's rank table (master Task 5).
- Produces: gallery collections and rules, `processGalleryPhoto` (Storage `onObjectFinalized`, region `GALLERY_TRIGGER_REGION`), the review screen — the base G2–G6 extend.

- [ ] **Step 1: Branch** `feat/gallery-1-single` off `origin/production` (with the DJ chain merged); bring the stage's increment in (`git diff origin/production..feat/single-gallery` as the source), resolving `roles.ts`, rules and `index.ts` against the renumbered ladder.
- [ ] **Step 2: Failing tests** (extend the stage's own): rules — a guest reads only `status == "approved" && !hidden` photos and never lists pending; a guest uploads only under `photos/{eventId}/{ownerUid}/…`; unit — gallery sort and burst grouping (`tests/unit/gallery.test.ts`); callable — `moderateGalleryPhoto` rejects a non-reviewer.
- [ ] **Step 3: Run** `npm run test:emulators` and `npx playwright test`; fix to green.
- [ ] **Step 4: Staging deploy (needs approval)** — `firebase deploy --project staging --only firestore:indexes,firestore:rules,storage,functions`; deploy the client to a Vercel preview pointed at staging env vars.
- [ ] **Step 5: Staging smoke** — upload 5 images (one HEIC, one over-limit) from a real phone; confirm the trigger created thumbnails (proves region), photos stay invisible until approved, approve one → appears in the guest feed in en and or.
- [ ] **Step 6: Production** — ask approval; run CORS on the prod bucket; deploy indexes → rules → functions; merge PR into `preview`, smoke on the preview, then into `production`; verify `git merge-base --is-ancestor`.
- [ ] **Step 7: Commit** per logical merge, no trailers. **Gate:** one real photo uploaded, approved and visible on amrutashubham.com.

### Task G2: Stage 2 — `feat/gallery-extras` (39 files, +3,544/−223)

Downloads, credits, activity log, hide-photo-of-me, analytics, the two Firestore triggers.

**Files:** `firestore.rules`, `functions/src/{index,galleryExtras,galleryActivity,galleryCredits}.ts`, `roles.ts`, `package.json`, `tests/functions/galleryExtras.test.ts`, `tests/unit/galleryExtras.test.ts`.

**Interfaces:**
- Consumes: G1's gallery collections and review flow.
- Produces: callables `getGalleryDownload`, `getGalleryAnalytics`, `setGalleryCredit`; triggers `onGalleryPhotoDeleted`, `onGalleryPhotoHidden` (Firestore, `asia-south1`, must match DB location per G0); config toggles for standard/full-size download (standard ON, full OFF).

- [ ] **Step 1: Branch** `feat/gallery-2-extras` off the G1 branch tip; bring the increment in.
- [ ] **Step 2: Failing tests:** `getGalleryDownload` refuses full size while the toggle is off and strips location data when on; a guest cannot download a hidden photo; credit is asked once (second `setGalleryCredit` does not overwrite a set name); activity-log TTL is 90 days; analytics callable is admin-only.
- [ ] **Step 3: Run** the emulator suites; **Step 4: staging deploy + smoke** (hide a photo → the trigger removes derived data; delete a photo → the delete trigger fires; verify in the Functions logs).
- [ ] **Step 5: Restart `next dev`** (catalogue gained `galleryExtras`), re-check hi/kn/or strings render.
- [ ] **Step 6: Production** (approval): deploy rules and functions together, then merge client. **Gate:** download a standard-size photo on a real phone; full size is refused.

### Task G3: Stage 3 — `feat/camera-relay` (22 files, +3,506/−19)

Venue-laptop relay: cameras → laptop agent → `relay` function → review queue.

**Files:** `functions/src/cameraRelay.ts`, `functions/src/index.ts`, `firestore.indexes.json`, `firestore.rules`, `storage.rules`, `shorelines/relay/{relay_agent.py,fake_camera.py,README.md,requirements.txt}`, `tests/functions/cameraRelay.test.ts`.

**Interfaces:**
- Consumes: G1 review model.
- Produces: `relay` HTTPS function (`/ingest`, `/wanted`, bearer `RELAY_TOKEN`), `updateRelaySettings`, `updatePhotoLimits`, `autoApproveOfficialShots` (Scheduler, every 10 min Asia/Kolkata, acts only 22:00–07:00 IST after 60 min), composite indexes `status`+`reviewedAt` desc and `status`+`binnedAt` desc.

- [ ] **Step 1: Branch** `feat/gallery-3-relay` off the G2 tip.
- [ ] **Step 2: Failing tests** in `cameraRelay.test.ts`: `/ingest` with no or wrong token → 401; a repeated upload of the same file id is idempotent (one doc); a culled frame id never appears in `/wanted`; `autoApproveOfficialShots` does nothing at 15:00 IST and approves a 90-minute-old pending shot at 23:30 IST.
- [ ] **Step 3: Run** the suites; run the agent against `fake_camera.py` and the emulator end to end.
- [ ] **Step 4: Secrets and indexes (approval):** `firebase functions:secrets:set RELAY_TOKEN` (long random alphanumeric) on staging first; `firebase deploy --only firestore:indexes` and wait until built **before** deploying functions (otherwise `FAILED_PRECONDITION`).
- [ ] **Step 5: Staging deploy and Scheduler job** (check it exists in the console); record the `relay` URL for the laptop's `RELAY_URL`.
- [ ] **Step 6: Staging smoke** — a laptop on a throttled hotspot (Network Link Conditioner) uploads 50 frames from the fake camera; kill the network mid-run; the agent resumes without duplicates.
- [ ] **Step 7: Production** (approval): secret → indexes (built) → rules → functions; the client merge is a no-op until G4 but ship the stage for the dashboard cards. **Gate:** prod `relay` rejects a bad token and accepts a good one from the venue laptop on the hotel network.

### Task G4: Stage 4 — `feat/relay-review-v2` (63 files, +7,575/−734)

Review screen, bursts, undo, multiple best shots, auto-cull on the laptop, slideshow, retention scripts.

**Files:** `src/app/dashboard/review/page.tsx`, `src/app/dashboard/slideshow/page.tsx`, `functions/src/{culling,gallerySort,galleryExif}.ts`, `functions/scripts/{purge-rejected-shots,export-gallery,purge-gallery,purge-gallery-activity}.mjs`, `firestore.indexes.json`, rules, `tests/unit/culling.test.ts`, `roles.ts`.

**Interfaces:**
- Consumes: G3 `relay`, indexes and review settings.
- Produces: callable `decideOfficialShots` (approve / bin / undo / multi-best), `updateOfficialPhotographer`, the Approved and Bin views, the slideshow route open to the photographer role.

- [ ] **Step 1: Branch** `feat/gallery-4-review` off G3.
- [ ] **Step 2: Failing tests:** `decideOfficialShots` undo restores the prior status and leaves one audit entry; two best shots in one burst are both kept; culling unit tests for soft (<0.35 of the burst so far) and exposure (luma <30 or >40% clipped) cases; the purge script's dry run deletes nothing and `--delete` removes only binned previews and docs, never originals.
- [ ] **Step 3: Run** suites; review 200 fake-camera frames in the UI at laptop width.
- [ ] **Step 4: Tune thresholds** on a real sample from the photographers (Camera_Relay §6): record chosen soft and exposure cutoffs in the doc.
- [ ] **Step 5: Production** (approval): indexes → rules → functions → client. **Gate:** a reviewer approves, bins and undoes a shot on the prod review screen; the slideshow opens for a photographer account.

### Task G5: Photographer lane on the renumbered ladder

`photographer` exists only on `feat/face-search` (commit `7513fe5`, 92 hits in `roles.ts`); the DJ chain has already moved the ladder to 2/3/4 with `dj` at rank 0 (master Task 5). This is additive: no rank changes.

**Files:** `src/lib/auth/roles.ts`, `functions/src/index.ts` (and `shared.ts` if introduced), `firestore.rules`, `storage.rules`, `src/lib/firebase/staffRoster.ts`, `src/components/dashboard/StaffAccessPanel.tsx`, `Roles_and_Access.md`, `tests/functions/callables.test.ts`, `tests/rules/{firestore,storage}.test.ts`.

**Interfaces:**
- Consumes: master Task 5's `STAFF_ROLES = ["dj","coordinator","couple","admin"]`, `RANK = {coordinator:2, couple:3, admin:4}`, `isDj()`.
- Produces: `STAFF_ROLES = ["photographer","dj","coordinator","couple","admin"]`; rules helpers `isPhotographer()`, `isReviewer() = isPhotographer() || isStaff()`, `ownsCamera(camera)` (fails closed when the `cameras` claim is absent); functions `isPhotographer(role)`, `camerasOf(token)`; "Photographer (review only)" in the Staff access role picker.

- [ ] **Step 1: Failing rules tests:** a `photographer` reads gallery review docs but not `rsvps`, `memories`, `chat`, `staffAccess`; a `photographer` without a `cameras` claim cannot write any camera's shots; with `cameras:["A"]` can write A and not B; a `dj` cannot read gallery review docs; a `coordinator` still reads `rsvps`. Run `npm run test:rules` — FAIL.
- [ ] **Step 2: Failing callable tests:** `decideOfficialShots` as `photographer` on own camera allowed, on another camera `permission-denied`; `decideStaffAccess` approving "photographer" sets the claim and `getStaffRoster` lists it.
- [ ] **Step 3: Implement** the additive lane in the four rank locations plus roster/panel; keep ladder numbers unchanged.
- [ ] **Step 4: Run** `npm run test:emulators`; fix to green.
- [ ] **Step 5: Deploy with stage G6** (rules and functions only if G6 is dropped by D1; otherwise bundle). Create the venue-laptop reviewer: sign in at `/dashboard`, **Ask for access**, admin approves as photographer, then set their `cameras` claim.
- [ ] **Step 6: Commit** `feat(roles): photographer lane alongside the DJ lane`, no trailer.

### Task G6: Stage 5 — `feat/face-search` (56 files, +2,529/−322) — only if D1 = Rekognition and D3 is cleared

**Files:** `functions/src/{faceIndex,faceSearch}.ts`, `functions/scripts/rekognition-collection.mjs`, `src/app/photos/page.tsx` (consent + "Find my photos"), `wedding.config.ts` (`photos.faceSearch`), `messages/*.json`, `tests/functions/{gallery,callables}.test.ts`.

**Interfaces:**
- Consumes: G1 gallery docs, G5 roles, AWS secrets.
- Produces: callables `acceptFaceSearchConsent`, `findMyPhotos`, `hidePhotoOfMe`, `reindexGalleryFaces`, `backfillGalleryFaces`; trigger `indexGalleryFaces`; collection `wedding-amrutashubham-2026`; env `REKOGNITION_REGION=ap-south-1`, `FACE_MATCH_THRESHOLD=90`, `FACE_MATCH_THRESHOLD_LOW=80`, `FACE_SEARCHES_PER_HOUR=10`; consent version v1 (`consentVersion` and `FACE_CONSENT_VERSION` bumped together).

- [ ] **Step 1: AWS setup** — account in ap-south-1, ₹5,000 budget alarm **before** indexing, AI-services data-use opt-out, TPS quotas, least-privilege IAM user (`IndexFaces`, `SearchFacesByImage`, `DeleteFaces`, `DescribeCollection` on the one collection). Use the AWS MCP or console; the user supplies credentials.
- [ ] **Step 2: Secrets** `firebase functions:secrets:set REKOGNITION_ACCESS_KEY_ID` and `…_SECRET_ACCESS_KEY` on staging, then prod; create the collection with `node functions/scripts/rekognition-collection.mjs create`.
- [ ] **Step 3: Failing tests (emulator uses `FakeFaceIndex`):** `findMyPhotos` without consent → `failed-precondition` and nothing stored; a selfie with no face → friendly `not-found`-style message and no row in `faceSearchLog` beyond the count; the 11th search in an hour → `resource-exhausted`; results include only approved, non-hidden photos; a guest's `hidePhotoOfMe` removes that photo from other guests' results; the selfie is never written to Storage.
- [ ] **Step 4: Consent text** — confirm `retainUntil` (placeholder 29 Jan 2027) and `contact` with the couple; bump both consent constants if changed; native-speaker read of hi/kn/or consent text.
- [ ] **Step 5: Staging with real faces** — index 200 real event-like photos, tune the two thresholds on a handful of known people; real Android and iPhone check.
- [ ] **Step 6: Production** (approval; requires D3): the Firestore trigger region matches the DB (G0); deploy functions; `backfillGalleryFaces` on existing approved photos; confirm AWS spend against the alarm after the first day.
- [ ] **Step 7: Retention runbook** — switch off, delete the collection, delete `galleryFaces`, `faceSearchQuota`, `faceSearchConsents`, keep `faceSearchLog` 90 days; write the date in the status doc.

### Task G7: Venue-laptop rehearsal and freeze (Sat 26 – Sun 27 Dec)

**Files:** none changed; checklist in `shorelines/relay/README.md` updated if anything is missing.

**Interfaces:**
- Consumes: G3's `relay` URL and `RELAY_TOKEN`, G5 photographer account, G4 review screen.

- [ ] **Step 1: Camera check** with each photographer's real body: which of SFTP/FTPS/FTP it supports, and which server setup (Nikon) works; record in Camera_Relay §6.
- [ ] **Step 2: Dry run at the hotel network** — laptop agent on the venue Wi-Fi and on a phone hotspot; shoot 100 frames, confirm they reach the review queue within a minute and culled frames stay local.
- [ ] **Step 3: Staffing** — name who reviews on each event day (≈2 s per burst; ≈12,000 bursts ≈ 7 hours) and confirm the night auto-approve window is on.
- [ ] **Step 4: Retention** — decide the purge date; after the event run `purge-rejected-shots.mjs --before <date> --bucket <bucket>` dry run, then `--delete`; hand the couple the laptop's originals including `culled/`, delete the laptop copies, record the date.
- [ ] **Step 5: Full-size downloads** stay OFF until the couple say; the toggle is switched on after the weekend.
- [ ] **Step 6: Freeze** — no gallery deploys after Sun 27 Dec 18:00 IST except a user-approved hotfix; rotate `RELAY_TOKEN` after the event.
