# Selfie Face Search for the Wedding Guest App: Full Setup (Amazon Rekognition)

Project: ARBriterrey guest app (amrutashubham.com), wedding on 28-30 Dec 2026, Gopalpur-on-Sea.
Written: 8 Dec 2026. Owner: Andhan. Team: Vedha, Mallayya.

Goal: a guest opens the Photos tab, takes a selfie, and sees every photo they appear in (official photographers and other guests), inside our app, under the couple's branding, with no second sign-up.

Scale: under 1,000 guests, about 15,000 photos, about 200 GB, gallery live about 3 months, roughly 1,000 to 3,000 searches.

Why this route: the Foto Owl contact has been slow, and the face-search part is a small, well-defined piece. Rekognition is self-serve (no sales cycle), costs about 1/3 to 1/5 of the Foto Owl quote, and gives us control over deletion and retention. The cost of that is build time (my estimate: 4 to 6 dev days for the core, plus testing).

Decision gate: choose between this route and a hosted vendor (Kamero, Foto Owl) by **Thu 11 Dec**. Everything below can start before then without wasted work, because steps 1 to 3 are needed for any route that keeps photos in our own storage.

---

## 0. Contents

1. Architecture
2. Prerequisites and AWS setup
3. Data model
4. Ingestion pipeline (indexing photos)
5. Search flow (selfie to photos)
6. Frontend (selfie capture and gallery features)
7. Privacy, consent and deletion
8. Cost model and cost guardrails
9. Testing plan
10. Timeline to 28 Dec
11. Event-week runbook
12. After the event
13. Fallbacks
14. Open items to confirm

---

## 1. Architecture

```
 Photographers / guests
        |  upload (existing app flow)
        v
 +----------------+      +-------------------+
 |  App backend   |----->| Object storage    |  originals (R2 or S3), private bucket
 |  (existing)    |      | (originals)       |
 +-------+--------+      +-------------------+
         | enqueue job (photo_id)
         v
 +----------------+  working copy (JPEG, <5 MB)   +----------------------+
 | Index worker   |------------------------------>| Rekognition          |
 | (Python)       |<------------------------------| IndexFaces           |
 +-------+--------+   face_ids + boxes            | collection (ap-south-1)
         | save faces table                        +----------+-----------+
         v                                                    ^
 +----------------+                                           |
 |  Postgres      |                                           | SearchFacesByImage
 |  photos, faces |                                           | (selfie bytes, never stored)
 +-------+--------+                                           |
         ^                                                    |
         |   photo_ids + signed URLs                +---------+----------+
         +------------------------------------------|  Search API        |
                                                    |  (auth, consent,   |
 Guest phone: selfie ---------------------------->  |   rate limit)      |
                                                    +--------------------+
```

Key points:

- Rekognition holds only face feature vectors (the "collection"), not our photos. Originals stay in our own storage.
- The selfie is processed in memory and discarded. It is never written to disk, storage or logs.
- Matches come back as face records. We map them to photos through `ExternalImageId`, which we set to our own `photo_id`.
- Each guest is already signed in with a verified phone number, so the search endpoint is authenticated and rate limited per guest.

---

## 2. Prerequisites and AWS setup

### 2.1 Accounts and region

- AWS account with billing enabled (Rekognition is not covered by a free tier beyond the introductory allowance for new accounts).
- Use the **Mumbai region (`ap-south-1`)** if Rekognition is available there. Confirm in the console before committing (see section 14). Collections are regional, so the region cannot be changed later without re-indexing.
- Turn on MFA for the root user. Do all work through an IAM user or role, never the root user.

### 2.2 IAM policy (least privilege)

Create a policy and attach it to the role or user that the backend and worker use. Replace `ACCOUNT_ID`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "WeddingFaceCollection",
      "Effect": "Allow",
      "Action": [
        "rekognition:CreateCollection",
        "rekognition:DescribeCollection",
        "rekognition:IndexFaces",
        "rekognition:SearchFacesByImage",
        "rekognition:ListFaces",
        "rekognition:DeleteFaces",
        "rekognition:DeleteCollection"
      ],
      "Resource": "arn:aws:rekognition:ap-south-1:ACCOUNT_ID:collection/wedding-*"
    }
  ]
}
```

Keep `CreateCollection` and `DeleteCollection` on an admin role only if you can; the runtime role needs `IndexFaces`, `SearchFacesByImage`, `DeleteFaces` and `ListFaces`.

### 2.3 Budget alarm (do this before indexing anything)

In AWS Billing, create a budget (for example ₹5,000 for the month) with email alerts at 50%, 80% and 100%. A bug that loops over search calls is the main way this setup could cost real money.

### 2.4 Check service quotas

In Service Quotas, look up the transactions-per-second limit for `IndexFaces` and `SearchFacesByImage` in `ap-south-1`. If the default looks low for 1,000 guests searching in the same hour after the event, request an increase at least a week ahead.

### 2.5 AI services data use (opt-out policy)

AWS may use content processed by some AI services to improve them unless you opt out through an AWS Organizations AI services opt-out policy. Check the current terms for Rekognition and opt out if the option exists. This matters for guest biometric data.

### 2.6 Local setup

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install boto3 pillow pillow-heif fastapi uvicorn python-multipart psycopg[binary] python-dotenv
```

`.env` (never commit):

```
AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
REKOGNITION_COLLECTION=wedding-amrutashubham-2026
SEARCH_ENABLED=true
MATCH_THRESHOLD=90
MATCH_THRESHOLD_LOW=80
MAX_SEARCHES_PER_GUEST_PER_HOUR=10
DATABASE_URL=postgresql://...
```

In production use an IAM role or a secrets manager instead of long-lived keys.

### 2.7 Create the collection (once)

```python
# create_collection.py
import os, boto3
from botocore.exceptions import ClientError

rek = boto3.client("rekognition", region_name=os.environ["AWS_REGION"])
name = os.environ["REKOGNITION_COLLECTION"]

try:
    resp = rek.create_collection(CollectionId=name)
    print("created", resp["CollectionArn"], "face model", resp.get("FaceModelVersion"))
except ClientError as e:
    if e.response["Error"]["Code"] == "ResourceAlreadyExistsException":
        print("already exists")
    else:
        raise
```

Use one collection per event so that deleting the event is one call (`DeleteCollection`).

---

## 3. Data model

Postgres (Neon works). Adapt names to your existing schema; `guests` already exists in the app.

```sql
create table photos (
  id            uuid primary key default gen_random_uuid(),
  event_id      text not null default 'wedding-2026',
  uploader_id   uuid,                         -- null for official photographers if they use a shared account
  source        text not null check (source in ('official','guest')),
  storage_key   text not null,                -- key of the original in R2/S3
  status        text not null default 'pending'
                check (status in ('pending','indexing','indexed','no_faces','failed')),
  face_count    int  not null default 0,
  attempts      int  not null default 0,
  last_error    text,
  hidden        boolean not null default false, -- admin or guest-requested hide
  created_at    timestamptz not null default now(),
  indexed_at    timestamptz
);
create index on photos (status);
create index on photos (event_id, hidden);

create table faces (
  face_id     text primary key,               -- Rekognition FaceId
  photo_id    uuid not null references photos(id) on delete cascade,
  bbox        jsonb not null,
  confidence  real not null
);
create index on faces (photo_id);

create table biometric_consents (
  guest_id     uuid not null,
  version      text not null,                 -- consent text version, for example 'v1'
  accepted_at  timestamptz not null default now(),
  primary key (guest_id, version)
);

-- Log metadata only. Never store selfies, embeddings or face ids per guest.
create table search_log (
  id          bigserial primary key,
  guest_id    uuid not null,
  matches     int  not null,
  threshold   real not null,
  created_at  timestamptz not null default now()
);
create index on search_log (guest_id, created_at);
```

Notes:

- `ExternalImageId` in Rekognition is set to `photos.id`, so a match maps back to a photo directly.
- `faces` lets us delete a single photo's faces from the collection later (`DeleteFaces`).
- We do not keep any link between a guest and a face id. Search results are computed per request.

---

## 4. Ingestion pipeline (indexing photos)

### 4.1 Rules that Rekognition imposes (check the current docs)

- Images must be JPEG or PNG. HEIC from iPhones must be converted first.
- Image bytes passed directly are limited to 5 MB. Images referenced from S3 can be larger (up to 15 MB) but the bucket must be in the same region as the collection.
- Small faces in large group shots can be missed. Keep the working copy at a high resolution (long edge about 3,000 px) rather than shrinking aggressively.
- `IndexFaces` returns at most 100 faces per image.
- `ExternalImageId` accepts only `a-zA-Z0-9_.-:`, which a UUID satisfies.

