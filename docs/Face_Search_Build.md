# Find my photos with a selfie — as built

**Current model: opt-in only (v3) — read §0 first.** How [rekognition-face-search-setup.md](rekognition-face-search-setup.md) (the setup doc) was built on this app's stack. The setup doc assumes Postgres, FastAPI and a Python worker. This app runs on Firestore, TypeScript Cloud Functions and Firebase Storage, so every piece moved; the design (Amazon Rekognition, 90/80 thresholds, consent v1, selfie never stored) did not.

Built on `feat/face-search`, on top of the approval-first gallery (`feat/single-gallery`, [Single_Gallery_Plan.md](Single_Gallery_Plan.md)). Local only: nothing is deployed, and no AWS account is wired.

## 0. v3: opt-in only (26 Dec 2026), which supersedes the sections below where they disagree

The lawyer's review (26 Dec) changed the model. v2 indexed every adult face in every shown photo and searched the gallery with a selfie. v3 stores face data **only for adults who opt in**, and compares gallery faces with theirs.

**The lawyer's five points, and where each one landed**

| Point | Built as |
|---|---|
| 1. Children: skip faces under 18; say so; parents contact Andhan | Gallery photos go through `DetectFaces` with `AGE_RANGE`. A face whose estimated age-range midpoint is under `FACE_MIN_AGE` (18) is dropped before any comparison or storage, so only its count is kept (`faceMinorsSkipped`). A face with no age estimate counts as a child. A selfie that looks under 18 is refused (`minor_face`) and its face is deleted at once. The notice has a "Children's faces are left out" item and a link to Andhan (`photos.faceSearch.childrenContact` in `wedding.config.ts`, **still empty**). |
| 2. Opt-in / opt-out; store recognition data only for those who opt in | The Rekognition collection holds one face per opted-in adult: `ExternalImageId` = uid, enrolled from a selfie by `enrolFace`. Gallery faces are cropped and compared (`SearchFacesByImage`) but never stored. A non-match leaves nothing behind. |
| 3. Deletion dates | `purgeFaceSearchData` runs daily at 23:45 IST and does everything on/after 2027-01-29. No new face data is made from the start of that day (`faceSearchActive`). `purgeExpiredGallery` (new, `galleryRetention.ts`) does the same for the gallery on `galleryKeepUntil` (2027-03-30 by default). **The gallery purge used to be a hand-run script; it is now automatic: export the albums before 30 March.** |
| 4. DPDP: separate notice; opt in and "Delete my data", no email | `FindMe` shows a standalone notice (what, why, how, children, how long, who handles it, your choice) with an 18+ checkbox, **Opt in**, and **Delete my data**, which is also under every later screen. Delete calls `acceptFaceSearchConsent { withdraw: true }`: the consent record goes first, then the face, matches, quota and log rows. |
| 5. Terms paragraph 3 | `terms.gallery.b3` in all four catalogues. Nothing else on the terms page changed. |

**Flow**

1. Opt in: `acceptFaceSearchConsent { version: "v3", adult: true }` writes the consent record and stores no face.
2. Selfie: `enrolFace` calls `IndexFaces` with `MaxFaces` 1, refuses minors, and records `faceId` on the consent. A retake replaces the face and drops the old matches.
3. Each shown photo: `scanGalleryFaces` runs DetectFaces and drops minors. For each adult face it crops and calls SearchFacesByImage against the opted-in faces, then writes `faceMatches/{uid}__{photoId}` (uid, photoId, similarity, matchedAt). A match counts only if the guest's current consent names that very `faceId`. Adult face boxes (relative coordinates, no biometrics) are kept on the photo so a re-check never looks for faces again.
4. Later opt-ins: `faceSearchHousekeeping` runs every 15 minutes and re-checks photos compared before the newest enrolment, at most every `FACE_RESCAN_MIN_MINUTES` (120). Each re-check costs one SearchFacesByImage call per adult face in the gallery.
5. "Your photos": `getMyFacePhotos` returns the matches in two tiers (90/80), only for visible photos in a visible event. It also sets `checking` while photos are queued or a catch-up is pending.
6. Sweep (hourly, inside housekeeping): it deletes every face that no valid consent names, and every match for a guest with no face or a missing photo. Failed deletes, interrupted selfies and v2 leftovers all end here.
7. v2 retirement (automatic, first housekeeping run after deploy): it empties `galleryFaces` and `faceDeletionQueue`, deletes v2 consents and queues v2-indexed photos for a fresh check. The sweep then deletes v2's gallery faces from the collection.

