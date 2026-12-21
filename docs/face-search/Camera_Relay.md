# Camera relay: official photographers, approve-first

How §4.6 of `docs/rekognition-face-search-setup.md` (camera FTP ingest, the
on-site relay, approve-first review, basic culling, the review screen and
failure handling) was built on this app's stack. The spec assumed Postgres,
FastAPI, Python and S3/R2; here it is Firestore, Cloud Functions in TypeScript
and Firebase Storage. Only the photographers' laptops run Python, packaged as
one program they don't have to install Python for.

> **Revised 21 Dec** — there is no venue laptop any more. Each photographer
> runs the relay on their **own** Mac or Windows laptop, with an FTP server
> built in and a revocable key of their own. §8 describes the change and why;
> the sections before it are updated to match. The old Linux setup still works
> and is an appendix of [shorelines/relay/README.md](../../shorelines/relay/README.md),
> which is also the photographers' guide.

> **Revised 9 Dec** — undo everywhere, several keepers per burst, a Bin,
> frames culled on the laptop, a `photographer` role, and night auto-approve
> on by default. §7 describes the revision; the sections before it are
> updated where they were wrong.

## 1. The flow

```
camera ──FTP/FTPS──▶ the photographer's own laptop
   (shorelines/relay/shorelines_relay.py; one login and folder per camera body)
   keeps every original on disk; scores every frame; sends a ~1600 px
   preview + scores, or for a likely reject the scores alone ("culled")
──POST /ingest──▶ `relay` function: stores the preview, groups the burst,
   suggests its keepers ──▶ officialShots/{sha1}, status "proxy" (or "culled")
──/dashboard/review──▶ decideOfficialShots
   ticked ──▶ "approved" + a photoId    unticked ──▶ "kept_in_burst"
   bin ──▶ "binned" (restorable)        rescue ──▶ the laptop sends a preview
   reopen / keep / restore undo any of it
──GET /wanted, POST /original──▶ relay sends rescued previews, and approved
   originals only
   ──▶ gallery/official-{photographer}/{photoId}, status "uploaded"
──processGalleryPhoto──▶ the ordinary gallery pipeline (EXIF time, sha256,
   metadata-free copies) ──▶ galleryPhotos/{photoId}, source "official",
   auto-approved when its camera time places it in an event
──face indexing (faceSearch.ts)──▶ indexes it once visible, like any other photo
```

## 2. How §4.6 maps to this stack

| Spec | Here |
|---|---|
| `photos` table, new columns, `proxy`/`awaiting_original`/`rejected` statuses | A separate collection, `officialShots/{sha1}`: `photographer`, `filename`, `takenAt`, `sha1`, `proxyPath`/`proxyUrl`, `thumbPath`/`thumbUrl`, `sharpness`, `lumaMean`, `clipPct`, `phash`, `groupId`, `cullScore`, `suggested` (`best`/`alternate`/`similar`/`reject`), `rejectReason`, `cullReason`, `previewWanted`, `status` (§7), `reviewedBy`, `reviewedAt`, `decidedBy` (`reviewer`/`auto`), `photoId`, `binnedFrom`/`binnedAt`/`binnedBy`, `galleryWasVisible`, `createdAt`, and after upload `originalPath`, `originalBytes`, `uploadedAt` |
| unique index on `file_sha1` | The sha1 *is* the doc id |
| S3 `proxies/{sha}.jpg` | Storage `official-proxies/{photographer}/{sha1}.jpg` + `{sha1}-thumb.jpg`, closed to every client, served by download-token URL |
| FastAPI `/internal/ingest`, `/relay/wanted`, `/relay/uploaded` | One `onRequest` function, `relay`: `POST /ingest`, `GET /wanted`, `POST /original?sha1=`, `GET /health` |
| `relay_auth` | `Authorization: Bearer <relay key>`: one per photographer, stored as a SHA-256 in `relayKeys/{keyId}` (§8). The shared secret `RELAY_TOKEN` also works, for an organiser-run relay only. Both compared in constant time |
| `/api/admin/review`, `/api/admin/review/decide` | The review screen reads `officialShots` directly through the rules; decisions go through the `decideOfficialShots` callable |
| `culling.py` background job every 20–30 s | Scores and the cull decision on the laptop (`relay_agent.py`); grouping and keeper suggestions inside `/ingest`, in a transaction, from the laptop's numbers (`functions/src/culling.ts` holds the pure logic) |
| auto-approve SQL | `config/relay` `{ autoApprove, afterMinutes, nightStart, nightEnd }` (unset = on, 60, 22:00–07:00 IST), written by `updateRelaySettings`; the `autoApproveOfficialShots` scheduled function runs every 10 minutes |
| worker picks `status='pending'` | The approved original lands under `gallery/`, which fires `processGalleryPhoto`, then the face-index trigger once the photo is visible |