### 4.2 Flow

1. Upload lands in storage; a `photos` row is created with `status='pending'`.
2. A worker picks up pending rows (a Postgres job loop with `FOR UPDATE SKIP LOCKED` is enough at this scale).
3. Worker downloads the original, builds a working-copy JPEG, calls `IndexFaces`, writes rows to `faces`, sets `status='indexed'` (or `'no_faces'`).
4. On throttling or transient errors, retry with backoff; after 5 attempts set `status='failed'` and alert.
5. Guest-uploaded photos go through the same path. Show them in the gallery only after indexing finishes so search results and the gallery agree.

### 4.3 Worker code

```python
# worker.py
import io, os, time, logging
import boto3, psycopg
from botocore.config import Config
from botocore.exceptions import ClientError
from PIL import Image, ImageOps
import pillow_heif

pillow_heif.register_heif_opener()  # lets Pillow open HEIC/HEIF

log = logging.getLogger("indexer")
REGION = os.environ["AWS_REGION"]
COLLECTION = os.environ["REKOGNITION_COLLECTION"]
MAX_BYTES = 5 * 1024 * 1024

rek = boto3.client(
    "rekognition",
    region_name=REGION,
    config=Config(retries={"max_attempts": 8, "mode": "adaptive"}),
)

def working_copy(raw: bytes, long_edge: int = 3000) -> bytes:
    """Return a JPEG under 5 MB, correctly rotated, with long edge <= long_edge."""
    img = Image.open(io.BytesIO(raw))
    img = ImageOps.exif_transpose(img).convert("RGB")
    img.thumbnail((long_edge, long_edge))
    for q in (88, 82, 76, 70, 64):
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=q, optimize=True)
        if buf.tell() <= MAX_BYTES:
            return buf.getvalue()
    img.thumbnail((2200, 2200))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=75)
    return buf.getvalue()

def index_photo(photo_id: str, raw: bytes) -> list[dict]:
    jpeg = working_copy(raw)
    resp = rek.index_faces(
        CollectionId=COLLECTION,
        Image={"Bytes": jpeg},
        ExternalImageId=photo_id,
        MaxFaces=100,
        QualityFilter="AUTO",
        DetectionAttributes=[],
    )
    return [
        {
            "face_id": r["Face"]["FaceId"],
            "bbox": r["Face"]["BoundingBox"],
            "confidence": r["Face"]["Confidence"],
        }
        for r in resp["FaceRecords"]
    ]

def run_once(conn, fetch_original):
    """fetch_original(storage_key) -> bytes. Implement with boto3 against R2/S3."""
    with conn.transaction():
        row = conn.execute(
            """
            select id, storage_key, attempts from photos
            where status in ('pending') and attempts < 5
            order by created_at
            for update skip locked
            limit 1
            """
        ).fetchone()
        if not row:
            return False
        photo_id, key, attempts = str(row[0]), row[1], row[2]
        conn.execute(
            "update photos set status='indexing', attempts=attempts+1 where id=%s", (photo_id,)
        )
    try:
        faces = index_photo(photo_id, fetch_original(key))
        with conn.transaction():
            for f in faces:
                conn.execute(
                    "insert into faces(face_id, photo_id, bbox, confidence) values (%s,%s,%s,%s) "
                    "on conflict do nothing",
                    (f["face_id"], photo_id, psycopg.types.json.Jsonb(f["bbox"]), f["confidence"]),
                )
            conn.execute(
                "update photos set status=%s, face_count=%s, indexed_at=now(), last_error=null where id=%s",
                ("indexed" if faces else "no_faces", len(faces), photo_id),
            )
    except ClientError as e:
        code = e.response["Error"]["Code"]
        log.warning("index failed %s %s", photo_id, code)
        status = "pending" if code in ("ThrottlingException", "ProvisionedThroughputExceededException",
                                        "InternalServerError", "ServiceUnavailable") else "failed"
        conn.execute("update photos set status=%s, last_error=%s where id=%s", (status, code, photo_id))
        time.sleep(2)
    except Exception as e:  # corrupt file, unreadable HEIC, and so on
        log.exception("index failed %s", photo_id)
        conn.execute("update photos set status='failed', last_error=%s where id=%s", (str(e)[:300], photo_id))
    return True

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    # wire up conn and fetch_original for your storage, then:
    # with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
    #     while True:
    #         if not run_once(conn, fetch_original):
    #             time.sleep(2)
```

Run 4 to 8 workers in parallel at most; Rekognition limits are per account and region, and adaptive retry handles the rest.

### 4.4 Backfilling the photographers' folders

1. Upload originals to the bucket with `rclone` or the storage console.
2. Insert `photos` rows with `source='official'` and `status='pending'` (a small script that lists the bucket prefix).
3. Start workers. 15,000 photos at a conservative 3 to 5 photos per second take about an hour; plan for more if the limits are lower.

### 4.5 Re-indexing and deleting one photo

```python
def delete_photo_faces(conn, photo_id: str):
    ids = [r[0] for r in conn.execute("select face_id from faces where photo_id=%s", (photo_id,))]
    for i in range(0, len(ids), 4096):
        rek.delete_faces(CollectionId=COLLECTION, FaceIds=ids[i:i + 4096])
    conn.execute("delete from faces where photo_id=%s", (photo_id,))
```

### 4.6 Camera FTP ingest, approval and culling (official photographers)

Official photographers send files from their cameras by FTP. Nothing they shoot goes straight into the album. Every file lands on an on-site relay, a small preview of each shot goes to the cloud for review, and only approved photos get their full file uploaded, indexed and shown to guests.

```
Cameras (Sony, Canon, Nikon)
   |  SFTP (preferred), FTPS, or plain FTP on a private camera network
   v
On-site relay (laptop or mini PC)
   - receives files, keeps every original on its own disk
   - makes a ~1600 px preview, measures sharpness and exposure, fingerprints for near-duplicates
   |  previews + scores only (about 0.3 to 0.5 MB per shot)
   v
Backend: groups bursts, suggests the best frame in each group
   v
Review screen (admin): approve or reject
   |  approved list
   v
Relay uploads approved originals only  -->  bucket  -->  worker indexes  -->  gallery + selfie search
```

Statuses for official photos: `proxy` (preview only, waiting for review), `awaiting_original` (approved, full file not uploaded yet), then the normal `pending`, `indexing`, `indexed`. A rejected photo is `rejected` and is never uploaded in full or face-indexed.

What approving first saves (illustrative, based on my assumption of 3 shots taken for every 1 kept; ask the photographers for their real ratio):

| | Without review | With review |
|---|---|---|
| Shots sent to cloud | 45,000 originals at about 13 MB = about 585 GB | 45,000 previews at about 0.4 MB = about 18 GB, plus 15,000 approved originals = about 195 GB |
| Rekognition indexing | 45,000 images, about $45 | 15,000 images, about $15 |

Rejected shots are never face-indexed, which also keeps biometric processing to the photos that actually go in the album.

#### 4.6.1 What the three brands support

I checked the manufacturers' manuals for current bodies. Get the exact model of every camera from each photographer and check that model's own FTP guide, because support differs by body.

| Brand | Protocols found in manuals | Auto-send while shooting | Watch out for |
|---|---|---|---|
| Sony | FTP, FTPES (FTPS) and SFTP. Per-model FTP guides exist (for example Alpha 1, FX2, ILX-LR1). Up to 9 servers can be saved on the camera | Yes | FTPES needs a root certificate on the camera. There is a setting for the size of transferred JPEG/HEIF files; leave it at full size |
| Canon | FTP, FTPS and SFTP. A Canon user thread confirms R3, R5, R5 C and R5 Mark II send FTP over Wi-Fi | Yes ("Automatic transfer") | FTPS needs the root certificate loaded from a memory card. Default ports are 21 for FTP/FTPS and 22 for SFTP. I did not verify older or entry-level bodies, some may need a separate accessory |
| Nikon | FTP, SFTP and FTPS on the Z9, Z8, Z6III, Zf, Z5II and Z50II manuals | Yes ("Auto upload") | The Z9 manual says only standard FTP services such as Windows IIS are supported, not third-party server software. The cameras use TCP 21 (or 22 for SFTP) plus a high port range, 32768 to 61000. "Delete after upload" must be OFF |

