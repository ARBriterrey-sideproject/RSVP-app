# Gallery extras: activity log, favourites, downloads, the table-card QR, and analytics

The setup doc's §6.1 (`docs/rekognition-face-search-setup.md`), built on our stack. That doc assumes Postgres, FastAPI and S3; this one says what each piece became here and why. Privacy and retention follow its §7.

Branch `feat/gallery-extras`, on top of the single gallery (`docs/Single_Gallery_Plan.md`).

---

## 1. What maps to what

| §6.1 item | Spec (Postgres / FastAPI) | Here |
|---|---|---|
| 6.1.1 event log | `gallery_events` table, `log_event()` on an autocommit connection | `galleryEvents/{auto}`, a **rules-validated direct client `create`** (`src/lib/firebase/galleryExtras.ts` `logGalleryEvent`), plus a server-side `logGalleryEvent` in `functions/src/galleryExtras.ts` for full-size downloads |
| face searches | `search_log` | `faceSearchLog/{auto}`, written by the face-search module; **only read** here |
| 6.1.2 common QR | `segno` on the command line | The dashboard's "Gallery activity" panel draws it with the installed `qrcode` package (error correction H) and downloads a print-ready SVG; the code points at `https://amrutashubham.com/join`, which opens `/photos?src=qr` while the galleries are open; that page logs `qr_open` once per tab session |
| 6.1.3 download control | `gallery_settings` row, `/api/photos/{id}/download` returning a presigned URL | Two `config/live` flags, `downloadsEnabled` (default **on**) and `originalDownloads` (default **off**), couple rank, through `updateWeddingLive`. Web size = the existing 2048 px display copy, fetched as a blob. Full size = the `getGalleryDownload` callable, returning a Firebase download-token URL |
| zip of favourites | `/api/favourites/zip` | **Not built** (the brief said skip it; the spec says cut it first) |
| 6.1.4 favourites | `favourites` table, `on delete cascade` | `galleryFavourites/{uid}_{photoId}`, direct client create/delete checked by rules; `onGalleryPhotoDeleted` trigger is the cascade |
| 6.1.5 analytics | `/api/admin/analytics`, SQL | `getGalleryAnalytics` callable (couple rank, Admin SDK), pure arithmetic in `functions/src/galleryActivity.ts`; panel `GalleryActivityPanel.tsx`, capability `viewGalleryAnalytics` |

### Why direct writes for the log and the hearts

Everything sensitive in this app goes through a callable. These two don't, deliberately: a heart or a page view carries nothing sensitive, and a callable round trip per tap costs the guest more (and costs more) than the data is worth. The rules check everything a rule can:

- `galleryEvents`: `uid == auth.uid`, `kind` from the fixed list, `createdAt == request.time`, only the keys `uid, kind, photoId, meta, createdAt`, `photoId` null or photo-id shaped, `meta` only `src` (≤ 24 chars) and `size` (`'web'` only). No read, update or delete from any client, admin included.
- `galleryFavourites`: id must be `{auth.uid}_{photoId}`; create only when `galleryPhotos/{photoId}` exists, is `visible` and `ready`; a guest reads, lists and deletes only their own; no update.

What a rule can't stop is a guest adding rows. So every "guests" figure in the analytics is a **distinct uid count**, which a scripted guest can't push past one, and original-size downloads are logged **by the server**, not the client (the rules refuse a client `size: 'original'`). Raw `downloads` and `view` totals could still be padded by someone determined; treat them as indicative.

Logging is fire and forget: `logGalleryEvent` returns nothing to await and swallows every failure, so a refused or offline write never breaks the action it describes.

### Where each event is logged

| kind | where |
|---|---|
| `qr_open` | `PhotosScreen`, when `/photos?src=qr` and a uid exists; once per tab session (sessionStorage) |
| `gallery_open` | `PhotosScreen`, when the gallery view is showing; once per tab session |
| `view` | `Lightbox`, each photo once per tab session |
| `favourite` / `unfavourite` | `setFavourite`, after the write succeeds |
| `download` (`size: web`) | `DownloadControls`, after the save |
| `download` (`size: original`) | `getGalleryDownload`, server-side |
| `upload` | `useUploadQueue`, on a successful upload |

