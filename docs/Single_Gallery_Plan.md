# Single wedding gallery — plan

*Draft, 7 Dec 2026. Branch `feat/single-gallery`, local only. Nothing here ships until it has been read and approved.*

## 1. What changes, in one paragraph

Guests stop choosing an event when they upload. Every photo goes into **one gallery for the whole wedding**. The app sorts a photo into an event **only when it is sure**: the photo carries its camera's own capture time, names the phone or camera that took it, and that time falls inside one event's window. Everything else sits in an **"Uncategorized"** section. Nothing is guessed. Originals are kept untouched for the couple. Guests and the slideshow see smaller copies made on the server, sharp enough for a phone or a 1080p projector.

## 2. Why

- **Per-event albums are hard to maintain.** Guests pick the wrong album, or don't pick at all. Each album needs its own visibility switch (`albumSettings/{eventId}`), and a moved ceremony leaves photos in the wrong folder.
- **Sorting is derived, not tagged.** The event a photo belongs to is worked out every time the gallery is read, from its capture time and the *live* event times, the same way `mealsForEvents` works out meals. If the couple move the Mehendi from the dashboard, its photos move with it. Nothing stored goes stale.

## 3. The sorting rule

A photo is placed in an event only if all of these hold. Otherwise it is **Uncategorized**.

| # | Check | Why it matters |
|---|---|---|
| 1 | The file has an EXIF `DateTimeOriginal` | This is set when the shutter fires. It is not changed by saving, sharing or re-uploading. No other date field is used. |
| 2 | The file names a `Make` or `Model` | This separates a real camera photo from an exported, edited or screenshot copy. |
| 3 | The capture time falls between an event's start minus a margin and its end plus a margin (default **30 min**) | Gaps between events, such as dinner or getting ready, stay Uncategorized rather than being forced into the nearest ceremony. A camera with its clock set wrong usually lands months away and fails this check too. |
| 4 | That event is visible to guests | A photo from a hidden event's window shows as Uncategorized for guests. Staff still see the real event. |

**Time zone:** recent iPhones and most current Androids write `OffsetTimeOriginal`, so their time is exact. Where it is missing, India time (+05:30) is assumed. Everyone is in Gopalpur, so that is safe.

**What is deliberately not used for sorting:**
- the file's own date
- the upload time
- the file name. WhatsApp's `IMG-…-WA0012.jpg` names exist only on Android and carry the *received* date.

The upload time is still stored. The dashboard can show it as a hint ("uploaded during the Sangeet") if the couple want to sort the Uncategorized pile by hand later.

**Location is not needed** and isn't read. The copies guests see have all metadata stripped (see §5), so a guest's GPS position never reaches other guests. It survives only in the original, which only the couple see.

**Today's six windows**, from `wedding.config.ts`, with the live overlay applied at read time:

| Event | Window (IST) |
|---|---|
| Engagement | 28 Dec, 17:00–18:30 |
| Haldi | 29 Dec, 08:00–10:00 |
| Mehendi | 29 Dec, 13:00–15:00 (hidden from guests by default) |
| Sangeet | 29 Dec, 18:30–21:30 |
| Wedding | 30 Dec, 10:00–14:00 |
| Reception | 30 Dec, 18:30–21:00 |

A photo sorted under a hidden event is still sorted there. Staff see it in that section; guests don't see it at all until the event is un-hidden.

None of the windows come within an hour of each other, so a 30-minute margin can't make two events overlap. The sorter should still refuse to place a photo that matches two events, in case times are moved later.

## 4. Step 0: the device test (do this first)

The rule depends on one thing I haven't confirmed. **Do phone browsers keep `DateTimeOriginal` and `Make`/`Model` when a photo goes through a web page's upload button?** As far as I know they do:
- iOS Safari converts the iPhone's HEIC photos to JPEG and may remove location.
- Android's photo picker removes location.

Neither should touch the capture time, but this is unverified.