Settings that apply to all three:

1. **JPEG only.** Rekognition cannot read RAW. For RAW+JPEG shooters, set the FTP option to send the JPEG of each pair only (Nikon calls it "Upload RAW + JPEG as"; the name differs by brand).
2. **Full-size JPEG.** The camera to relay link is a local network, so there is no reason to shrink files here.
3. **Auto transfer on.**
4. **Never delete from the card.** The card is the photographer's backup for the whole event.
5. **Same clock on every camera.** Burst grouping and cross-photographer ordering use the EXIF capture time. Set all cameras from the same phone at the start of each day. Times are camera local time (India Standard Time).
6. **Spare batteries.** Wi-Fi transfer drains them; Canon's own manual suggests mains power for large transfers.
7. **Letters and digits only** in the FTP username and password, because typing on camera menus is slow and some fields restrict characters. Sony limits the server host name to letters, digits, "-" and ".".

#### 4.6.2 Relay network and server

Network:

- Bring a small travel router that makes its own private Wi-Fi network for cameras only. Cameras never join the venue Wi-Fi.
- The relay connects to that router by Ethernet and gets a fixed IP address (a DHCP reservation).
- The relay reaches the internet through a separate uplink: venue Wi-Fi, a second SIM router, or a phone hotspot. If the uplink drops, cameras keep sending to the relay and uploads catch up later.

Server choice (Linux relay assumed):

1. **SFTP with OpenSSH (preferred).** All three brands list SFTP on the bodies above. One port (22), no passive-port range to open, encrypted, no certificate to load onto cameras.
2. **FTPS.** Only for bodies without SFTP. It means loading a root certificate onto every camera from a card.
3. **Plain FTP.** Only for bodies with no secure option, and only on the private camera network. Open TCP 21 and the passive range on the relay firewall, and set the FTP server's passive range inside 32768 to 61000 so Nikon's documented ports match.
4. **Nikon caveat.** Because Nikon officially supports standard FTP services only, test a Nikon body against your chosen server before the event. If it misbehaves over SFTP or FTP, run the built-in FTP service on a Windows relay (IIS), which is what the manual names.

SFTP setup, one account per photographer, each locked to its own folder:

```bash
sudo apt install openssh-server
sudo groupadd cameras

cat <<'EOF' | sudo tee /etc/ssh/sshd_config.d/camera-sftp.conf
Match Group cameras
    ChrootDirectory /srv/cameras/%u
    ForceCommand internal-sftp
    AllowTcpForwarding no
    X11Forwarding no
    PasswordAuthentication yes
EOF

for u in photog1 photog2 photog3; do
  sudo useradd -g cameras -s /usr/sbin/nologin -d /in "$u"
  sudo mkdir -p /srv/cameras/$u/in
  sudo chown root:root /srv/cameras/$u && sudo chmod 755 /srv/cameras/$u   # chroot root must be root-owned
  sudo chown $u:cameras /srv/cameras/$u/in                                  # cameras write here
  echo "$u:CHANGE_ME_LETTERS_AND_DIGITS" | sudo chpasswd
done
sudo systemctl restart ssh
```

On each camera set the destination folder to `/in`. Delete these accounts after the event.

#### 4.6.3 Schema changes

```sql
alter table photos drop constraint if exists photos_status_check;   -- default name; check yours
alter table photos add constraint photos_status_check check (status in
  ('proxy','awaiting_original','pending','indexing','indexed','no_faces','failed','rejected'));

alter table photos
  add column photographer text,
  add column file_sha1    text,
  add column taken_at     timestamp,        -- camera local time, no zone
  add column proxy_key    text,
  add column sharpness    real,
  add column luma_mean    real,
  add column clip_pct     real,
  add column phash        text,             -- 64-bit perceptual hash as hex
  add column group_id     uuid,
  add column cull_score   real,
  add column suggested    text check (suggested in ('best','similar','reject')),
  add column reviewed_by  uuid,
  add column reviewed_at  timestamptz;

create unique index photos_file_sha1_uq on photos (file_sha1) where file_sha1 is not null;
create index on photos (status, group_id);
```

The worker in 4.3 only picks `status='pending'`, and the gallery and search only return `indexed`, so previews and unapproved shots never reach guests. Guest uploads are unchanged and enter at `pending`.

#### 4.6.4 Relay agent (runs on the on-site machine)

```bash
pip install boto3 requests pillow opencv-python-headless imagehash numpy
```

```python
# relay_agent.py
import os, io, time, shutil, hashlib, pathlib
import boto3, requests, cv2, numpy as np, imagehash
from PIL import Image, ImageOps

ROOT   = pathlib.Path(os.environ.get("CAMERA_ROOT", "/srv/cameras"))
KEEP   = pathlib.Path(os.environ.get("ORIGINALS_DIR", "/srv/originals")); KEEP.mkdir(parents=True, exist_ok=True)
BUCKET = os.environ["BUCKET"]
API    = os.environ["API_BASE"]                         # https://amrutashubham.com/internal
HDR    = {"Authorization": "Bearer " + os.environ["RELAY_TOKEN"]}   # long random secret, not a DB credential
s3     = boto3.client("s3", endpoint_url=os.environ.get("S3_ENDPOINT"))

def sha1_of(p):
    h = hashlib.sha1()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def taken_at(img):
    ex = img.getexif()
    v = ex.get_ifd(0x8769).get(36867) or ex.get(306)    # DateTimeOriginal, else DateTime
    if not v:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.strptime(v, "%Y:%m:%d %H:%M:%S"))

def analyse(p):
    img = Image.open(p)
    ts = taken_at(img)
    img = ImageOps.exif_transpose(img).convert("RGB")
    img.thumbnail((1600, 1600))
    buf = io.BytesIO(); img.save(buf, "JPEG", quality=72, optimize=True)

    g = cv2.cvtColor(np.asarray(img), cv2.COLOR_RGB2GRAY)
    if g.shape[1] > 800:
        g = cv2.resize(g, (800, int(800 * g.shape[0] / g.shape[1])))
    h, w = g.shape
    centre = g[h // 5: 4 * h // 5, w // 5: 4 * w // 5]  # centre crop: background blur should not count against a shot
    return {
        "proxy": buf.getvalue(),
        "taken_at": ts,
        "sharpness": float(cv2.Laplacian(centre, cv2.CV_64F).var()),
        "luma_mean": float(g.mean()),
        "clip_pct": float(((g < 8) | (g > 247)).mean() * 100),
        "phash": str(imagehash.phash(img)),
    }

def ingest(p: pathlib.Path):
    photographer = p.relative_to(ROOT).parts[0]
    sha = sha1_of(p)
    a = analyse(p)
    proxy_key = f"proxies/{sha}.jpg"
    s3.put_object(Bucket=BUCKET, Key=proxy_key, Body=a.pop("proxy"), ContentType="image/jpeg")
    r = requests.post(f"{API}/ingest", headers=HDR, timeout=30,
                      json={"sha1": sha, "photographer": photographer, "filename": p.name,
                            "proxy_key": proxy_key, **a})
    r.raise_for_status()
    shutil.move(str(p), KEEP / f"{sha}{p.suffix.lower()}")   # keep the original here until it is approved

def scan_inbox():
    for p in ROOT.glob("*/in/*"):
        if p.suffix.lower() not in (".jpg", ".jpeg") or not p.is_file():
            continue                                         # ignore RAW and partial uploads
        if time.time() - p.stat().st_mtime < 6:
            continue                                         # camera may still be writing it
        try:
            ingest(p)
        except Exception as e:
            print("ingest retry later:", p.name, e)

def send_approved():
    r = requests.get(f"{API}/relay/wanted", headers=HDR, timeout=30); r.raise_for_status()
    for item in r.json():                                    # [{"sha1": "...", "storage_key": "..."}]
        files = list(KEEP.glob(item["sha1"] + ".*"))
        if not files:
            print("original missing on relay:", item["sha1"]); continue
        try:
            s3.upload_file(str(files[0]), BUCKET, item["storage_key"])
            requests.post(f"{API}/relay/uploaded", headers=HDR, timeout=30,
                          json={"sha1": item["sha1"]}).raise_for_status()
        except Exception as e:
            print("upload retry later:", item["sha1"], e)

if __name__ == "__main__":
    while True:
        try:
            scan_inbox(); send_approved()
        except Exception as e:                               # uplink down: keep looping
            print("loop error:", e)
        time.sleep(3)
```