**Removed callables and triggers:** `findMyPhotos`, `indexGalleryFaces`, `reindexGalleryFaces` (replaced by `rescanGalleryFaces`). These must be deleted from each Firebase project when v3 is deployed there.

**IAM for the runtime user (changed):**
- `rekognition:DetectFaces` on `*`. DetectFaces takes no collection, so it can't be scoped to one.
- `IndexFaces`, `SearchFacesByImage`, `DeleteFaces`, `ListFaces` and `DescribeCollection` on the one collection.
- No `DeleteCollection`/`CreateCollection`: the 29 Jan purge lists and deletes every face instead.

**Cost (ap-south-1, about $0.001 per call):**
- DetectFaces once per shown photo.
- One SearchFacesByImage per adult face per check.
- One IndexFaces per selfie.
- A catch-up re-check repeats the searches for the whole gallery, which is why it is batched.

**Tests:**
- `tests/functions/gallery.test.ts`:
  - "face search" (17 cases): opt-in, enrolment refusals, the tiers, children never compared, consent-face binding, catch-up, Delete my data, the sweep, v2 retirement, re-check, and setup-failure recovery.
  - "deletion dates": both purges, on the real dates.
- `tests/unit/faceIndex.test.ts`: the Rekognition calls.
- `tests/rules/firestore.test.ts`: the new collections are sealed.

## 1. The mapping

| Setup doc | Here |
|---|---|
| `photos` table | `galleryPhotos/{photoId}` (already existed), plus `faceStatus`, `faceCount`, `faceAttempts`, `faceError`, `faceIndexedAt`, `hiddenByGuest`, `hiddenByGuestAt` |
| `faces` table | `galleryFaces/{photoId}` `{ faceIds, indexedAt }`, one per photo so a photo's faces can be deleted |
| `biometric_consents` | `faceSearchConsents/{uid}` `{ version, adult, acceptedAt }` |
| `search_log` | `faceSearchLog/{auto}` `{ uid, matches, threshold, createdAt }`. Counts only: never a selfie, face id or score |
| Rate limiting (§5.2) | `faceSearchQuota/{uid}` `{ windowStart, searches, attempts, hideDay, hides }` |
| Ingestion worker (§4.3) | `indexGalleryFaces`: a Firestore trigger on `galleryPhotos/{photoId}` |
| `POST /api/photos/search` (§5.2) | `findMyPhotos` callable |
| `POST /api/consent` | `acceptFaceSearchConsent` callable (also withdraws) |
| "Hide a photo of me" (§6) | `hidePhotoOfMe` callable |
| Re-index one photo (§4.5) | `reindexGalleryFaces` callable (couple rank) and Retry on the dashboard card |
| Collection create/delete (§2.7, §7.4) | `functions/scripts/rekognition-collection.mjs` |
| Selfie page (§6) | `FindMe.tsx`: the "Find me" tab on `/photos` |

All the collections (`galleryFaces`, `faceDeletionQueue`, the consent, quota and log collections) are sealed in `firestore.rules` (no client read or write, admin included). `functions/src/faceSearch.ts` is the only reader and writer.

## 2. Decisions taken in the build

