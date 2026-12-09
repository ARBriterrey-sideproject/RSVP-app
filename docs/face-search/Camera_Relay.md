# Camera relay: official photographers, approve-first

How §4.6 of `docs/rekognition-face-search-setup.md` (camera FTP ingest, the
on-site relay, approve-first review, basic culling, the review screen and
failure handling) was built on this app's stack. The spec assumed Postgres,
FastAPI, Python and S3/R2; here it is Firestore, Cloud Functions in TypeScript
and Firebase Storage. Only the laptop at the venue runs Python.

## 1. The flow

```
camera ──SFTP──▶ relay laptop (shorelines/relay/relay_agent.py)
   keeps every original on disk; sends a ~1600 px preview + scores
──POST /ingest──▶ `relay` function: stores the preview, groups the burst,
   suggests the best frame ──▶ officialShots/{sha1}, status "proxy"
──/dashboard/review──▶ decideOfficialShots
   approve ──▶ "approved" + a photoId      reject ──▶ "rejected" (never uploaded)
──GET /wanted, POST /original──▶ relay sends approved originals only
   ──▶ gallery/official-{photographer}/{photoId}, status "uploaded"
──processGalleryPhoto──▶ the ordinary gallery pipeline (EXIF time, sha256,
   metadata-free copies) ──▶ galleryPhotos/{photoId}, source "official",
   auto-approved when its camera time places it in an event
──face indexing (faceSearch.ts)──▶ indexes it once visible, like any other photo
```

## 2. How §4.6 maps to this stack

| Spec | Here |
|---|---|
| `photos` table, new columns, `proxy`/`awaiting_original`/`rejected` statuses | A separate collection, `officialShots/{sha1}`: `photographer`, `filename`, `takenAt`, `sha1`, `proxyPath`/`proxyUrl`, `thumbPath`/`thumbUrl`, `sharpness`, `lumaMean`, `clipPct`, `phash`, `groupId`, `cullScore`, `suggested`, `rejectReason`, `status` (`proxy` → `approved` → `uploaded`, or `rejected`), `reviewedBy`, `reviewedAt`, `photoId`, `createdAt`, and after upload `originalPath`, `originalBytes`, `uploadedAt` |
| unique index on `file_sha1` | The sha1 *is* the doc id |
| S3 `proxies/{sha}.jpg` | Storage `official-proxies/{sha1}.jpg` + `{sha1}-thumb.jpg`, closed to every client, served by download-token URL |
| FastAPI `/internal/ingest`, `/relay/wanted`, `/relay/uploaded` | One `onRequest` function, `relay`: `POST /ingest`, `GET /wanted`, `POST /original?sha1=`, `GET /health` |
| `relay_auth` | `Authorization: Bearer <RELAY_TOKEN>`, compared in constant time; secret `RELAY_TOKEN` |
| `/api/admin/review`, `/api/admin/review/decide` | The review screen reads `officialShots` directly through the rules; decisions go through the `decideOfficialShots` callable |
| `culling.py` background job every 20–30 s | Grouping and suggestions happen inside `/ingest`, in a transaction (`functions/src/culling.ts` holds the pure logic) |
| auto-approve SQL | `config/relay` `{ autoApprove, afterMinutes }`, written by `updateRelaySettings`; the `autoApproveOfficialShots` scheduled function runs every 10 minutes |
| worker picks `status='pending'` | The approved original lands under `gallery/`, which fires `processGalleryPhoto`, then the face-index trigger once the photo is visible |

Rules: `officialShots`, `officialPhotographers` and `config/relay` are
couple-rank read, no client write (admin included). Storage `official-proxies/**`
is closed to all clients, and the `gallery/` create rule refuses an
`official-…` folder.

Indexes (`firestore.indexes.json`): `photographer`+`takenAt` both directions
(burst neighbours), `status`+`reviewedAt` (`/wanted`),
`status`+`suggested`+`createdAt` (auto-approve), `status`+`takenAt` (the
review screen).

**Credit.** A published official shot reads "by <name>" in the gallery: `officialPhotographers/{slug}.displayName`, or the slug when no display name is set. Hearts on it count toward that name on the staff leaderboard.

## 3. Deviations from the spec, and why

1. **Review state is not on `galleryPhotos`.** Guests can read an approved
   gallery doc; a rejected frame's scores and preview link are the reviewers'
   only. An official photo gets a `galleryPhotos` doc only once its original
   arrives.
2. **The relay never talks to Storage.** The spec gave the laptop bucket
   credentials (boto3). Here preview and original bytes go through the `relay`
   function, so the only secret on a venue laptop is one bearer token, which
   can do nothing but this API. Costs a little function time per shot.
3. **Couple rank, not admin.** Review uses `manageGallery` (couple), matching
   decision D4 for gallery moderation: approving photos can't wait for
   whoever holds the admin laptop.
4. **Grouping happens at ingest, not in a polling job.** Deterministic per
   photographer: each ingest locks `officialPhotographers/{slug}`, so a
   photographer's ingests commit one at a time. A frame joins the burst of
   its nearest neighbour by camera time — before *or after* it — when within
   4 s and a pHash distance ≤ 14. The successor check is not in the spec; a
   dry run with two relay threads delivered a burst last-frame-first and,
   with predecessor-only matching, split it into one group per frame. The
   agent now also sends one photographer's files in order.
5. **Bursts are capped at 60 frames** (`MAX_BURST_FRAMES`). A held shutter
   would otherwise chain into one unbounded group, an unscannable review row
   and a transaction rewriting every frame on each new one.