**Test:**
1. Make a one-file HTML page with `<input type="file" accept="image/*" multiple>` that reads each chosen file in the browser with `exifr` and prints:
   - the fields above
   - `OffsetTimeOriginal`
   - `file.type`
   - the size and the pixel dimensions

   Nothing is uploaded. What the page receives is exactly what the app would upload.
2. Open it on:
   - an iPhone in Safari, and again from the home-screen-installed app
   - an Android phone in Chrome
3. On each, pick three photos: one taken on that phone, one received on WhatsApp, and one screenshot.

**Expected:** the camera photo shows a time and a make, and the WhatsApp copy and the screenshot show neither.

**Also record whether iOS hands over HEIC or JPEG.** This decides the HEIC handling in §5.

**If the camera photos lose their time, stop.** Almost everything would land in Uncategorized, and the plan needs rethinking: probably reading EXIF in the browser before upload, where it may still be intact.

## 5. Storage, data and the processing function

### Storage paths

| Path | Who writes | Who reads |
|---|---|---|
| `gallery/{ownerUid}/{photoId}`: the untouched original | The guest, own uid only. Images only, under **25 MB**, raised from 15 because 48 MP iPhone JPEGs get close. | Couple rank, plus coordinators with a photo grant, through a callable. |
| `gallery-derived/{photoId}/display.jpg`: about **2048 px** on the long edge, quality around 85 | Admin SDK only | Anyone with the token URL; see below. |
| `gallery-derived/{photoId}/thumb.jpg`: about **480 px**, quality around 75 | Admin SDK only | As above. |

The old `photos/{eventId}/…` rule stays until any existing objects are dealt with (§10). Then it is removed.

### One Firestore doc per photo: `galleryPhotos/{photoId}`

Written only by the processing function. There are no client writes.

```
ownerUid          string
originalPath      string            // gallery/{ownerUid}/{photoId}
status            "processing" | "ready" | "failed"
uploadedAt        Timestamp
capturedAt        Timestamp | null  // only when checks 1–2 pass
capturedAtOffset  "exif" | "assumed-ist" | null
camera            { make, model } | null
width, height     number
sha256            string            // of the original, for de-duplication
duplicateOf       string | null
visible           boolean           // guest-visible; see decision D1
slideshow         boolean           // starred for the projector; see D1
thumbUrl, displayUrl   string       // token URLs for the derived copies
```

There is no `eventId` field on purpose. The event is derived when the gallery is read (§3).

The original's URL is **not** stored here, because guests can read these docs. Staff get originals through a callable, the same way `listEventPhotos` works today.

### `processGalleryPhoto`: a Storage trigger (`onObjectFinalized`) on `gallery/`

1. Reads the original's EXIF with `exifr`, and decides `capturedAt` by checks 1–2.
2. Makes `display.jpg` and `thumb.jpg` with `sharp`, which:
   - turns the image upright from its EXIF orientation first
   - strips all metadata from the copies
3. Writes each derived copy with a download token. This avoids the `listEventPhotos` pattern of a `getMetadata` call per file on every listing, which is slow at a few thousand photos.
4. Hashes the original. If an earlier photo has the same hash (the same file uploaded twice), it sets `duplicateOf` and keeps the duplicate out of the gallery. WhatsApp recompresses images, so its copies won't match. That is accepted.
5. Sets `status: "ready"`, or `"failed"` with the original still kept.

**Runtime details:**
- 2 GiB memory, so decoding a 48 MP image is safe.
- New dependencies in `functions/package.json`: `sharp` and `exifr`.

**HEIC:** the `sharp` build on Cloud Functions can't decode HEIC. If the device test shows iOS uploads JPEG, this never comes up. If not, the photo still gets its capture time, because `exifr` reads HEIC metadata. It is marked `failed` for previews, kept as an original for the couple, and the guest sees "saved, no preview".

**Region:** the trigger must run in a region compatible with the Storage bucket's location. **Check the bucket's location before deploying.** It may not be `asia-south1`, where every other function runs.

### Rules