A QR scan while `/photos` is still locked (before the weekend, gallery closed) renders `EventModeLocked` and is **not** counted. The table cards are for the weekend, when the tab is open, so this was left alone rather than adding a client island to the shared locked screen.

---

## 2. Downloads

**Web size.** The display copy the guest is already looking at, so it needs no server call: the switch decides only whether the button is offered. `savePhoto` fetches it as a blob and saves through `<a download>` (the attribute is ignored on a cross-origin link). If the fetch fails it opens the photo in a new tab; if the browser blocks that pop-up too (Safari, once the tap is a few seconds old), the Lightbox shows a plain "Open the photo to save it" link.

**Full size.** `getGalleryDownload({ photoId })`: signed-in caller (anonymous is fine), `downloadsEnabled && originalDownloads`, the gallery open, and the photo `visible` and `ready` — the same conditions under which a guest can see it at all.

**Deviation: it is not the untouched original.** The brief said to return the original's token URL, copying `getGalleryOriginal`. I didn't, for two reasons:

1. The original keeps every EXIF tag the phone wrote, **GPS position included**, plus the device model. That is why `processGalleryPhoto` never stores it where guests can read it.
2. The original has one download token, shared with staff, that is never rotated. A link handed to a guest would keep working after the couple hide the photo.

Instead the callable makes, once per photo, a full-resolution JPEG (quality 92, orientation applied, **no metadata**) at `gallery-derived/{photoId}/full.jpg`, with its own token, and returns that. `onGalleryPhotoHidden` deletes it when the photo is hidden (killing every link already given out, the same promise `moderateGalleryPhoto` keeps for the display copy), and `onGalleryPhotoDeleted` deletes it with the photo. The next request after a re-approval makes a fresh one. HEIC originals the runtime's sharp can't decode come back `unavailable`, and the client saves the web size instead, saying so.

The callable runs at 2 GiB like `processGalleryPhoto`, since the first request for a photo decodes the original.

**When downloads are off,** the Lightbox shows "Downloads are paused by the hosts." in place of the buttons. If the switch flips while a guest has the page open, the full-size call is refused and the note appears; the web-size button stays until their next page load (the config is read through the 60-second cache), which is acceptable for a switch that can't stop screenshots anyway.

The old "Open full size" link in the Lightbox is replaced by these controls on the gallery. It is still rendered when a screen uses the Lightbox without passing `downloads`.

---

## 3. Favourites