- **Only approved photos are indexed.** Indexing runs when staff approve a photo, not when it is uploaded. A photo nobody chose to share is never processed biometrically, and a guest's search can only return what the gallery already shows.
- **Nothing is indexed while the switch is off.** The couple's "Find my photos with a selfie" switch (`config/live.faceSearchEnabled`, dashboard → Photo gallery) gates both indexing and search. Turning it on queues every photo already approved (`backfillGalleryFaces`). Turning it off deletes nothing.
- **Search needs a verified phone.** An anonymous `/photos` session is sent through the same OTP screen as the RSVP. Per-guest limits mean nothing if each tab is a new anonymous uid.
- **Results are not tier-filtered.** A guest is shown photos they appear in, even from a ceremony outside their invite. Results are one flat grid with no event headings, so no ceremony is named. Photos placed in a hidden event, or not placed at all, are dropped.
- **"Hide this photo of me" acts immediately.** It hides the photo, rotates its links (copies already shared stop working) and records which guest asked. Staff see "Hidden at a guest's request" on the card and can re-approve. Nothing links a guest to a face, so the server cannot check that the guest is in the photo. It is capped at 50 a day per guest instead.
- **No-face retakes don't use up a search.** There are 10 searches an hour per guest. Every call also counts as an attempt, capped at 30 an hour, because each one costs a Rekognition request.
- **A child's face is never returned, even when a delete fails.** Children's faces are deleted right after `IndexFaces` (a second call), so that delete can fail while the faces are already in the collection. Three layers cover it:
  - `deleteFaces` reads Rekognition's answer (`UnsuccessfulFaceDeletions`, and a count check) and throws `FaceDeletionError` naming every id not confirmed gone. A face that is already absent counts as gone.
  - On that error the ids go into `faceDeletionQueue/{photoId}` (`faceIds` and `createdAt` only, sealed to every client). The photo is not recorded as indexed. The queue is drained first on the next index attempt, in `backfillGalleryFaces`, and in `removeFaces`. A transient cause retries automatically; anything else leaves the photo `failed` until staff press Retry.
  - `findMyPhotos` counts a match only if its `FaceId` is one recorded for that photo in `galleryFaces`. A face in the collection that nothing recorded is ignored, however well it matches.
- **Photos carry a `faceIndexVersion`** (currently 2: children are excluded). `findMyPhotos` skips a photo below the current version, and the backfill re-indexes photos indexed by an older one (which replaces their faces). The backfill only runs when `faceSearchEnabled` goes from off to on, so after deploying a new index version, switch it off and on again; until then, older photos are not searchable.
- **The emulator never calls AWS.** Under the Functions emulator, `FakeFaceIndex` stands in. It is *not* face recognition: an image's "face" is its average colour. That is enough to exercise every path (indexing, both confidence tiers, no face, deletion) offline and in tests.

## 3. What is built and tested

- `functions/src/faceSearch.ts` contains:
  - `indexGalleryFaces`, `backfillGalleryFaces` and `findMyPhotos`
  - `acceptFaceSearchConsent`, `hidePhotoOfMe` and `reindexGalleryFaces`
- `functions/src/faceIndex.ts` contains `RekognitionFaceIndex` and `FakeFaceIndex`, plus the 3,000 px / under-5 MB working copy.
- `functions/src/shared.ts` holds the constants and helpers that index.ts and the new modules share.
- On the client:
  - `src/lib/firebase/faceSearch.ts` downscales the selfie to 1280 px JPEG in the browser and sends it inside the callable. It is never uploaded to Storage.
  - `src/components/photos/FindMe.tsx` covers the phone step, consent, selfie tips, results ("N photos of you" and "Might be you"), the lightbox with "Hide this photo of me", and "Withdraw my consent".
- On the dashboard, `GalleryPanel` gains the switch, a face line on each card ("Faces: 3 searchable", "none found", "indexing failed — Retry"), and the guest-hidden note.
- Copy is under `photos.find.*` in all four catalogues. **The hi/kn/or text was written by Claude and needs a native speaker's read**, the consent paragraph above all.
- Tests (emulator):
  - In `tests/functions/gallery.test.ts`, "face search" (7 cases):
    - indexing only after approval
    - nothing indexed while the switch is off, then a backfill
    - refusals: anonymous, paused, no consent, stale consent version
    - both confidence tiers, with hidden photos and hidden events left out and the response's field list pinned
    - no-face selfies don't count against the limit
    - the hourly limit and its reset
    - guest hide with link rotation
    - re-index, and deletion of faces with the photo
  - In `tests/rules/firestore.test.ts`, "face search collections" checks that every face-search collection, `faceDeletionQueue` included, is sealed against every role.
  - In `tests/functions/gallery.test.ts`, five more cases cover a DeleteFaces failure (outright and partial: queued, never returned, drained on the next attempt), a matched face that was never recorded, a photo below the current index version, and the backfill re-indexing a v1 photo.
  - In `tests/unit/faceIndex.test.ts`, `RekognitionFaceIndex` against a scripted client: `UnsuccessfulFaceDeletions`, count mismatch, children deleted, no-age faces treated as children.