**Firestore `galleryPhotos`:**
- `get`/`list` is allowed for:
  - the owner, on their own docs ("My uploads", including still-processing ones)
  - staff
  - any signed-in user, where `visible == true && status == "ready"` and the gallery switch is on. The switch is read from `config/live` with `get()`.
- No client writes.

**Storage:**
- the `gallery/` write rule as in the table above
- no client reads on `gallery/` below couple rank
- `gallery-derived/` is closed to clients and served by token URL

**Hiding a photo** sets `visible: false` *and* replaces the token on its derived copies, so links already handed out stop working. **Deleting** removes the original, both copies and the doc.

## 6. Guest screens (`/photos`)

### Upload
- **The event picker goes.** Guests just choose photos, many at once.
- **Retry queue:**
  - each file shows its own progress and state
  - failed files retry by themselves with backoff
  - a "Keep this page open" note shows while uploads run
- Resumable uploads (`uploadBytesResumable`) already survive brief drop-outs.
- Holding the queue in IndexedDB, so it survives the app being closed, is a follow-up, not part of v1.
- **"My uploads" strip:** read from the guest's own `galleryPhotos` docs, showing a thumbnail once processing finishes (usually a few seconds).
- **Upload window:** today `/photos` opens only while `isWeddingLive`, which ends at the Reception's close. Guests post most of their photos *after* that. The window should run past the weekend; see decision D2.

### Gallery
- **One page, in sections**, in this order:
  - the guest's own events in order
  - the other visible events
  - "Uncategorized", given a friendlier title such as "More from the weekend"
- **"Mine" filter.**
- **Images:** thumbnails in a grid, and the 2048 px copy on tap.
- **When the switch is off:** guests see "The gallery opens soon" and can still upload.
- **Photographer link:** a card linking to the professional photographer's gallery (fotoowl), from a new `photographerGalleryUrl` field in `config/live`. It is shown only when the URL is set. See §9.

All strings go through `next-intl` in all four languages, as usual.

## 7. Staff screens

### Dashboard "Gallery" panel
This replaces `PhotoAlbumsPanel` and the per-event `albumSettings` switches.
- **Gallery open / closed:** one switch, held in `config/live` and saved through `updateWeddingLive`.
- **Grid by section**, with a count per section. Staff see the real event even for hidden events.
- **Per photo:**
  - hide / show
  - star for the slideshow
  - delete
  - open the original
- **Hint on Uncategorized photos:** "uploaded during {event}".

### Slideshow: `/dashboard/slideshow`
- **A full-screen page for a laptop on a projector or TV.** It follows the same pattern as the DJ display on Mallayya's branch.
- **Plays the 2048 px copies.** It preloads the next image and listens live, so new photos join the rotation as they arrive.
- **Which photos it plays** depends on decision D1.

### Export for the couple
- **A local script**, `shorelines/functions/scripts/export-gallery.mjs` (see §13), run by an admin. It is not a button: zipping gigabytes inside a Cloud Function would hit time and memory limits.
- **Output:**
  - a folder of originals per section, named by capture time, e.g. `Sangeet/2026-12-29_19-42-10_ab12.jpg`
  - a CSV with every photo's capture time, its source, its upload time and its section

### Access
- **No new access model:**
  - couple and admin view everything
  - coordinators view only with an existing `staffPhotoAccess` grant
- **Who can moderate** is decision D4.
- **Capabilities:**
  - `manageAlbums` is renamed `manageGallery`
  - the three-way rank duplication (roles.ts, functions, both rules files) is updated together, as always

## 8. Order of work, and what can wait

Only the upload side has to exist before 28 December. Sorting is derived from data the upload already captures, so the gallery, the export and even the sorting can be finished after the wedding without losing anything.

