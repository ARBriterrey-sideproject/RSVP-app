#!/usr/bin/env python3
"""
On-site camera relay agent -- spec section 4.6.4, adapted to this app's API
(docs/face-search/Camera_Relay.md).

Runs on the laptop at the venue. Every photographer's camera sends JPEGs over
SFTP into CAMERA_ROOT/<photographer>/in/. For each finished JPEG this agent:

  1. hashes it (sha1), measures sharpness, exposure and clipping, and
     computes a perceptual hash;
  2. culls it locally when it scores as a likely reject (much softer than the
     sharpest frame of its burst so far, or very dark / blown): such a frame's
     pixels never leave this laptop -- only its numbers go to /ingest, so the
     review screen can show a "Culled -- on the laptop" placeholder in its
     burst;
  3. otherwise POSTs metadata + a ~1600 px base64 preview to /ingest;
  4. moves the original to ORIGINALS_DIR/<sha1>.jpg, where it stays.

Then it asks <RELAY_URL>/wanted what to send: the preview of a culled frame a
reviewer pressed Rescue on (kind "preview"), and the originals of approved
shots (kind "original"), POSTed to /original?sha1=<sha1>. Nothing else is
ever uploaded in full.

Once a photographer has sent nothing for CULL_SESSION_MINUTES (30), their
session is taken as finished and their culled originals move to
ORIGINALS_DIR/culled/<photographer>/. The agent never deletes anything: the
culled folder goes to the couple with the full-size files.

Idempotent: the server keys everything by sha1, so a camera resend, a crash
between ingest and move, or a restart is harmless. The uplink can drop at any
time; files keep arriving on disk and the loop catches up when it returns.

The only credential here is RELAY_TOKEN (a bearer token). No cloud keys.
"""

import argparse
import base64
import hashlib
import io
import logging
import os
import pathlib
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import threading

import imagehash
import numpy as np
import requests
from PIL import Image, ImageOps

log = logging.getLogger("relay")

ROOT = pathlib.Path(os.environ.get("CAMERA_ROOT", "/srv/cameras"))
KEEP = pathlib.Path(os.environ.get("ORIGINALS_DIR", "/srv/originals"))
API = os.environ.get("RELAY_URL", "").rstrip("/")
TOKEN = os.environ.get("RELAY_TOKEN", "")
WORKERS = int(os.environ.get("WORKERS", "2"))
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "3"))
# A camera may still be writing a file this recent; also wait for its size to
# stop changing between two scans.
SETTLE_SECONDS = float(os.environ.get("SETTLE_SECONDS", "6"))
# Local culling: on by default; CULL=0 sends every frame's preview.
CULL = os.environ.get("CULL", "1") != "0"
# A photographer quiet this long has finished a session: their culled frames
# move to CULLED_DIR. It only marks the session finished; nothing is deleted.
CULL_SESSION_MINUTES = float(os.environ.get("CULL_SESSION_MINUTES", "30"))
CULLED_DIR = pathlib.Path(os.environ.get("CULLED_DIR", str(KEEP / "culled")))
PENDING = KEEP / ".culled-pending.tsv"  # photographer<TAB>sha1, survives restarts

JPEG_SUFFIXES = {".jpg", ".jpeg"}
MAX_ORIGINAL_BYTES = 30 * 1024 * 1024  # the server's limit
PROXY_EDGE = 1600
SLUG_OK = set("abcdefghijklmnopqrstuvwxyz0123456789-")

# The same thresholds as functions/src/culling.ts, so the laptop culls what
# the server would have flagged as a reject. Tune both together.
BURST_GAP_SECONDS = 4
BURST_MAX_HAMMING = 14
LUMA_DARK = 30
CLIP_FLAG_PCT = 40
SOFT_RATIO = 0.35

# EXIF tag numbers
DATETIME_ORIGINAL = 36867
SUBSEC_ORIGINAL = 37521
EXIF_IFD = 0x8769