Rules: `officialShots`, `officialPhotographers` and `config/relay` are
reviewer-rank read (`isReviewer()`: the `photographer` role and up), no
client write (admin included). `relayKeys` is sealed to every client, admin
included. Storage `official-proxies/**`
is closed to all clients, and the `gallery/` create rule refuses an
`official-…` folder.

Indexes (`firestore.indexes.json`): `photographer`+`takenAt` both directions
(burst neighbours), `status`+`reviewedAt` (`/wanted` with the shared token),
`photographer`+`status`+`reviewedAt` (`/wanted` with a relay key),
`status`+`suggested`+`createdAt` (auto-approve), `status`+`takenAt` (the
review screen's To review / Not picked / Culled views), `status`+`reviewedAt`
descending (Approved view), `status`+`binnedAt` descending (Bin view).

**Credit.** A published official shot reads "by <name>" in the gallery: `officialPhotographers/{slug}.displayName`, or the slug when no display name is set. Hearts on it count toward that name on the staff leaderboard.

## 3. Deviations from the spec, and why

1. **Review state is not on `galleryPhotos`.** Guests can read an approved
   gallery doc; a rejected frame's scores and preview link are the reviewers'
   only. An official photo gets a `galleryPhotos` doc only once its original
   arrives.
2. **The relay never talks to Storage.** The spec gave the laptop bucket
   credentials (boto3). Here preview and original bytes go through the `relay`
   function, so the only secret on a laptop is one bearer key, which can do
   nothing but this API, for one photographer. Costs a little function time per
   shot.
3. **Reviewer rank, not admin.** Review was couple rank (`manageGallery`,
   decision D4); since 9 Dec it is its own capability, `reviewOfficialShots`,
   for the `photographer` role, so a photographer can review without seeing
   anything else. Settings stay couple.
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
7. **Review screen semantics** — replaced on 9 Dec, see §7. Approving no
   longer rejects the rest of a burst, and every decision can be undone.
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
15. **Statuses** are `proxy`/`culled`/`kept_in_burst`/`approved`/`uploaded`/
    `binned` on the shot (§7); the spec's `pending`/`indexing`/`indexed` live on the gallery doc and the face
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

That token is for the Linux agent and the tests. For the desktop program, make
a relay key on the emulator's dashboard instead (**Relay keys**, as an admin).

Every Storage emulator on one machine keeps its files in the same
`$TMPDIR/firebase/storage/blobs`, whatever its port, and clears it when it
starts or stops. Give each instance its own `TMPDIR` if you run two at once, or
one crashes the other mid-upload.

Tests: `tests/unit/culling.test.ts`, `tests/functions/cameraRelay.test.ts`
(token, idempotent ingest, grouping incl. out-of-order, decide, refused
callers, `/original` into an auto-approved / unapproved gallery doc),
`tests/functions/relayKeys.test.ts` (the key callables; good, revoked and
wrong keys; one photographer's key against another's shots), the
`officialShots` / `official-proxies` / `relayKeys` cases in `tests/rules/`, and
the relay's own `python -m pytest` in `shorelines/relay`. A dry run of the real
program against the emulator is in `shorelines/relay/README.md` §10.

## 5. Manual production steps

1. **Blaze plan.** Scheduled functions need Cloud Scheduler, and `onRequest`
   with a secret needs Secret Manager; both need billing. The project is
   already deploying callables, so check rather than assume.
2. **Set the secret:** `firebase functions:secrets:set RELAY_TOKEN` (a long
   random string). It is still required even if every photographer uses a relay
   key: the function also derives preview tokens from it. Keep it with the
   organisers; never put it on a photographer's laptop. Rotate it after the
   event.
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
   (every 10 minutes, Asia/Kolkata). **It is on by default** (no `config/relay`
   doc = on) and acts only inside the night window; switch it off on the
   review screen if the couple don't want it.
7. **Note the `relay` URL** (console → Functions): every photographer needs it.
   It's deployed with `invoker: "public"`; the relay key is the gate.
8. **Retention.** On the date agreed with the couple, run
   `functions/scripts/purge-rejected-shots.mjs --before <date> --bucket <bucket>`
   (dry run first, then `--delete`; it deletes **binned** shots' previews and
   docs only), have each photographer hand the couple their laptop's originals
   *including* the `culled/` folder, then delete the laptop's copies, and record
   the date (spec §7.3).
9. **Deploy the composite indexes added since** (`status`+`reviewedAt` desc and
   `status`+`binnedAt` desc for the review screen's Approved and Bin views;
   `photographer`+`status`+`reviewedAt` for relay keys) before the code that
   uses them, or it fails with `FAILED_PRECONDITION`.
10. **Set up each photographer** (§8): make their relay key, send them the
    program, the relay URL and the key, and approve their dashboard access with
    the **same name** under "cameras".
11. **Revoke every relay key after the event.**

## 6. Open items (from spec §14)

- [ ] Exact camera bodies from every photographer, and whether each has FTP.
      **Fujifilm:** the X-H2 and X-H2S need the optional FT-XH file
      transmitter, sold separately. Ask early.
- [ ] A real test of every body against the program. **Nikon** says FTP servers
      running third-party software are "not supported" (Z9 manual), so a pass
      with a script proves nothing about a Nikon.
- [ ] Mac or Windows, and which chip, for each photographer's laptop.
- [ ] Who reviews official photos on each event day, and when. At ~2 s per
      burst, ~12,000 bursts is ~7 hours of reviewing.
- [x] Night auto-approve: on by default since 9 Dec, 22:00–07:00 IST, after
      60 minutes (all three settable on the review screen).
- [ ] Retention date for binned previews and the originals on the laptops.
- [ ] Tune the laptop's cull thresholds (soft < 0.35 of the burst so far;
      luma < 30 or > 40 % clipped) on a real sample: a cull hides a frame
      until someone rescues it.