If a burst backs the relay up, run two or three copies of `scan_inbox` in a thread pool. The agent is idempotent: the unique `file_sha1` index makes a camera resend or an agent restart harmless.

#### 4.6.5 Backend endpoints (sketch)

`relay_auth`, `require_admin`, `db`, `sign_url` are placeholders for your existing auth, database and storage signing.

```python
# relay_api.py
import uuid
from datetime import timedelta
from fastapi import APIRouter, Depends
from pydantic import BaseModel

router = APIRouter()

class IngestIn(BaseModel):
    sha1: str; photographer: str; filename: str; proxy_key: str
    taken_at: str | None = None
    sharpness: float; luma_mean: float; clip_pct: float; phash: str

@router.post("/internal/ingest")
def ingest(b: IngestIn, _=Depends(relay_auth), db=Depends(db)):
    day = (b.taken_at or "unknown")[:10]
    key = f"official/{b.photographer}/{day}/{b.sha1[:10]}-{b.filename}"
    db.execute("""insert into photos(source, storage_key, status, file_sha1, photographer, taken_at,
                                      proxy_key, sharpness, luma_mean, clip_pct, phash)
                  values ('official',%s,'proxy',%s,%s,%s,%s,%s,%s,%s,%s)
                  on conflict (file_sha1) where file_sha1 is not null do nothing""",
               (key, b.sha1, b.photographer, b.taken_at, b.proxy_key,
                b.sharpness, b.luma_mean, b.clip_pct, b.phash))
    return {"ok": True}

@router.get("/internal/relay/wanted")
def wanted(_=Depends(relay_auth), db=Depends(db)):
    rows = db.execute("select file_sha1, storage_key from photos where status='awaiting_original' "
                      "order by reviewed_at limit 200").fetchall()
    return [{"sha1": r[0], "storage_key": r[1]} for r in rows]

@router.post("/internal/relay/uploaded")
def uploaded(b: dict, _=Depends(relay_auth), db=Depends(db)):
    db.execute("update photos set status='pending' where file_sha1=%s and status='awaiting_original'",
               (b["sha1"],))                                 # the normal worker takes it from here
    return {"ok": True}

# ---- review screen API (admin accounts only) ----
@router.get("/api/admin/review")
def review_list(limit: int = 40, admin=Depends(require_admin), db=Depends(db)):
    groups = db.execute("""select group_id, min(taken_at) t from photos
                           where status='proxy' and group_id is not null
                           group by group_id order by t limit %s""", (limit,)).fetchall()
    out = []
    for gid, _t in groups:
        rows = db.execute("select id, proxy_key, suggested, cull_score, photographer, taken_at from photos "
                          "where group_id=%s and status='proxy' order by taken_at", (gid,)).fetchall()
        out.append({"group_id": str(gid), "photos": [
            {"id": str(r[0]), "url": sign_url(r[1]), "suggested": r[2], "score": r[3],
             "photographer": r[4], "taken_at": str(r[5])} for r in rows]})
    return out

class Decide(BaseModel):
    approve: list[str] = []
    reject: list[str] = []

@router.post("/api/admin/review/decide")
def decide(b: Decide, admin=Depends(require_admin), db=Depends(db)):
    db.execute("update photos set status='awaiting_original', reviewed_by=%s, reviewed_at=now() "
               "where id = any(%s::uuid[]) and status='proxy'", (admin.id, b.approve))
    db.execute("update photos set status='rejected', reviewed_by=%s, reviewed_at=now() "
               "where id = any(%s::uuid[]) and status='proxy'", (admin.id, b.reject))
    return {"approved": len(b.approve), "rejected": len(b.reject)}
```

#### 4.6.6 Basic culling: grouping and suggestions

Culling here is automatic ranking plus a human decision. It never deletes anything by itself.

What it does:

- **Groups bursts and near-duplicates.** Frames from the same photographer within a few seconds whose perceptual hashes are close go in one group.
- **Picks a suggested best frame per group,** mostly by sharpness relative to the other frames in the group, with a small score for sensible exposure.
- **Flags likely rejects:** much softer than the best frame in the group, or very dark, or heavily blown out.

What it cannot do: judge expressions, closed eyes, composition, or whether the eyes (not the background) are sharp. A human reviewer decides those. Treat the weights below as starting points and tune them on a real sample (use the test set from section 9).

```python
# culling.py (run every 20 to 30 seconds as a background job)
import uuid

def hamming(a: str, b: str) -> int:
    return bin(int(a, 16) ^ int(b, 16)).count("1")

def assign_groups(db, gap_s=4, max_hamming=14):
    new = db.execute("""select id, photographer, taken_at, phash from photos
                        where source='official' and status='proxy' and group_id is null and taken_at is not null
                        order by photographer, taken_at""").fetchall()
    last, touched = {}, set()
    for pid, who, t, ph in new:
        if who not in last:
            last[who] = db.execute("""select taken_at, phash, group_id from photos
                                      where photographer=%s and group_id is not null
                                      order by taken_at desc limit 1""", (who,)).fetchone()
        prev = last[who]
        same = bool(prev) and (t - prev[0]).total_seconds() <= gap_s and hamming(ph, prev[1]) <= max_hamming
        gid = prev[2] if same else uuid.uuid4()
        db.execute("update photos set group_id=%s where id=%s", (gid, pid))
        last[who] = (t, ph, gid)
        touched.add(gid)
    for gid in touched:
        suggest(db, gid)

def suggest(db, gid):
    rows = db.execute("select id, sharpness, luma_mean, clip_pct from photos where group_id=%s", (gid,)).fetchall()
    top = max((r[1] for r in rows), default=0) or 1.0
    scored = []
    for pid, sharp, luma, clip in rows:
        s = sharp / top                                       # 0 to 1, relative to the sharpest frame in the group
        exposure = 1.0 - min(1.0, abs(luma - 118) / 118)      # best near mid grey
        penalty = min(1.0, clip / 20)                         # lots of crushed or blown pixels
        scored.append((pid, 0.7 * s + 0.3 * exposure - 0.3 * penalty, s, luma, clip))
    scored.sort(key=lambda x: -x[1])
    best = scored[0][0]
    for pid, score, s, luma, clip in scored:
        if pid == best:
            tag = "reject" if (len(scored) == 1 and (luma < 30 or clip > 40)) else "best"
        else:
            tag = "reject" if (s < 0.35 or luma < 30 or clip > 40) else "similar"
        db.execute("update photos set cull_score=%s, suggested=%s where id=%s", (score, tag, pid))
```

Optional second stage (do after the event unless there is time): closed-eye detection on the top two frames of each group. Running Amazon's face detection on those at about $0.001 per image would add roughly $24 for 12,000 groups (my estimate, same unit price assumption as section 8), so a free local model such as MediaPipe face landmarks is the better route if you add it. I have not tested either.

#### 4.6.7 Review screen (admin only)

A web page for a laptop or tablet, not for guests. Requirements:

- One row per burst group, thumbnails of every frame in the group, the suggested best frame outlined, suggested rejects dimmed and labelled "soft" or "exposure".
- Tap a frame to toggle approve. Buttons: "Approve suggested" for the group, "Approve all suggested on this page", "Reject group".
- Keyboard on laptop: arrow keys move between groups, `A` approves suggested, `R` rejects.
- Zoom opens the 1600 px preview. That is enough to judge most shots but not fine eye focus; note this to reviewers.
- Filters: photographer, time range, "flagged only".
- Counters on top: waiting for review, approved, uploads still in the relay queue.
- Optional auto-approve for nights when nobody is reviewing, off by default. When enabled, approve the suggested best frame of any group older than N minutes so guests still see photos:

```sql
update photos set status='awaiting_original', reviewed_at=now()
where status='proxy' and suggested='best' and created_at < now() - interval '60 minutes';
```

Reviewer time is the new bottleneck. As an illustration only: if 45,000 shots become about 12,000 groups and a reviewer spends about 2 seconds per group, that is about 7 hours of reviewing across the event. Decide who does it and when.

#### 4.6.8 Failure handling and tests

- **Relay offline or uplink down:** files keep arriving on the relay disk and uploads resume when the link returns. Size the disk for the whole event (about 13 MB per shot).
- **Relay crash:** the agent is idempotent. Photographers' cards stay the backup because nothing is deleted from cards.
- **Power:** put the relay and the camera router on a small UPS or power bank.
- **Before the event, for each camera body:** connect, shoot 20 frames, confirm they arrive in the inbox, confirm RAW is skipped, unplug the relay and reconnect to see that the camera retries, and check battery drain over an hour of auto-send.
- **Retention:** delete rejected previews from the bucket and the relay's originals on the schedule you agree with the couple, and record the date (see section 7).