session = requests.Session()
_last_size: dict = {}
_lock = threading.Lock()
# Per photographer: the burst so far (last frame's time and pHash, the
# sharpest frame's sharpness) and when their last new shot arrived.
_burst: dict = {}
_last_shot: dict = {}


def headers():
    return {"Authorization": "Bearer " + TOKEN}


def sha1_of(path: pathlib.Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def taken_at(img: Image.Image):
    """Camera wall-clock time, 'YYYY-MM-DDTHH:MM:SS[.fff]', or None.

    DateTimeOriginal only: DateTime (IFD0) is the last-modified time, which an
    edit or export rewrites. The server reads it as India time.
    """
    exif = img.getexif()
    sub = exif.get_ifd(EXIF_IFD)
    value = sub.get(DATETIME_ORIGINAL)
    if not value:
        return None
    try:
        parsed = time.strptime(str(value).strip("\x00 "), "%Y:%m:%d %H:%M:%S")
    except ValueError:
        return None
    text = time.strftime("%Y-%m-%dT%H:%M:%S", parsed)
    subsec = str(sub.get(SUBSEC_ORIGINAL) or "").strip("\x00 ")
    if subsec.isdigit():
        text += "." + subsec[:3]
    return text


def _parse_time(text):
    if not text:
        return None
    try:
        return time.mktime(time.strptime(text[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None


def laplacian_var(grey: np.ndarray) -> float:
    """Variance of the 4-neighbour Laplacian -- what cv2.Laplacian(ksize=1)
    computes, in numpy, so the laptop needs no OpenCV."""
    g = grey.astype(np.float64)
    lap = g[1:-1, :-2] + g[1:-1, 2:] + g[:-2, 1:-1] + g[2:, 1:-1] - 4 * g[1:-1, 1:-1]
    return float(lap.var())


def preview_b64(img: Image.Image) -> str:
    small = img.copy()
    small.thumbnail((PROXY_EDGE, PROXY_EDGE))
    buf = io.BytesIO()
    small.save(buf, "JPEG", quality=72, optimize=True)  # no exif= : nothing carried over
    return base64.b64encode(buf.getvalue()).decode("ascii")


def analyse(path: pathlib.Path):
    """Scores for one file, and the decoded image (for a preview, if wanted)."""
    with Image.open(path) as opened:
        ts = taken_at(opened)
        img = ImageOps.exif_transpose(opened).convert("RGB")
    work = img.copy()
    work.thumbnail((PROXY_EDGE, PROXY_EDGE))
    grey_img = work.convert("L")
    if grey_img.width > 800:
        grey_img = grey_img.resize((800, max(1, int(800 * grey_img.height / grey_img.width))))
    grey = np.asarray(grey_img)
    h, w = grey.shape
    # Centre crop: a blurred background shouldn't count against a portrait.
    centre = grey[h // 5: 4 * h // 5, w // 5: 4 * w // 5]
    scores = {
        "taken_at": ts,
        "sharpness": laplacian_var(centre),
        "luma_mean": float(grey.mean()),
        "clip_pct": float(((grey < 8) | (grey > 247)).mean() * 100),
        "phash": str(imagehash.phash(work)),
    }
    return scores, img


def cull_verdict(photographer: str, scores: dict):
    """'soft', 'exposure' or None. Bursts are followed per photographer in the
    order frames arrive (camera file order); the first frame of a burst is
    never soft -- there is nothing to compare it with yet."""
    t = _parse_time(scores["taken_at"])
    ph = imagehash.hex_to_hash(scores["phash"])
    with _lock:
        prev = _burst.get(photographer)
        joins = (
            prev is not None and t is not None and prev["t"] is not None
            and 0 <= t - prev["t"] <= BURST_GAP_SECONDS
            and (prev["phash"] - ph) <= BURST_MAX_HAMMING
        )
        top = max(prev["top"], scores["sharpness"]) if joins else scores["sharpness"]
        _burst[photographer] = {"t": t, "phash": ph, "top": top}
    if not CULL:
        return None
    if scores["luma_mean"] < LUMA_DARK or scores["clip_pct"] > CLIP_FLAG_PCT:
        return "exposure"
    if joins and top > 0 and scores["sharpness"] / top < SOFT_RATIO:
        return "soft"
    return None


def photographer_of(path: pathlib.Path):
    slug = path.relative_to(ROOT).parts[0].lower()
    if not slug or len(slug) > 32 or not set(slug) <= SLUG_OK:
        return None
    return slug


def ingest(path: pathlib.Path) -> None:
    photographer = photographer_of(path)
    if photographer is None:
        log.warning("skipping %s: folder name is not a valid photographer slug", path)
        return
    if path.stat().st_size > MAX_ORIGINAL_BYTES:
        log.warning("skipping %s: over 30 MB, the server would refuse the original", path)
        return
    sha = sha1_of(path)
    target = KEEP / f"{sha}.jpg"
    scores, img = analyse(path)
    reason = cull_verdict(photographer, scores)
    body = {"sha1": sha, "photographer": photographer, "filename": path.name, **scores}
    if reason:
        # Numbers only: a culled frame's pixels stay on this laptop.
        body.update({"culled": True, "cull_reason": reason})
    else:
        body["proxy_b64"] = preview_b64(img)
    r = session.post(f"{API}/ingest", headers=headers(), json=body, timeout=60)
    if r.status_code == 400:
        # Bad input won't get better on retry: park it for a human.
        bad = KEEP / "refused"
        bad.mkdir(exist_ok=True)
        shutil.move(str(path), bad / path.name)
        log.error("server refused %s: %s (moved to %s)", path.name, r.text, bad)
        return
    r.raise_for_status()
    # Keep the original here until it is approved -- and afterwards; nothing
    # on the relay is deleted during the event.
    os.replace(path, target)
    with _lock:
        _last_shot[photographer] = time.time()
        if reason and not r.json().get("duplicate"):
            with open(PENDING, "a") as f:
                f.write(f"{photographer}\t{sha}\n")
    log.info("ingested %s/%s -> %s (%s)", photographer, path.name, sha[:10],
             f"culled: {reason}" if reason else r.json().get("suggested", "duplicate"))


def find_original(sha: str):
    """An original is in ORIGINALS_DIR, or in culled/<photographer>/ once its
    session was swept."""
    path = KEEP / f"{sha}.jpg"
    if path.exists():
        return path
    for found in CULLED_DIR.glob(f"*/{sha}.jpg"):
        return found
    return None


def read_pending():
    if not PENDING.exists():
        return []
    rows = []
    for line in PENDING.read_text().splitlines():
        parts = line.split("\t")
        if len(parts) == 2:
            rows.append((parts[0], parts[1]))
    return rows


def sweep_culled() -> None:
    """Move a finished session's culled originals to CULLED_DIR/<photographer>/.

    A session is finished when that photographer has sent nothing new for
    CULL_SESSION_MINUTES. The move is the only thing that happens: the files
    are handed to the couple with the full-size originals, never deleted.
    """
    now = time.time()
    with _lock:
        rows = read_pending()
        if not rows:
            return
        keep = []
        for photographer, sha in rows:
            # After a restart we don't know when they last shot: start the clock now.
            last = _last_shot.setdefault(photographer, now)
            if now - last < CULL_SESSION_MINUTES * 60:
                keep.append((photographer, sha))
                continue
            src = KEEP / f"{sha}.jpg"
            if src.exists():
                dest = CULLED_DIR / photographer
                dest.mkdir(parents=True, exist_ok=True)
                os.replace(src, dest / src.name)
                log.info("session over for %s: moved culled %s to %s", photographer, sha[:10], dest)
        tmp = PENDING.with_suffix(".tmp")
        tmp.write_text("".join(f"{p}\t{s}\n" for p, s in keep))
        os.replace(tmp, PENDING)


def ready_files():
    """Finished JPEGs only: not RAW, not still being written."""
    now = time.time()
    seen = set()
    for path in ROOT.glob("*/in/**/*"):
        if not path.is_file() or path.suffix.lower() not in JPEG_SUFFIXES:
            continue  # RAW, sidecars, partial uploads with temp names
        if path.name.startswith("."):
            continue
        st = path.stat()
        key = str(path)
        seen.add(key)
        # Same size as last scan, or untouched for a minute (e.g. after a restart).
        stable = _last_size.get(key) == st.st_size or now - st.st_mtime > 60
        _last_size[key] = st.st_size
        if now - st.st_mtime < SETTLE_SECONDS or not stable:
            continue
        yield path
    for key in list(_last_size):
        if key not in seen:
            del _last_size[key]


def scan_inbox(pool: ThreadPoolExecutor) -> None:
    def one(path):
        try:
            ingest(path)
        except Exception as e:  # uplink down, server 5xx: try again next loop
            log.warning("ingest retry later: %s (%s)", path.name, e)

    # In order within a photographer (camera file names count up), parallel
    # only across photographers: bursts group best when frames arrive in order.
    by_photographer: dict = {}
    for path in sorted(ready_files()):
        by_photographer.setdefault(path.relative_to(ROOT).parts[0], []).append(path)

    def run(paths):
        for path in paths:
            one(path)

    list(pool.map(run, by_photographer.values()))


def send_preview(item: dict) -> None:
    """A reviewer pressed Rescue: send this culled frame's preview, with the
    same metadata as its first ingest, so it can be reviewed like any other."""
    sha = item["sha1"]
    path = find_original(sha)
    if path is None:
        log.error("rescued frame missing on relay: %s (check the card)", sha)
        return
    scores, img = analyse(path)
    body = {"sha1": sha, "photographer": item.get("photographer"), "filename": path.name,
            **scores, "proxy_b64": preview_b64(img)}
    r = session.post(f"{API}/ingest", headers=headers(), json=body, timeout=60)
    r.raise_for_status()
    log.info("sent rescued preview %s", sha[:10])


def send_original(item: dict) -> None:
    sha = item["sha1"]
    path = find_original(sha)
    if path is None:
        log.error("approved original missing on relay: %s (check the card)", sha)
        return
    with open(path, "rb") as f:
        data = f.read()
    up = session.post(f"{API}/original", params={"sha1": sha}, data=data,
                      headers={**headers(), "Content-Type": "image/jpeg"}, timeout=180)
    if up.status_code == 409:
        log.info("no longer wanted: %s (%s)", sha[:10], up.text)
        return
    up.raise_for_status()
    log.info("uploaded original %s -> photo %s", sha[:10], up.json().get("photoId"))


def send_wanted() -> None:
    r = session.get(f"{API}/wanted", headers=headers(), timeout=30)
    r.raise_for_status()
    for item in r.json().get("wanted", []):
        try:
            if item.get("kind") == "preview":
                send_preview(item)
            else:
                send_original(item)
        except Exception as e:
            log.warning("send retry later: %s (%s)", item.get("sha1", "?")[:10], e)


def check() -> int:
    r = session.get(f"{API}/health", headers=headers(), timeout=15)
    print(r.status_code, r.text)
    return 0 if r.ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--once", action="store_true", help="one scan and one upload pass, then exit")
    parser.add_argument("--passes", type=int, default=0, help="with --once: this many passes (default 1)")
    parser.add_argument("--check", action="store_true", help="check the URL and token, then exit")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not API or not TOKEN:
        log.error("set RELAY_URL and RELAY_TOKEN")
        return 2
    if args.check:
        return check()
    KEEP.mkdir(parents=True, exist_ok=True)

    with ThreadPoolExecutor(max_workers=max(1, WORKERS)) as pool:
        passes = 0
        while True:
            try:
                scan_inbox(pool)
                send_wanted()
                sweep_culled()
            except Exception as e:  # uplink down: keep looping, nothing is lost
                log.warning("loop error: %s", e)
            passes += 1
            if args.once and passes >= max(1, args.passes):
                return 0
            time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