A heart on every grid tile and in the Lightbox, filled at once and written after (`useFavourites`; Firestore's latency compensation covers the rest, and a refused write rolls back when the snapshot does). A **Favourites** chip sits next to Everyone's / Mine. The chip filters the live guest feed, so a hearted photo that is later hidden drops out by itself; its heart document stays, so it returns if the photo is re-approved.

Favourites are keyed to the uid. A guest who hearts photos anonymously on `/photos` and later verifies their phone on `/rsvp` gets a different uid and loses those hearts, the same as "Mine" does today.

---

## 4. The table-card QR

The Gallery activity panel shows the code for `https://amrutashubham.com/join` and a **Download SVG for print** button: 60 mm wide, error correction H, a 4-module quiet zone, dark on white, with "Scan to find your photos" and the address under it. The printed address is `amrutashubham.com/join`.

`/join` signs the guest in, then opens `/photos?src=qr` while the galleries are open and `/today` otherwise. Where it leads is decided by the page, so the printed code never has to change. The address is fixed in `src/lib/site.ts`: a code downloaded from a staging or local dashboard still points at the live site.

Before printing a batch, test it on a recent iPhone, a mid-range Android phone and inside WhatsApp's in-app browser (setup doc §6.1.6).

---

## 5. The Gallery activity panel

Couple rank (`viewGalleryAnalytics` in `roles.ts`, mirrored by the callable). Registered in `DashboardHome.tsx` right after Gallery. Loaded on open and on Refresh; not live.

- **Tiles:** guests via the QR, guests who opened the gallery, guests who downloaded, downloads (standard / full size), favourites (and from how many guests), face searches (and by how many guests), searches that found photos (matches > 0 over all searches — "found at least one", not "found the right ones").
- **By day**, India time: uploads (from `galleryPhotos.uploadedAt`, so uploads from before logging existed still count), downloads, searches and their success rate.
- **Most favourited:** top 20 with thumbnails and the credit name; hidden ones dimmed and labelled.
- **Most-loved photographers:** top 10 by hearts on visible photos, a guest's hearts on their own photos left out. Guests never see this list.
- **Photo pipeline:** total, by `status`, approved / waiting / hidden, and by `faceStatus` once the face-search module writes one.

It reads the four collections whole, with field masks. At under a thousand guests that's a few thousand small documents per open: cheaper and simpler than keeping counters right. If it ever gets slow, pre-aggregate the per-day table first.

---

## 6. Retention (setup doc §7.3)

| Item | Retention |
|---|---|
| `galleryEvents` | 90 days after the event, then aggregate counts only |
| `galleryFavourites` | 90 days after the event, or with a guest's data request |
| `gallery-derived/{id}/full.jpg` | Deleted on hide and on delete; otherwise with the rest of the gallery |
| The photos themselves and credit names | Until `config/live.galleryKeepUntil` (default 30 March 2027), then `functions/scripts/purge-gallery.mjs`; see Single_Gallery_Plan §13 |
| `faceSearchLog` | The face-search module's (§7.3: 90 days, counts only) |

`functions/scripts/purge-gallery-activity.mjs` does it. Dry run by default:

```bash
node functions/scripts/purge-gallery-activity.mjs --project shorelines-rsvp-app          # what it would do
node functions/scripts/purge-gallery-activity.mjs --project shorelines-rsvp-app --apply  # do it
```

With `--apply` it writes `aggregates/galleryActivity` (counts per kind, distinct guests per kind, per India-time day, the top 20 photo ids by hearts; **no uids**) and then deletes every `galleryEvents` and `galleryFavourites` document. `--uid <uid> --apply` deletes one guest's events and favourites only, for a data request. Needs Application Default Credentials in production; against the emulator, set `FIRESTORE_EMULATOR_HOST`.

Suggested date: 90 days after 30 Dec 2026 is **30 March 2027**. Nothing schedules it; someone has to run it. Mention in the privacy notice that gallery activity (opens, favourites, downloads) is counted per guest and reduced to totals after 90 days.

---

## 7. Manual production steps

1. **Bucket CORS, once.** The web-size download `fetch()`es the display copy from the browser, which needs CORS on the production bucket. Without it, every download falls back to opening a new tab. Check the origins in `shorelines/storage.cors.json` first (they are the live domain, `www.` and localhost), then:

   ```bash
   gsutil cors set shorelines/storage.cors.json gs://<the production bucket>
   gsutil cors get gs://<the production bucket>      # confirm
   ```

   The bucket is whatever `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` / the default bucket is (see Single_Gallery_Plan §13 on `appspot.com` vs `firebasestorage.app`). **Not run.** The emulator needs nothing.
2. **Trigger region.** `onGalleryPhotoDeleted` and `onGalleryPhotoHidden` are Firestore triggers in `asia-south1`. Firestore triggers must run where the database lives; check the production database's location before deploying, as for the Storage trigger.
3. **Deploy rules and functions together.** The new rules block and the new functions (`getGalleryDownload`, `getGalleryAnalytics`, the two triggers) ship as one change; the client tolerates either missing (logging swallows refusals, the panel shows the error).
4. **Restart `next dev`** after pulling: the catalogues gained a `galleryExtras` namespace.

---

## 8. Open questions for the couple

1. **Download policy.** *Answered 9 Dec: full size mostly after the event.* Standard-size downloads ship **on** and full size **off**; turn full size on from the Gallery panel after the weekend.
2. **Screenshots.** The switches control what the app offers. They can't stop a guest screenshotting a photo they can see. The dashboard card says so; worth saying to them in person too.
3. **Full size means "full resolution, without location".** *Answered 9 Dec: camera details aren't needed.*
4. **Retention date.** *Answered 9 Dec: 90 days for the activity log is right.*

## 9. Translations to review

The `galleryExtras` namespace in `hi.json`, `kn.json` and `or.json` was written by me, not a native speaker. Please have them checked, especially "Favourites" (पसंदीदा / ಮೆಚ್ಚಿನವು / ପସନ୍ଦର) and "Downloads are paused by the hosts".