## 4. Setting it up for real (not done: needs the couple's AWS account)

Follow the setup doc §2. In short:

1. **AWS account and budget.**
   - Create an AWS account and create the face collection in region `ap-south-1` (Mumbai). The AWS organization blocks that region until its region policy lists it. Don't say in the consent text that the data stays in India unless the AI-services opt-out below is also in place.
   - Set a **₹5,000 budget alarm before indexing anything** (§2.3).
   - Opt out of AI-services data use (§2.5).
   - Check the TPS quotas (§2.4).
2. **IAM.** Create a least-privilege user (§2.2) limited to `IndexFaces`, `SearchFacesByImage`, `DeleteFaces` and `DescribeCollection` on the one collection.
3. **Secrets.** `firebase functions:secrets:set REKOGNITION_ACCESS_KEY_ID` and `… REKOGNITION_SECRET_ACCESS_KEY`. Optional env vars:

   | Variable | Default |
   |---|---|
   | `REKOGNITION_REGION` | `ap-south-1` |
   | `REKOGNITION_COLLECTION` | `wedding-amrutashubham-2026` |
   | `FACE_MATCH_THRESHOLD` | 90 |
   | `FACE_MATCH_THRESHOLD_LOW` | 80 |
   | `FACE_SEARCHES_PER_HOUR` | 10 |
   | `FACE_MIN_AGE` | 18 (faces whose estimated age range midpoint is below this are deleted from the collection right after indexing and never recorded) |
4. **Collection.** `node functions/scripts/rekognition-collection.mjs create`, run with an admin AWS identity.
5. **Trigger region.** The Firestore triggers run in `asia-south1`. Check the production Firestore database's location first, since a Firestore trigger must be in a compatible region (the same question `GALLERY_TRIGGER_REGION` answered for Storage).
6. **Consent placeholders.** In `wedding.config.ts` `photos.faceSearch`:
   - `retainUntil` is set to 29 Jan 2027, 30 days after the event per §7.3. The couple must confirm it.
   - `contact` is empty, so the consent text says "the couple". It needs a monitored address.
   - Changing either means bumping `consentVersion` here **and** `FACE_CONSENT_VERSION` in `functions/src/faceSearch.ts`.
7. **Test with real faces.** Build a labelled test set (§9.1), measure, and tune the two thresholds before switching it on for guests. Then do the device check (§9.4) on a real Android and iPhone: `capture="user"` behaviour, and selfie orientation.

## 5. Retention runbook (after the event)

On `retainUntil` (face data goes earlier than the photos, which are kept to `config/live.galleryKeepUntil`):

1. Turn the switch off.
2. Run `node functions/scripts/rekognition-collection.mjs delete --yes`. This removes every face vector.
3. Delete the `galleryFaces`, `faceSearchQuota` and `faceSearchConsents` collections.
4. Keep `faceSearchLog` (counts only) for 90 days, then delete it.
5. If search might ever be re-enabled, also clear `faceStatus` and `faceCount` on `galleryPhotos`.

A guest's data request follows §7.4:

1. The guest (or staff with them) runs a search.
2. They hide each match with "Hide this photo of me".
3. Staff can then delete those photos, which also deletes their faces.

## 6. Open questions (ask, don't assume)

- **Decision gate, Thu 11 Dec:** this build or a hosted vendor (fotoowl is Vedha's track).
- **Children's faces (decision D3, implemented).** Consent (v2) requires the guest to confirm they're 18 or over, and indexing requests the age range and deletes every face under `FACE_MIN_AGE`. Photos indexed under v1 may still hold children's faces in the collection and need re-indexing. Still get legal advice before switching search on (DPDP Act, setup doc §7.1).
- **Legal review** of the consent text and the AWS processor terms (§7.5).
- Whether guests should be told *who* in the family can withdraw consent for a child.

## 7. Related tracks (separate branches)

These were started in parallel. They are not merged here yet, and each gets its own doc when merged:

- **Gallery extras** (setup doc §6.1, `feat/gallery-extras`): favourites, download control, the `/photos?src=qr` QR, and a "Gallery activity" panel. That panel reads `faceSearchLog` in the shape above.
- **Camera relay** (setup doc §4.6, `feat/camera-relay`): official photographers' SFTP ingest, culling and a review screen.