| # | Step | Needed by the 28th? |
|---|---|---|
| 0 | Device test (§4) | **Yes.** It decides whether the plan holds. |
| 1 | New `gallery/` path, rules, trigger and `galleryPhotos` docs | **Yes** |
| 2 | Upload screen: no event picker, retry queue, "My uploads", longer window | **Yes** |
| 3 | Staff Gallery panel (hide, delete, star, open switch) | **Yes**, if guests can see anything during the weekend |
| 4 | Slideshow page | Only if the couple want it on the day |
| 5 | Guest gallery with sections | No. It can open after the wedding. |
| 6 | Export script | No |
| 7 | Retire `albumSettings`, `setAlbumVisibility`, `listEventPhotos`, `PhotoAlbumsPanel` and the old `photos/` rule | No. Do it after any old objects are moved. |

**Tests, alongside steps 1–3:**
- **Rules tests:**
  - a guest can't write another uid's path
  - a guest can't read hidden or closed-gallery docs
  - no client writes to `galleryPhotos`
- **Trigger test** against the emulator, with fixture images:
  1. EXIF with an offset
  2. EXIF without an offset
  3. metadata stripped, WhatsApp-style
  4. a time but no make or model
  5. a time outside the weekend
  6. a duplicate
  7. a HEIC file
- **Sorting tests:** the sorting function is pure, so it is unit-tested directly, including margins, hidden events and moved times.

## 9. Other people's work this touches

- **Vedha / fotoowl.** The Stage 2 plan gives the photo library to Vedha with fotoowl.ai. This plan covers **guest uploads only**. The photographer's pictures and face search stay with fotoowl, linked from the gallery. **Confirm with Vedha before building that this doesn't duplicate what fotoowl is set up to do**, and whether fotoowl can take our guests' originals as well.
- **Mallayya's `feat/song-queue-voting`:**
  - It renumbers the role ranks in `firestore.rules`, `storage.rules` and `roles.ts`, adding `dj` at 1.
  - It changes `syncRole`'s `photoAccess` to require coordinator rank or above.
  - This branch edits the same files, so whichever merges second resolves the ranks. Nothing difficult, but it must not be done carelessly.

## 10. Existing photos

I don't know whether any guest photos are already stored under `photos/{eventId}/…` in the live project; it may only hold test uploads. **Check before step 7.**

If there are real ones, a one-off script copies each into `gallery/`. The trigger then processes it like any other upload. The folder it came from is kept as a staff-only hint, not used for sorting, because a guest picked it and it isn't "sure".

## 11. Decisions for you

| | Question | My recommendation |
|---|---|---|
| **D1** | Do new photos appear to guests immediately, or only after a staff member approves them? And the slideshow? | **Gallery: immediately, with staff able to hide. Slideshow: starred photos only.** Uploads are open to anyone with the link, and a projector in front of family is the wrong place to learn that. |
| **D1 (revised 9 Dec)** | — | **Approval-first.** Nothing a guest uploads reaches other guests until staff approve it, and approval needs an event, so guests never see Uncategorized. Replaces the row above. |
| **D2** | When can guests upload? | **From the Engagement (28 Dec, 17:00) to 15 January.** The end date goes in `config/live` so it can be moved without a redeploy. |
| **D3** | When does the gallery open to guests? | **A switch the couple flip, closed by default.** |
| **D4** | Who can hide, delete, star and open the gallery? | **Couple rank and above.** Today's `manageAlbums` is admin-only, but hiding a bad photo at 10 pm can't wait for whoever has the laptop. Coordinators with a grant stay view-only. |
| **D5** | Margin around each event | **30 minutes**, as a constant. Make it runtime-editable only if the couple ask. |
| **D6** | Show the uploader's name on photos? | **No.** Most uploaders are anonymous sessions, and the gallery is about the photos. "Mine" covers the guest's own. |
| **D6 (revised 9 Dec)** | — | **Yes: "by <name>".** A guest is asked once, prefilled from their reply, and can leave it blank. Official shots carry the photographer's display name. Staff see a most-loved photographers list; guests don't. |
| **D7 (9 Dec)** | How long are photos kept? | **Three months (to 30 March 2027).** Longer is a paid extension, set by an admin on the Gallery panel. |

## 12. Cost, roughly