Manufacturer references used: Sony FTP help guides (helpguide.sony.net, SFTP/FTPES guide), Canon "Transferring Images to an FTP Server" manual pages (cam.start.canon), Nikon Z9, Z8, Z6III, Zf, Z5II online manuals (onlinemanual.nikonimglib.com). Re-read the page for your photographers' exact bodies.

---

## 5. Search flow (selfie to photos)

1. Guest taps "Find my photos". If no consent record exists for the current consent version, show the consent screen first (section 7).
2. Guest takes a selfie. The frontend downsizes it and uploads it.
3. API checks: session valid, consent exists, `SEARCH_ENABLED` is true, per-guest rate limit not exceeded.
4. API validates the image, then calls `SearchFacesByImage`.
5. API maps matches to photos, drops hidden photos, returns photo ids plus short-lived signed URLs, in two tiers (confident and possible).
6. API logs only counts and the threshold. The selfie bytes go out of scope and are never persisted.

Important behaviours of `SearchFacesByImage`:

- It searches using the **largest face** in the submitted image. Tell guests to take a selfie with only their face in frame.
- Matches are face instances. One photo can appear more than once if several faces in it match (for example relatives who look alike), so deduplicate by `ExternalImageId`.
- If it cannot find a usable face, it raises `InvalidParameterException`. Treat that as "retake your selfie".

### 5.1 Search code

```python
# search.py
import os
from botocore.exceptions import ClientError

HIGH = float(os.getenv("MATCH_THRESHOLD", "90"))
LOW = float(os.getenv("MATCH_THRESHOLD_LOW", "80"))

def search_selfie(rek, collection: str, selfie_jpeg: bytes):
    """Return (confident, possible) lists of (photo_id, similarity), or None if no usable face."""
    try:
        resp = rek.search_faces_by_image(
            CollectionId=collection,
            Image={"Bytes": selfie_jpeg},
            MaxFaces=1000,
            FaceMatchThreshold=LOW,
            QualityFilter="AUTO",
        )
    except ClientError as e:
        if e.response["Error"]["Code"] == "InvalidParameterException":
            return None
        raise

    best: dict[str, float] = {}
    for m in resp["FaceMatches"]:
        pid = m["Face"]["ExternalImageId"]
        best[pid] = max(best.get(pid, 0.0), m["Similarity"])

    ranked = sorted(best.items(), key=lambda kv: -kv[1])
    confident = [(p, s) for p, s in ranked if s >= HIGH]
    possible = [(p, s) for p, s in ranked if LOW <= s < HIGH]
    return confident, possible
```

### 5.2 API endpoint (FastAPI sketch)

`current_guest`, `db`, `rek` and `sign_url` are placeholders for your existing auth, database, boto3 client and storage signing.

```python
# api.py
import io, os
from fastapi import FastAPI, UploadFile, File, Depends, HTTPException
from PIL import Image, ImageOps
from search import search_selfie

app = FastAPI()
COLLECTION = os.environ["REKOGNITION_COLLECTION"]
RATE_LIMIT = int(os.getenv("MAX_SEARCHES_PER_GUEST_PER_HOUR", "10"))

def normalise_selfie(raw: bytes) -> bytes:
    img = Image.open(io.BytesIO(raw))
    img = ImageOps.exif_transpose(img).convert("RGB")
    img.thumbnail((1280, 1280))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=90)
    return buf.getvalue()

@app.post("/api/photos/search")
async def photo_search(selfie: UploadFile = File(...), guest=Depends(current_guest), db=Depends(db)):
    if os.getenv("SEARCH_ENABLED", "true") != "true":
        raise HTTPException(503, "Photo search is paused. Please try again later.")

    if not db.execute(
        "select 1 from biometric_consents where guest_id=%s and version=%s", (guest.id, "v1")
    ).fetchone():
        raise HTTPException(403, "consent_required")

    used = db.execute(
        "select count(*) from search_log where guest_id=%s and created_at > now() - interval '1 hour'",
        (guest.id,),
    ).fetchone()[0]
    if used >= RATE_LIMIT:
        raise HTTPException(429, "Too many searches. Please try again in a while.")

    raw = await selfie.read()
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(413, "Image too large")
    try:
        jpeg = normalise_selfie(raw)
    except Exception:
        raise HTTPException(400, "Could not read the image")

    result = search_selfie(rek, COLLECTION, jpeg)
    del raw, jpeg  # nothing is stored

    if result is None:
        raise HTTPException(422, "no_face")  # frontend shows "retake your selfie"

    confident, possible = result
    ids = [p for p, _ in confident + possible]
    visible = {
        str(r[0]): r[1]
        for r in db.execute(
            "select id, storage_key from photos where id = any(%s::uuid[]) and hidden=false and status='indexed'",
            (ids,),
        )
    }
    db.execute(
        "insert into search_log(guest_id, matches, threshold) values (%s,%s,%s)",
        (guest.id, len(visible), float(os.getenv("MATCH_THRESHOLD", "90"))),
    )
    return {
        "confident": [{"photo_id": p, "url": sign_url(visible[p])} for p, _ in confident if p in visible],
        "possible":  [{"photo_id": p, "url": sign_url(visible[p])} for p, _ in possible  if p in visible],
    }
```

Do not log request bodies for this route. Check your reverse proxy and APM tool for body capture.

### 5.3 Threshold starting points

These are starting values to tune on our own test set (section 9), not guarantees.

| Setting | Start at | Effect |
|---|---|---|
| `MATCH_THRESHOLD` (confident tier) | 90 | Fewer wrong photos shown first |
| `MATCH_THRESHOLD_LOW` (possible tier) | 80 | Catches side profiles and low light, with more false matches |

Show the possible tier under a "More photos that might be you" heading so the main results stay clean.

---

## 6. Frontend (selfie capture and gallery features)

Use the native camera through a file input. It avoids iframe and webview camera-permission problems that a `getUserMedia` flow can hit inside an in-app browser.

```html
<input id="selfie" type="file" accept="image/*" capture="user" hidden />
<button id="find">Find my photos</button>
<p id="msg"></p>
<div id="results"></div>

<script>
const input = document.getElementById("selfie");
document.getElementById("find").onclick = () => input.click();

input.onchange = async () => {
  const file = input.files[0];
  if (!file) return;
  const blob = await downscale(file, 1280);
  const fd = new FormData();
  fd.append("selfie", blob, "selfie.jpg");
  const res = await fetch("/api/photos/search", { method: "POST", body: fd, credentials: "include" });
  if (res.status === 403) return showConsent();           // consent screen, then retry
  if (res.status === 422) return say("We could not see a face. Retake the selfie with only your face in frame, in good light.");
  if (res.status === 429) return say("Too many tries. Please wait a little and try again.");
  if (!res.ok) return say("Something went wrong. Please try again.");
  render(await res.json());
};

async function downscale(file, max) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, "image/jpeg", 0.9));
}
function say(t) { document.getElementById("msg").textContent = t; }
function render(data) { /* grid of data.confident, then a "might be you" grid for data.possible */ }
function showConsent() { /* modal with the text from section 7.2, POST /api/consent, then retry */ }
</script>
```

UX details that improve accuracy:

- Tip text above the button: "Face the light, remove sunglasses, only you in the frame."
- Let guests retake without counting against the rate limit when the result is `no_face`.
- Offer a "Hide a photo of me" action on each photo (sets `hidden=true` for that photo and notifies an admin). This respects guests who do not want a photo shown.

---

### 6.1 Gallery features: QR, download control, favourites, analytics

Four small features that round out the Photos tab. Estimate: 2 to 3 dev days together.

Build order: event logging first (so numbers exist from the first rehearsal), then download control, favourites, QR, and the analytics dashboard last. If time runs short, cut the dashboard and the zip download first. Never cut the download on/off switch.

#### 6.1.1 Event logging (foundation for analytics)

```sql
create table gallery_events (
  id         bigserial primary key,
  guest_id   uuid,
  kind       text not null check (kind in
             ('qr_open','gallery_open','view','favourite','unfavourite','download','upload')),
  photo_id   uuid,
  meta       jsonb,                      -- tiny, for example {"size":"web"} or {"src":"qr"}
  created_at timestamptz not null default now()
);
create index on gallery_events (kind, created_at);
create index on gallery_events (guest_id, created_at);
```