6. **A frame with no camera time is its own group** rather than never grouped
   (the spec's job skipped `taken_at IS NULL`, which would have hidden such
   shots from review forever).
7. **Review screen semantics.** Marks start on the suggested best frame; tap
   to change. "Approve suggested" (or "Approve N marked") approves the marked
   frames *and rejects the rest of the burst*, so every decided burst leaves
   the queue. Decisions apply only to `proxy` shots, so two reviewers and the
   auto-approve can't overturn each other — and a rejection can't be undone
   from the screen.
8. **A 360 px review thumbnail** is made at ingest next to the 1600 px
   preview, so a page of 20 bursts doesn't load 20 × 4 × 0.4 MB. Zoom opens
   the 1600 px preview.
9. **Previews are re-encoded on the server** (sharp), so nothing the relay's
   Pillow left in the file (EXIF, GPS) survives into what reviewers open.
10. **Preview download tokens are derived** (HMAC of the sha1 under
    `RELAY_TOKEN`), not random: a relay retry racing its own first attempt
    re-saves the same object, and a random token would leave the doc pointing
    at a replaced token.
11. **`/original` checks the body's sha1** against the shot, so a mixed-up file
    on the laptop can never be published under another shot's approval.
12. **Official uploads skip the guest limits** (close date, 500 per uploader)
    and may be up to 30 MB instead of 25. `processGalleryPhoto` trusts the
    `official-` folder only when an approved `officialShots` doc names that
    photoId and photographer.
13. **Auto-approve in the gallery.** The original is approved again
    automatically (`visible: true`, `moderatedBy: "review"`) only when its
    EXIF time places it in exactly one event (±30 min, live times). Otherwise
    it waits in the Gallery panel for a manual event pick; a sha256 duplicate
    or an undecodable file also waits. Approval there feeds face indexing.
14. **Night auto-approve settings live in `config/relay`**, not `config/live`
    — no guest page needs them, and `updateWeddingLive` belongs to the schedule.
15. **Statuses** are `proxy`/`approved`/`uploaded`/`rejected` on the shot; the
    spec's `pending`/`indexing`/`indexed` live on the gallery doc and the face
    index, not here.

## 4. Running it locally

Add a token to `shorelines/functions/.env.local` (gitignored):

```
RELAY_TOKEN=<any random string of 24+ characters, e.g. openssl rand -hex 24>
```

The emulator logs that it can't reach Secret Manager for `RELAY_TOKEN`, then
uses the `.env.local` value — the same as `STAFF_ROSTER`. The scheduled
auto-approve is loaded but not run (there's no Pub/Sub emulator); its rule is
unit-tested as `dueForAutoApprove` and its approve path is `decideShots`, which
the callable tests cover.

Tests: `tests/unit/culling.test.ts`, `tests/functions/cameraRelay.test.ts`
(token, idempotent ingest, grouping incl. out-of-order, decide, refused
callers, `/original` into an auto-approved / unapproved gallery doc), and the
`officialShots` / `official-proxies` cases in `tests/rules/`. A dry run of the
real agent against the emulator is in `shorelines/relay/README.md` §5.

## 5. Manual production steps

1. **Blaze plan.** Scheduled functions need Cloud Scheduler, and `onRequest`
   with a secret needs Secret Manager; both need billing. The project is
   already deploying callables, so check rather than assume.
2. **Set the secret:** `firebase functions:secrets:set RELAY_TOKEN` (a long
   random string; letters and digits are easiest to paste on the laptop).
   Rotate it after the event.
3. **Deploy indexes before the functions:** `firebase deploy --only
   firestore:indexes`, and wait until they're built, or `/ingest` and
   `/wanted` fail with `FAILED_PRECONDITION`.
4. **Deploy rules:** `firestore.rules` and `storage.rules`.
5. **Storage trigger region vs bucket location.** `processGalleryPhoto` runs in
   `GALLERY_TRIGGER_REGION` (currently `asia-south1`, see the comment in
   `functions/src/index.ts`). It must be compatible with the production
   bucket's location — check the bucket in the console before deploying. The
   `relay` function and the scheduler can stay in `asia-south1` regardless.
6. **Cloud Scheduler** is created by the deploy for `autoApproveOfficialShots`
   (every 10 minutes, Asia/Kolkata). It does nothing while `autoApprove` is off.
7. **Note the `relay` URL** (console → Functions) for the laptop's `RELAY_URL`.
   It's deployed with `invoker: "public"`; the bearer token is the gate.
8. **Retention.** On the date agreed with the couple, run
   `functions/scripts/purge-rejected-shots.mjs --before <date> --bucket <bucket>`
   (dry run first, then `--delete`), delete the relay laptop's originals, and
   record the date (spec §7.3).

## 6. Open items (from spec §14)

- [ ] Exact camera bodies from every photographer, and SFTP / FTPS / FTP
      support for each.
- [ ] Which Nikon server setup works in a test: OpenSSH, other, or Windows IIS.
- [ ] Who reviews official photos on each event day, and when. At ~2 s per
      burst, ~12,000 bursts is ~7 hours of reviewing.
- [ ] Whether to switch on night auto-approve, and after how many minutes.
- [ ] Retention date for rejected previews and the relay's originals.
- [ ] Whether the couple want full-resolution originals from us or from the
      photographers (approved originals are kept under `gallery/official-…`).
- [ ] Tune the culling weights on a real sample of each photographer's bursts.
