#!/usr/bin/env python3
"""
On-site camera relay agent -- spec section 4.6.4, adapted to this app's API
(docs/face-search/Camera_Relay.md).

Runs on the laptop at the venue. Cameras send JPEGs over SFTP into
CAMERA_ROOT/<photographer>/in/. For each finished JPEG this agent:

  1. hashes it (sha1), makes a ~1600 px preview, measures sharpness,
     exposure and clipping, and computes a perceptual hash;
  2. POSTs metadata + the base64 preview to <RELAY_URL>/ingest;
  3. moves the original to ORIGINALS_DIR/<sha1>.jpg, where it stays.

Then it asks <RELAY_URL>/wanted which shots the couple approved, and POSTs
each original's bytes to <RELAY_URL>/original?sha1=<sha1>. Rejected shots are
never uploaded in full.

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

import cv2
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

JPEG_SUFFIXES = {".jpg", ".jpeg"}
MAX_ORIGINAL_BYTES = 30 * 1024 * 1024  # the server's limit
PROXY_EDGE = 1600
SLUG_OK = set("abcdefghijklmnopqrstuvwxyz0123456789-")

# EXIF tag numbers
DATETIME_ORIGINAL = 36867
SUBSEC_ORIGINAL = 37521
EXIF_IFD = 0x8769

session = requests.Session()
_last_size: dict = {}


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


def analyse(path: pathlib.Path) -> dict:
    with Image.open(path) as opened:
        ts = taken_at(opened)
        img = ImageOps.exif_transpose(opened).convert("RGB")
    img.thumbnail((PROXY_EDGE, PROXY_EDGE))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=72, optimize=True)  # no exif= : nothing carried over

    grey = cv2.cvtColor(np.asarray(img), cv2.COLOR_RGB2GRAY)
    if grey.shape[1] > 800:
        grey = cv2.resize(grey, (800, int(800 * grey.shape[0] / grey.shape[1])))
    h, w = grey.shape
    # Centre crop: a blurred background shouldn't count against a portrait.
    centre = grey[h // 5: 4 * h // 5, w // 5: 4 * w // 5]
    return {
        "proxy_b64": base64.b64encode(buf.getvalue()).decode("ascii"),
        "taken_at": ts,
        "sharpness": float(cv2.Laplacian(centre, cv2.CV_64F).var()),
        "luma_mean": float(grey.mean()),
        "clip_pct": float(((grey < 8) | (grey > 247)).mean() * 100),
        "phash": str(imagehash.phash(img)),
    }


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
    body = {"sha1": sha, "photographer": photographer, "filename": path.name, **analyse(path)}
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
    log.info("ingested %s/%s -> %s (%s)", photographer, path.name, sha[:10],
             r.json().get("suggested", "duplicate"))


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


def send_approved() -> None:
    r = session.get(f"{API}/wanted", headers=headers(), timeout=30)
    r.raise_for_status()
    for item in r.json().get("wanted", []):
        sha = item["sha1"]
        path = KEEP / f"{sha}.jpg"
        if not path.exists():
            log.error("approved original missing on relay: %s (check the card)", sha)
            continue
        try:
            with open(path, "rb") as f:
                data = f.read()
            up = session.post(f"{API}/original", params={"sha1": sha}, data=data,
                              headers={**headers(), "Content-Type": "image/jpeg"}, timeout=180)
            if up.status_code == 409:
                log.info("no longer wanted: %s (%s)", sha[:10], up.text)
                continue
            up.raise_for_status()
            log.info("uploaded original %s -> photo %s", sha[:10], up.json().get("photoId"))
        except Exception as e:
            log.warning("upload retry later: %s (%s)", sha[:10], e)


def check() -> int:
    r = session.get(f"{API}/health", headers=headers(), timeout=15)
    print(r.status_code, r.text)
    return 0 if r.ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--once", action="store_true", help="one scan and one upload pass, then exit")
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
                send_approved()
            except Exception as e:  # uplink down: keep looping, nothing is lost
                log.warning("loop error: %s", e)
            passes += 1
            if args.once and passes >= 1:
                return 0
            time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