Face searches stay in `search_log` (section 3).

```python
from psycopg.types.json import Jsonb

def log_event(db_autocommit, guest_id, kind, photo_id=None, meta=None):
    """Use an autocommit connection. A failed insert inside an open transaction would break the guest's action."""
    try:
        db_autocommit.execute(
            "insert into gallery_events(guest_id, kind, photo_id, meta) values (%s,%s,%s,%s)",
            (guest_id, kind, photo_id, Jsonb(meta) if meta else None),
        )
    except Exception:
        pass    # analytics must never break a guest action
```

Rules: never log selfies, face ids or bounding boxes. No IP addresses or user agents. No third-party analytics scripts on the Photos tab.

#### 6.1.2 Common QR

One QR code for every table card, sign and invitation insert:

```
https://amrutashubham.com/photos?src=qr
```

- Signed in: open the Photos tab and log `qr_open`.
- Not signed in: phone sign-in, then back to the Photos tab. Keep the destination in a `next` parameter, and accept only relative paths on your own site (otherwise it becomes an open redirect).
- Generate a print-ready file:

```bash
pip install segno
python -c "import segno; segno.make('https://amrutashubham.com/photos?src=qr', error='h').save('photos-qr.svg', scale=10, border=4)"
```

- Print dark on a plain light background, large enough to scan from arm's length (about 3 cm or more per side is my rule of thumb). Put "Scan to find your photos" and the web address in text under the code, for guests whose camera app does not scan.
- Test on a recent iPhone, a mid-range Android phone, and inside the WhatsApp in-app browser before printing a batch.
- The QR leads to phone verification, so SMS code delivery at the venue is the main friction. Test it on the common carriers at Gopalpur before the event.

#### 6.1.3 Download control

Event-level switches the couple or an admin can flip at any time, plus a smaller copy for normal downloads.

```sql
create table gallery_settings (
  event_id          text primary key default 'wedding-2026',
  downloads_enabled boolean not null default true,
  max_download_size text    not null default 'web' check (max_download_size in ('web','original')),
  zip_max_photos    int     not null default 50
);
insert into gallery_settings(event_id) values ('wedding-2026') on conflict do nothing;

alter table photos add column web_key text;    -- 2048 px copy used for downloads
```

Create the web copy in the indexing worker (section 4.3), after a photo indexes successfully. This replaces the `index_photo(photo_id, fetch_original(key))` call inside `run_once`:

```python
def make_web_copy(raw: bytes) -> bytes:
    img = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
    img.thumbnail((2048, 2048))
    buf = io.BytesIO(); img.save(buf, "JPEG", quality=85, optimize=True)
    return buf.getvalue()

# inside run_once, in the try block:
raw = fetch_original(key)
faces = index_photo(photo_id, raw)
web_key = f"web/{photo_id}.jpg"
s3_put(web_key, make_web_copy(raw))            # your storage client
conn.execute("update photos set web_key=%s where id=%s", (web_key, photo_id))
```

At roughly 0.5 to 1 MB each, 15,000 web copies add about 8 to 15 GB (my estimate), a negligible storage cost. Backfill already-indexed photos with a one-off script.

Download endpoint. `s3` is your boto3 client for the bucket, and `log_event` is from 6.1.1:

```python
import os
from fastapi import HTTPException
from fastapi.responses import RedirectResponse

@router.get("/api/photos/{photo_id}/download")
def download(photo_id: str, size: str = "web", guest=Depends(current_guest), db=Depends(db)):
    st = db.execute("select downloads_enabled, max_download_size from gallery_settings "
                    "where event_id='wedding-2026'").fetchone()
    if not st[0]:
        raise HTTPException(403, "downloads_off")
    row = db.execute("select storage_key, web_key from photos "
                     "where id=%s and hidden=false and status='indexed'", (photo_id,)).fetchone()
    if not row:
        raise HTTPException(404, "not_found")
    original = (size == "original" and st[1] == "original")
    key = row[0] if original else row[1]
    ext = os.path.splitext(key)[1] or ".jpg"
    url = s3.generate_presigned_url(
        "get_object",
        Params={"Bucket": BUCKET, "Key": key,
                "ResponseContentDisposition": f'attachment; filename="{photo_id[:8]}{ext}"'},
        ExpiresIn=300,                          # five minutes
    )
    log_event(db_auto, guest.id, "download", photo_id, {"size": "original" if original else "web"})
    return RedirectResponse(url, status_code=302)

@router.post("/api/admin/settings")
def set_settings(body: dict, admin=Depends(require_admin), db=Depends(db)):
    db.execute("update gallery_settings set downloads_enabled=coalesce(%s, downloads_enabled), "
               "max_download_size=coalesce(%s, max_download_size) where event_id='wedding-2026'",
               (body.get("downloads_enabled"), body.get("max_download_size")))
    return {"ok": True}
```

Front end: hide the download button when the app reports `downloads_off` (the 403 above), and show a short note such as "Downloads are paused by the hosts."

Zip of favourites (optional, build after the rest). Web-size copies only, capped, and rate limited. The zip library call is a sketch I have not run:

```python
from zipstream import ZipStream            # pip install zipstream-ng
from fastapi.responses import StreamingResponse

@router.get("/api/favourites/zip")
def favourites_zip(guest=Depends(current_guest), db=Depends(db)):
    cfg = db.execute("select downloads_enabled, zip_max_photos from gallery_settings "
                     "where event_id='wedding-2026'").fetchone()
    if not cfg[0]:
        raise HTTPException(403, "downloads_off")
    recent = db.execute("select 1 from gallery_events where guest_id=%s and kind='download' "
                        "and meta->>'zip'='1' and created_at > now() - interval '5 minutes'",
                        (guest.id,)).fetchone()
    if recent:
        raise HTTPException(429, "Please wait a few minutes before the next zip.")
    keys = db.execute("""select p.web_key from favourites f join photos p on p.id=f.photo_id
                         where f.guest_id=%s and p.hidden=false and p.status='indexed'
                         order by f.created_at desc limit %s""", (guest.id, cfg[1])).fetchall()
    zs = ZipStream()
    for i, (k,) in enumerate(keys, 1):
        zs.add(s3.get_object(Bucket=BUCKET, Key=k)["Body"].iter_chunks(), f"photo-{i:03d}.jpg")
    log_event(db_auto, guest.id, "download", None, {"zip": "1", "count": len(keys)})
    return StreamingResponse(zs, media_type="application/zip",
                             headers={"Content-Disposition": 'attachment; filename="my-favourites.zip"'})
```

Policy to agree with the couple:

- Suggested default: web-size downloads on, originals off, and a kill switch for all downloads.
- The switch controls what the app offers. It cannot stop a guest from taking a screenshot of a photo they can see. Say so to the couple.

#### 6.1.4 Favourites (shortlisting)

```sql
create table favourites (
  guest_id   uuid not null,
  photo_id   uuid not null references photos(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (guest_id, photo_id)
);
create index on favourites (photo_id);
```

```python
@router.put("/api/photos/{photo_id}/favourite")
def favourite(photo_id: str, guest=Depends(current_guest), db=Depends(db)):
    db.execute("insert into favourites(guest_id, photo_id) "
               "select %s, id from photos where id=%s and hidden=false and status='indexed' "
               "on conflict do nothing", (guest.id, photo_id))
    log_event(db_auto, guest.id, "favourite", photo_id)
    return {"ok": True}

@router.delete("/api/photos/{photo_id}/favourite")
def unfavourite(photo_id: str, guest=Depends(current_guest), db=Depends(db)):
    db.execute("delete from favourites where guest_id=%s and photo_id=%s", (guest.id, photo_id))
    log_event(db_auto, guest.id, "unfavourite", photo_id)
    return {"ok": True}

@router.get("/api/favourites")
def list_favourites(guest=Depends(current_guest), db=Depends(db)):
    rows = db.execute("""select p.id, p.storage_key from favourites f join photos p on p.id=f.photo_id
                         where f.guest_id=%s and p.hidden=false and p.status='indexed'
                         order by f.created_at desc""", (guest.id,)).fetchall()
    return [{"photo_id": str(r[0]), "url": sign_url(r[1])} for r in rows]
```

Front end:

- A heart on every photo tile and in the full-size viewer. Toggle instantly, then confirm with the server.
- A "My favourites" chip at the top of the Photos tab, next to "Find my photos".
- Hearts also work on selfie search results.
- Favourites are private to the guest. A photo that is later hidden drops out of the list, and a deleted photo is removed automatically (`on delete cascade`).

#### 6.1.5 Event analytics (admin only)

A page with counter tiles and a few tables. Searches come from `search_log`, everything else from `gallery_events`. Day boundaries use India time.

```sql
-- reach
select count(distinct guest_id) filter (where kind='qr_open')      as guests_via_qr,
       count(distinct guest_id) filter (where kind='gallery_open') as guests_opened_gallery,
       count(distinct guest_id) filter (where kind='download')     as guests_downloaded,
       count(*)                 filter (where kind='download')     as downloads
from gallery_events;

-- face search per day ("success" means at least one photo was returned, not that the results were right)
select date_trunc('day', created_at at time zone 'Asia/Kolkata') as day,
       count(*) as searches, count(distinct guest_id) as guests,
       round(avg((matches > 0)::int)::numeric, 2) as success_rate
from search_log group by 1 order by 1;

-- most favourited photos
select photo_id, count(*) as hearts from favourites group by 1 order by 2 desc limit 20;

-- uploads per day
select date_trunc('day', created_at at time zone 'Asia/Kolkata') as day,
       count(*) filter (where source='guest')    as guest_uploads,
       count(*) filter (where source='official') as official_shots
from photos group by 1 order by 1;

-- pipeline health
select status, count(*) from photos group by status;
```

Expose these through `GET /api/admin/analytics` (admin accounts only) and render them with whatever chart library the app already uses. Tiles first, tables second, charts only if time allows.

Privacy: events are tied to a guest id. Keep them 90 days after the event, then keep only aggregate counts. Mention in the privacy notice that gallery activity is counted. Delete a guest's events and favourites together if they ask for their data to be removed.

#### 6.1.6 Tests for these features

- QR opens the Photos tab on iPhone camera, Android camera and the WhatsApp in-app browser, and signed-out guests land back on the Photos tab after sign-in.
- Downloads off: the endpoint returns 403 and the buttons are hidden. A hidden photo cannot be downloaded. A presigned link stops working after five minutes.
- Favourites persist after reload, vanish when a photo is hidden, and the zip respects the cap and the rate limit.
- Analytics numbers match a scripted set of test actions (for example 3 QR opens, 5 downloads, 2 searches).
- Event logging failing (simulate a database error) does not break a download or a favourite.

---

## 7. Privacy, consent and deletion

Face data is biometric. Treat this section as required work, not polish. I am not a lawyer; have one review the final text and the processor terms.

### 7.1 Principles for this build

- Purpose: only to find a guest's photos from this event. No other use, no analytics on faces.
- Selfies are used in memory for one search and discarded.
- Gallery activity (opens, favourites, downloads) is logged per guest for event analytics, kept 90 days, then reduced to counts. Say so in the privacy notice. Selfies, face ids and face boxes are never logged.
- Rekognition stores feature vectors of faces seen in event photos, in one collection that we delete after the retention period.
- Nothing links a guest to a face id in our database.
- Guests can hide any photo of themselves.
- Children appear in wedding photos. India's DPDP Act has special rules for personal data of people under 18 (my understanding: verifiable parental consent). Decide with legal advice whether to index children's faces, mask them, or rely on host-level consent. Do not skip this question.

### 7.2 Consent text (draft, v1)

> **Find my photos with a selfie**
> To show you the photos you appear in, we compare your selfie with faces detected in this wedding's photos. Your selfie is used once for this search and is not saved. The wedding photos are processed so that faces can be matched; this face data is kept only until **[retention date]** and then deleted. You can hide any photo of you, or ask us to delete your data, by contacting **[contact email]**.
> [Agree and continue] [No thanks]

Store acceptance in `biometric_consents`. Bump the version string if the text changes and ask again.

### 7.3 Retention

| Item | Retention |
|---|---|
| Selfie | Not stored |
| Rekognition collection (face vectors) | Delete 30 days after the event, or earlier if the couple wants (decide and tell guests) |
| Photos in our storage | As agreed with the couple |
| `search_log` | 90 days, counts only |
| Rejected previews and relay originals | Delete on a date agreed with the couple after the event; rejected shots are never face-indexed |
| Favourites | Delete 90 days after the event, or with a guest's data request |
| Gallery events (analytics) | 90 days after the event, then keep only aggregate counts |

### 7.4 Deletion procedures

Delete one photo: use `delete_photo_faces` in section 4.5, then delete the object from storage and the row from `photos`.

Delete all face data for the event:

```python
rek.delete_collection(CollectionId=os.environ["REKOGNITION_COLLECTION"])
# then: delete from faces; update photos set status='pending' if you may need to re-index later
```

Guest asks for their data to be removed: there is no stored link between a guest and a face id by design. Handle it by (a) the guest runs a search, (b) we mark every matched photo `hidden=true`, and (c) optionally call `delete_photo_faces` on those photos so their face is no longer searchable. Document this as the process in the guest FAQ.

### 7.5 Processor paperwork

- Review the AWS data processing terms for Rekognition and keep a copy.
- Record that the collection lives in `ap-south-1` (once confirmed).
- Keep a short written note of who can access the collection (IAM users and roles).

---

## 8. Cost model and guardrails

Unit prices below come from AWS and Cloudflare pages I checked on 8 Dec 2026. Recheck them before the event. Rupee figures use about 95 INR per USD.

| Item | Unit price | This wedding | Approx. USD |
|---|---|---|---|
| IndexFaces | about $0.001 per image processed (first million) | 15,000 images | $15 |
| SearchFacesByImage | about $0.001 per image (first million) | 1,000 to 3,000 searches | $1 to $3 |
| Face metadata storage | $0.00001 per face per month | about 105,000 faces (assumed 7 per photo), 3 months | about $3 |
| Object storage (R2) | $0.015 per GB-month, no egress fees | 200 GB, 3 months | about $9 |
| **Total** | | | **about $28 to $30 (about ₹2,700 to ₹2,900)** |

Compared with the Foto Owl quote: ₹14,121 at list price, or about ₹7,060 with the 50% discount. A selfie retry costs about a tenth of a rupee.

Guardrails:

1. AWS budget alarm (section 2.3).
2. Per-guest rate limit (`MAX_SEARCHES_PER_GUEST_PER_HOUR`).
3. `SEARCH_ENABLED` kill switch.
4. Never expose AWS credentials to the browser. All Rekognition calls come from the backend.
5. Watch the worker for loops: cap `attempts` at 5 (already in the code).
6. Server-side signed URLs expire in minutes, not days.

Savings from the approve-first flow (section 4.6): only approved photos are uploaded in full and face-indexed, so storage and indexing cost follow the album size, not the number of shots taken. The table above already assumes about 15,000 approved photos.

Optional extra saving: upload compressed copies for the gallery (for example 3 to 4 MB instead of about 13 MB average) and keep full originals with the photographers; 200 GB could drop to about 60 GB. Confirm with the couple that they get full-resolution files elsewhere.

---

## 9. Testing plan

Run this by **Dec 15**, before the freeze.

### 9.1 Build a labelled test set

- 10 volunteers (team, family) who agree to take part.
- 150 to 250 photos from the existing shoots or a staged session, with a mix of: crowded group shots, dim indoor lighting, dancing and motion blur, sunglasses, heavy jewellery or dupatta, turbans, beards, children, side profiles.
- A spreadsheet: `photo_id, volunteer_ids_present`.

### 9.2 Measure

For each volunteer, take 3 selfies (good light, dim light, with glasses). Run searches at thresholds 80, 85, 90, 95. Record:

- Precision: of the photos returned, how many truly contain the volunteer.
- Recall: of the photos that contain the volunteer, how many were returned.
- Failure cases: which conditions caused misses or wrong matches.

Pick the thresholds for the two tiers from these numbers. If recall in group shots is poor, raise the working-copy resolution (long edge 3,000 to 4,000 px, as long as the file stays under 5 MB) or crop and re-index large group photos in tiles.

### 9.3 Load test

- Index 2,000 photos and time it to estimate the full backfill.
- Simulate 100 concurrent searches, then 300, against a staging deployment. Watch for throttling (`ThrottlingException`), latency and error rates. Target: a search returns in a few seconds under load.
- Confirm the rate limiter and the kill switch work.

### 9.4 Device checks