- **Storage:** a few thousand originals at around 5 MB each is in the tens of GB. Storing that costs in the order of a dollar or two a month. Guests browsing see thumbnails and 2048 px copies, so download traffic stays small.
- **Processing:** one function run per photo, a few seconds at 2 GiB. A few thousand photos should fit inside the monthly free allowance, or come close.

Treat these as estimates and check them against the Firebase pricing page before launch.

## 13. As built: where the code differs from this plan

- **Guests see only their own tier's events as sections.** Photos placed under an event outside their tier are left out of their view. Uncategorized is never shown to guests (see the approval note below). §6 said "then the other visible events"; that would have told a reception-only guest which ceremonies they weren't invited to.
- **Uploads can't be overwritten.** The Storage rule is create-only (`resource == null`). A failed upload is retried under a fresh photo id rather than over the same path.
- **Hiding a photo re-creates its copies.** That is how the old link is killed. The Storage emulator appends download tokens on `setMetadata` instead of replacing them, so the old URL kept working. Verified: the old link returns 403 after a hide, and the new one returns 200.
- **The client's default bucket is now `<project>.appspot.com`** unless `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` is set. The trigger listens on the default bucket. Before this fix, uploads from the browser landed in a bucket the trigger never saw.
- **Export file names use India time**, not UTC.
- **Export for the couple** is `shorelines/functions/scripts/export-gallery.mjs`: a folder of full-size files per event, plus "Guest favourites" ordered by hearts (`--no-favourites` skips it, `--skip-hidden` leaves hidden photos out). It reads the manifest CSV downloaded from the Gallery panel, and can be re-run:
  ```bash
  GCLOUD_PROJECT=<project> node functions/scripts/export-gallery.mjs --manifest <csv> --out <dir> --bucket <bucket>
  ```
- **Photo credits (D6 revised).** `setGalleryCredit` stores the name in `galleryCredits/{uid}` and stamps `credit` on the guest's photos. The Lightbox shows it. The leaderboard on the Gallery activity panel counts hearts on visible photos and ignores a guest hearting their own. It is credit by self-declared name: nothing stops a guest typing someone else's.
- **Retention (D7).** After `config/live.galleryKeepUntil` guests lose the gallery, Find me and full-size downloads, and the Firestore rule refuses the guest feed. **Nothing is deleted automatically.** Run the export first, then:
  ```bash
  GCLOUD_PROJECT=<project> node functions/scripts/purge-gallery.mjs --bucket <bucket>            # dry run
  GCLOUD_PROJECT=<project> node functions/scripts/purge-gallery.mjs --bucket <bucket> --delete   # refuses before the keep date
  ```
  It removes the photos, their copies, the review previews, face and heart records, and credit names. It does not touch the Rekognition collection, the activity log or voice memories. Download links already handed out stop working only once the files are deleted. No payment is collected in the app.
- **Approval-first (D1 revised).** Every upload starts with `visible: false`. Staff approve from the Gallery panel, which opens on a "Waiting for approval" filter and can approve every waiting photo that already has an event in one go. `approve` refuses a photo with no event, so an Uncategorized photo needs its event picked by hand (stored as `eventOverride`, which wins over the camera time) or it stays out. The uploader still sees their own photos under "Your photos", marked "Waiting for the couple" or "Not in the gallery".
- **Step 7 is done: the per-event albums are retired.** `albumSettings`, `setAlbumVisibility`, `listEventPhotos`, `PhotoAlbumsPanel`, `src/lib/firebase/photos.ts` and the `photos/` Storage rule are gone. The live project's `photos/` folder was **not** checked first (§10). Anything stored there is still in the bucket, reachable from the Firebase console, but no longer from the app.
- **`manageAlbums` (admin) became `manageGallery` (couple).** The Gallery panel replaced the old Photo albums panel.

---

*Related:* [`Stage_2_Status_and_Plan.md`](Stage_2_Status_and_Plan.md) · [`Roles_and_Access.md`](../Roles_and_Access.md) · `shorelines/functions/src/index.ts` (`listEventPhotos`, `setAlbumVisibility`) · `shorelines/storage.rules`