- [ ] Whether the couple want full-resolution originals from us or from the
      photographers (approved originals are kept under `gallery/official-…`).
- [ ] Tune the culling weights on a real sample of each photographer's bursts.

## 7. Undo, multiple keepers and culled-on-laptop (9 Dec revision)

The couple's rule: **no image may be lost through a mis-tap.** Modelled on
Google Photos bursts — one stack per burst with a suggested cover; tick any
number of frames to keep; unticked frames stay in the stack; nothing goes
unless explicitly deleted, and deleted things go to a Bin you can restore from.

### States

| `status` | Meaning | Preview on the server | Original uploaded |
|---|---|:---:|:---:|
| `proxy` | Waiting in "To review" | ✅ | ❌ |
| `culled` | The laptop scored it a likely reject; numbers only | ❌ (until rescued) | ❌ |
| `kept_in_burst` | Not ticked when its burst was decided ("Not picked") | ✅ | ❌ |
| `approved` | Ticked; `/wanted` asks the laptop for the original | ✅ | pending |
| `uploaded` | In the gallery | ✅ | ✅ |
| `binned` | Explicitly binned; `binnedFrom` says where to restore it | either | ❌ |

`decideOfficialShots` takes lists per action; a shot outside an action's
"from" states is skipped, which makes every call idempotent and stops two
reviewers (or the auto-approve) from overturning each other:

| Action | From → to |
|---|---|
| `approve` | `proxy`, `kept_in_burst` → `approved` — or straight to `uploaded`, re-showing its gallery photo, when its original arrived before an un-approve |
| `keep` | `proxy` → `kept_in_burst`; `approved`/`uploaded` → `kept_in_burst` (un-approve) |
| `reopen` | `kept_in_burst`/`approved`/`uploaded` → `proxy` (back in the queue) |
| `bin` (`reject` is an alias) | `proxy`/`kept_in_burst`/`culled` → `binned` |
| `restore` | `binned` → `binnedFrom` |
| `rescue` | `culled` → `culled` with `previewWanted: true` |

It returns `changed: [{sha1, from, to}]`, and the review screen turns that
into the inverse decision for its Undo stack (toast, `U`, Ctrl/⌘-Z, last 20
decisions). A burst decided earlier is reopened from the Approved view.