Test the selfie flow on at least: a recent iPhone (Safari and the in-app browser used inside WhatsApp or Instagram links), a mid-range Android phone (Chrome and the Samsung browser), and a low-end Android phone. Confirm the `capture="user"` input opens the front camera and that HEIC photos from iPhones convert correctly.

### 9.5 Privacy checks

- Confirm no selfie is written to disk, logs or storage (grep logs, inspect temp directories).
- Confirm deletion: delete one photo, then search again and confirm it no longer appears; delete the collection in staging and confirm searches fail cleanly.

---

## 10. Timeline to 28 Dec

Today is Tue 8 Dec. Dates assume work starts Wed 9 Dec.

| Dates | Work |
|---|---|
| Wed 9 - Thu 10 Dec | AWS account, IAM, budget, collection (section 2). Schema (section 3). Indexing worker running on a few test photos. |
| Thu 11 Dec | **Decision gate:** own build vs hosted vendor. Check replies from Kamero and Foto Owl. |
| Fri 11 - Sun 13 Dec | Search API, rate limit, consent endpoint, frontend selfie flow inside the app. |
| Mon 14 - Tue 15 Dec | Test set and threshold tuning (section 9). Fix accuracy issues. |
| Sun 13 - Fri 18 Dec (parallel track) | Gallery features (section 6.1): event logging first, then download control, favourites, QR, and the analytics page last. Wire event logging in early so the rehearsal produces real numbers. |
| Sat 12 - Thu 17 Dec (parallel track) | Camera relay, approve-first flow, culling and review screen (section 4.6). Camera tests with every brand as soon as photographers confirm their bodies. |
| Wed 16 - Thu 17 Dec | Privacy work: consent screen, hide-photo, deletion scripts, FAQ text. Legal review of consent text. |
| Fri 18 - Sun 20 Dec | Load test, device checks, quota increase confirmed, full camera-to-gallery rehearsal with a body from each brand, backfill of any photos already shot. |
| Mon 21 - Wed 23 Dec | Dry run with the team and a few friendly guests. Fix issues. **Code freeze Wed 23 Dec.** |
| Thu 24 - Sat 26 Dec | Pre-event checklist (section 11). Monitoring and on-call plan. |
| Mon 28 - Wed 30 Dec | Event. Photographers upload during the day; indexing runs continuously. |

If anything in the first three days fails (for example Rekognition is unavailable in the region you need, or quotas are too low), fall back to section 13 early.

---

## 11. Event-week runbook

### 11.1 Pre-event checklist (by 26 Dec)

- [ ] Collection exists in the right region; IAM roles tested.
- [ ] Budget alarm active and sends to a monitored inbox.
- [ ] Service quota increase confirmed (or default confirmed adequate).
- [ ] Workers running under a process manager (systemd, Docker restart policy) with logs.
- [ ] Photographers know how and where to upload; upload tested end to end from their devices.
- [ ] Camera FTP tested with a real body from each brand (Sony, Canon, Nikon): JPEG only, RAW skipped, previews reach the review screen, approved photos reach `status='indexed'` (section 4.6).
- [ ] Relay has power backup, disk for the whole event, a separate internet uplink, and the camera router has its own Wi-Fi.
- [ ] Camera clocks synced; "delete after upload" off on every camera.
- [ ] Reviewers named for each event day, and the auto-approve setting decided (on or off).
- [ ] QR printed, test-scanned on iPhone, Android and the WhatsApp in-app browser, and venue SMS code delivery tested.
- [ ] Download policy set with the couple (downloads on or off, web size or original) and the admin switch tested.
- [ ] Analytics page opens for admins and the numbers match a test run.
- [ ] Consent text approved; contact email for data requests is monitored.
- [ ] `SEARCH_ENABLED` flag can be flipped without a deploy.
- [ ] Backups of the `photos` and `faces` tables.
- [ ] Signed URL expiry set short.
- [ ] A fallback message ready on the Photos tab ("Photo search is being updated, back soon").

### 11.2 During the event

- Watch: queue length (`photos.status='pending'`), failed count, worker errors, search error rate, AWS spend.
- Check once in the morning, once in the evening each day.
- If indexing falls behind, add workers (up to the quota), do not raise retry counts.
- If a bug causes a spike in searches, set `SEARCH_ENABLED=false` first, investigate second.

### 11.3 Useful queries

```sql
select status, count(*) from photos group by status;
select count(*) from search_log where created_at > now() - interval '1 hour';
select id, last_error from photos where status='failed' order by created_at desc limit 20;
```

---

## 12. After the event

1. Day 30 after the event: run `delete_collection`, mark `faces` rows deleted, record the date in a deletion log.
2. Delete `search_log` rows older than 90 days.
3. Archive or delete originals as agreed with the couple.
4. Write a short retrospective: accuracy numbers, cost per guest, incidents. This is the base for a repeatable product for other couples.
5. Turn this document into a per-wedding template: change the collection name, retention dates and consent text.

---

## 13. Fallbacks

| Situation | Fallback |
|---|---|
| Rekognition not available or quotas too low in the preferred region | Use another region and update the consent text and records, or use the hosted route below |
| Own build behind schedule on 18 Dec | Switch to Kamero or Foto Owl for this wedding; keep this build for the next one |
| Accuracy too low on Indian wedding photos | Test the self-hosted option below, or raise image resolution and tile large group photos |
| Hosted vendor answers fast | Use it for this event and keep this pipeline as the base for the product |

Self-hosted option (no AWS): YuNet (MIT) for detection and SFace (Apache 2.0) for recognition from the OpenCV Zoo, with embeddings in pgvector or Qdrant. This avoids per-call fees and keeps all data on our servers, but expect lower accuracy than Rekognition on hard cases and more ops work. Do **not** use InsightFace `buffalo_l` or models derived from it for commercial use without a licence from InsightFace.

---

## 14. Open items to confirm

- [ ] Rekognition is available in `ap-south-1` and where the data is stored and processed. Check the AWS regional services list and the AWS data processing terms.
- [ ] Current Rekognition prices in the AWS pricing page for the region.
- [ ] Default TPS limits for `IndexFaces` and `SearchFacesByImage`; request increases.
- [ ] AI services opt-out policy for Rekognition content.
- [ ] Legal review: consent text, children's data, who is the data fiduciary (ARBriterrey or the couple), processor agreement with AWS.
- [ ] Guest upload terms: guests who upload photos must agree their photos can be processed for face matching.
- [ ] Retention period agreed with the couple.
- [ ] Who monitors the system during the three event days.
- [ ] Reply from Kamero and Foto Owl by 11 Dec.
- [ ] Exact camera bodies from every photographer (Sony, Canon, Nikon models), and whether each supports SFTP, FTPS or only plain FTP.
- [ ] Who reviews and approves official photos on each event day, and whether to auto-approve at night.
- [ ] Whether the couple wants full-resolution originals stored by us or delivered separately by the photographers.
- [ ] Which Nikon FTP server setup works in a test (OpenSSH, other, or Windows IIS).
- [ ] Download policy: web-size on and originals off by default? Can guests download photos that other people uploaded?
- [ ] Where QR codes go (table cards, welcome sign, invitation inserts) and how many to print.
- [ ] Whether the couple sees the analytics page, and the retention for favourites and activity events.

---

## Appendix A: Quick command reference

```bash
# Create the collection
python create_collection.py

# Start workers (example: 4 processes)
for i in 1 2 3 4; do python worker.py & done

# Run the API
uvicorn api:app --host 0.0.0.0 --port 8000

# Delete the whole collection after the retention period
python - <<'PY'
import os, boto3
rek = boto3.client("rekognition", region_name=os.environ["AWS_REGION"])
rek.delete_collection(CollectionId=os.environ["REKOGNITION_COLLECTION"])
print("deleted")
PY
```

## Appendix B: What each piece costs in effort (my estimate)

| Piece | Effort |
|---|---|
| AWS setup, IAM, budget, collection | 0.5 day |
| Schema and indexing worker | 1 day |
| Search API, consent, rate limit | 1 day |
| Frontend selfie flow inside the app | 1 day |
| Testing and threshold tuning | 1 to 2 days |
| Privacy features, deletion, FAQ | 1 day |
| Load test, device checks, runbook | 1 day |
| Camera relay, approve-first flow, culling, review screen (section 4.6) | 3 to 4 days |
| Gallery features: event logging, download control, favourites, QR, analytics (section 6.1) | 2 to 3 days |
| **Total** | **about 11 to 15 days** (the core search flow alone is about 4 to 6) |