**Un-approving never deletes.** An `approved` shot just leaves `/wanted` (it
keeps its `photoId`, so approving again publishes under the same id). An
`uploaded` shot's gallery photo is hidden exactly like the Gallery panel's
Hide — `visible: false`, `slideshow: false`, and new download tokens via
`rotateDownloadToken` so links already handed out stop working — and
`galleryWasVisible` is recorded; approving it again re-shows it only if it was
showing. A gallery photo still `processing` can't be hidden yet: the shot is
skipped and the reviewer retries. If a reviewer un-approves while the laptop's
upload is in flight, `/original` still records `originalPath` but leaves the
shot's state alone; `processGalleryPhoto` then doesn't treat the file as
official (its shot isn't approved), so it waits hidden in the Gallery panel
as an ordinary unapproved upload. Nothing is lost.

### Several keepers per burst

`suggestForGroup` names one `best` frame (the cover, gold outline) and up to
two `alternate` frames: sharp (≥ 0.8 of the burst's sharpest), scoring within
0.15 of the best, not flagged, and ≥ 6 pHash bits from every other keeper — a
different moment, not the same frame twice. Keepers are what the screen ticks
first and what auto-approve takes; the reviewer can tick any number. Approving
a burst sends the ticked frames; the unticked ones become `kept_in_burst`.

Night auto-approval rechecks the burst in the decision transaction. Only
frames still in `proxy` can move. Every waiting keeper must have waited the
full delay, measured from preview arrival (`rescuedAt` for rescued frames).

The laptop follows the `next` cursor from `GET /wanted` as `?after=` on the
next poll. It wraps to the oldest approval after the last page. The cursor
contains the review timestamp and shot ID, so tied approvals and withdrawn
shots at page boundaries cannot block later originals.

### Culled on the laptop

The laptop scores every frame (`relay_agent.py`: Laplacian sharpness, mean
luma, clipping, pHash — numpy and Pillow, no OpenCV). It culls a frame as
`exposure` when very dark or blown, or `soft` when under 0.35 of the sharpest
frame of its burst *so far* (the same thresholds as `culling.ts`). A culled
frame's `/ingest` carries `culled: true`, `cull_reason` and the numbers, **no
`proxy_b64`** (the server refuses one); it is stored as `culled`, grouped into
its burst like any frame, is never a keeper, and doesn't set the burst's top
sharpness. The review screen shows it as a "Culled — on the laptop" tile.
**Rescue** sets `previewWanted`; `/wanted` lists it first as
`kind: "preview"`; the laptop re-sends the full ingest body with a preview;
the server attaches it, re-ranks the burst, and the frame is `proxy` again.

On the laptop a culled original stays in `ORIGINALS_DIR` until its
photographer has sent nothing for 30 minutes (that only marks the session
finished), then moves to `ORIGINALS_DIR/culled/<photographer>/`. The agent
never deletes; the culled folder is handed to the couple with every other
full-size file.

**Server-side scoring: kept as ranking only, no fallback scorer.** The server
never measured pixels (the laptop always sent the numbers); what it still does
is rank a burst from those numbers — best, alternates, flags — because only it
sees the whole burst, including frames that arrive later or out of order. An
old agent that doesn't send `culled` simply never culls: every frame arrives
with a preview and is reviewed as before.

### Night auto-approve, on by default

`config/relay` unset means on: inside 22:00–07:00 IST (configurable), any
burst whose keepers have waited 60 minutes is decided the way "Approve
suggested" would — every keeper `approved`, the burst's other waiting frames
`kept_in_burst` — with `decidedBy: "auto"` and `reviewedBy: "auto"`. The
screen marks them "auto" (and can filter to them) and they undo like any
decision. Tested through `runAutoApprove`, the scheduled function's body,
called directly against the emulator.

### Roles

A `photographer` role for the people who took the photos (added as rank 1,
since 11 Dec a lane outside the ladder; the ranks are coordinator 2, couple 3,
admin 4). Its only capability is `reviewOfficialShots` (the review screen, the
dashboard panel, `decideOfficialShots`, reading `officialShots` /
`officialPhotographers` / `config/relay`). Coordinators can review too. Settings (`updateRelaySettings`,
`updateOfficialPhotographer`) are couple rank. See Roles_and_Access.md.

### Photo credits

`officialPhotographers/{slug}.displayName` is set to the slug on a
photographer's first ingest (never overwriting a chosen name) and renamed by
the couple from the review screen's Photographers list
(`updateOfficialPhotographer`, 1–60 characters). The gallery reads it for its
"by …" credit.

### Retention

`purge-rejected-shots.mjs` (dry run by default) now selects `status ==
"binned"` only, by `binnedAt`, and re-reads each doc before deleting it so a
shot restored mid-run survives. Not picked, culled and approved shots are
never its business. Any pre-revision `rejected` docs (test data only) are
shown nowhere and purged by nothing.

## 8. Each photographer's own laptop (21 Dec revision)

### Why

The first design had one Linux laptop at the venue, set up and looked after by
the organisers. There won't be one. Photographers bring their own machines,
Mac or Windows, so the relay had to:

- run on either without anyone installing Python or setting up an SFTP server;
- hold nothing that could affect anyone else if the laptop is lost or copied.

### The program

`shorelines_relay.py`, built with PyInstaller into one file per platform.

- **An FTP server inside it** (pyftpdlib), plain FTP and FTPS on one port, with
  a self-signed certificate made on first run. Port 2121 by default, so no
  admin rights are needed.
- **One login per camera body**, each locked to its own folder. Passwords are
  generated, shown once and stored only as hashes.
- **The same culling and upload code** as before (`relay_agent.py`), with a
  second folder layout: `inbox/<body>/` for one photographer.
- **Everything in one per-user folder.** Nothing is ever deleted from it, or
  from a card. It warns below 20 GB free and refuses uploads below 2 GB, so the
  camera keeps them.

### Relay keys

The laptops aren't the organisers', so the shared `RELAY_TOKEN` must never be
on one: it can post as anybody, and replacing it cuts everyone off at once.
Each photographer gets a key instead, `srk_<keyId>_<64 hex>`.

| | |
|---|---|
| Stored | `relayKeys/{keyId}`: `photographer`, `keyHash` (SHA-256 of the key), `createdAt`, `createdBy`, `createdByIdentity`, `revokedAt`, `revokedBy`, `lastUsedAt` (to the minute). Never the key |
| Made, listed, revoked | `createRelayKey`, `listRelayKeys`, `revokeRelayKey`: admin rank, from the dashboard's **Relay keys** panel (`manageRelayKeys`). The key is returned once |
| Rules | Sealed to every client, admin included |
| Revoking | Takes effect on the key's next request: the doc is read every time. There is no un-revoke |
| Limit | 50 active keys |

What a key can do in the `relay` function:

| Route | With a relay key | With `RELAY_TOKEN` |
|---|---|---|
| `GET /health` | Also returns the photographer's name | `ok` only |
| `POST /ingest` | Filed under the key's photographer. Naming anyone else, or sending a shot that is already someone else's: 403 | The request names the photographer |
| `GET /wanted` | Only that photographer's shots | Everyone's |
| `POST /original` | Another photographer's shot: 403 | Any |

A refused key doesn't lose photos. The laptop keeps receiving, stops sending,
asks `/health` once a minute, and carries on if the key is accepted again.

### Giving a photographer access

Two separate things, and **the name must be the same in both**:

1. **The key, for their laptop.** Dashboard → Relay keys → a name such as
   `anil` → Create. Copy it and send it to them privately with the relay URL
   and the program.
2. **The account, for reviewing.** They sign in at `/dashboard` and press
   **Ask for access**. An admin approves them as a photographer, with `anil`
   under "cameras".

An account sees only the names in its cameras list. If the two differ, the
photos arrive but the photographer's review screen is empty.

### Network

A small travel router, one per photographer or one shared, is recommended over
a laptop hotspot or the venue's Wi-Fi. A hotspot can switch itself off or change
the laptop's address, and venue Wi-Fi often stops devices reaching each other.
Plain FTP is acceptable on a private router; on any network with strangers on
it, use FTPS, because plain FTP sends the camera's password unencrypted.

### Installing

The builds are unsigned, so both systems warn on first run. The steps are in
the README §3. Since macOS 15, right-click → Open no longer gets past
Gatekeeper; it takes System Settings → Privacy & Security → Open Anyway, or
`xattr -d com.apple.quarantine`. Signing would need a paid Apple Developer
account and a Windows certificate.

### Sources checked (21 Dec 2026)

- Nikon Z8, [Connect to FTP server](https://onlinemanual.nikonimglib.com/z8/en/nwm_connect_to_ftp_server_354.html):
  auto upload, delete after upload, PASV mode, `ROOT.CER`.
- Nikon Z9, [FTP servers](https://onlinemanual.nikonimglib.com/z9/en/ftp_servers_connecting_via_ethernet_or_wlan_67.html):
  FTP/SFTP/FTPS, ports 32768–61000, third-party server software not supported.
- Fujifilm X-H2, [Uploading files via FTP](https://fujifilm-dsc.com/en/manual/x-h2_connection/overview_usage/ftp_upload/index.html):
  needs the optional FT-XH.
- Apple, [Gatekeeper change in macOS Sequoia](https://developer.apple.com/news/?id=saqachfa)
  and [Open Anyway](https://support.apple.com/en-us/102445).
