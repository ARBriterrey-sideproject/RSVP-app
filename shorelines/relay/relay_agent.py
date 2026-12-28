#!/usr/bin/env python3
"""
Camera relay agent -- spec section 4.6.4, adapted to this app's API
(docs/face-search/Camera_Relay.md).

The culling and upload engine. It runs in one of two layouts:

  * "bodies" (the desktop program, shorelines_relay.py): one photographer's
    own Mac or Windows laptop. Their camera bodies send JPEGs over FTP into
    INBOX/<body>/ (a, b, ...), and the photographer is fixed -- it comes from
    their relay key, never from a folder name.
  * "photographers" (the Linux appendix of README.md): one organiser-run
    laptop with OpenSSH accounts, where every photographer's cameras send
    over SFTP into CAMERA_ROOT/<photographer>/in/ and the folder names the
    photographer. Run this file directly, configured by environment variables.

For each finished JPEG this agent:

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
ever uploaded in full. With a relay key, /wanted lists that photographer's
shots only.

Once a photographer has sent nothing for CULL_SESSION_MINUTES (30), their
session is taken as finished and their culled originals move to
ORIGINALS_DIR/culled/<photographer>/. The agent never deletes anything: the
culled folder goes to the couple with the full-size files.

Idempotent: the server keys everything by sha1, so a camera resend, a crash
between ingest and move, or a restart is harmless. The uplink can drop at any
time; files keep arriving on disk and the loop catches up when it returns.

The only credential here is a bearer secret: a per-photographer relay key
(RELAY_KEY, "srk_..."), or on an organiser-run laptop the shared RELAY_TOKEN.
No cloud keys.
"""

import argparse
import base64
import hashlib
import io
import logging
import os
import pathlib
import re
import secrets
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import imagehash
import numpy as np
import requests
from PIL import Image, ImageOps

log = logging.getLogger("relay")

# A per-photographer relay key, as createRelayKey mints it: "srk_", the key's
# Firestore id (20 letters and digits), "_", 64 hex characters of secret.
RELAY_KEY_PATTERN = re.compile(r"^srk_[A-Za-z0-9]{20}_[0-9a-f]{64}$")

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

# ---------------------------------------------------------------- settings --
# Module-level so the Linux path keeps working as `python relay_agent.py`
# with environment variables; the desktop program calls configure() instead.

ROOT = pathlib.Path(os.environ.get("CAMERA_ROOT", "/srv/cameras"))
KEEP = pathlib.Path(os.environ.get("ORIGINALS_DIR", "/srv/originals"))
API = os.environ.get("RELAY_URL", "").rstrip("/")
TOKEN = os.environ.get("RELAY_TOKEN", "")
KEY = os.environ.get("RELAY_KEY", "")
WORKERS = int(os.environ.get("WORKERS", "2"))
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "3"))
# After the relay refuses our key, ask only /health, this often, until it is
# accepted again: not every waiting frame every POLL_SECONDS.
KEY_RETRY_SECONDS = 60.0
# This many frames in a row with no connection ends a pass early, so an
# offline laptop doesn't re-score its whole queue over and over.
UNREACHABLE_LIMIT = 3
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
# "photographers": ROOT/<photographer>/in/**; "bodies": ROOT/<body>/** for
# the one PHOTOGRAPHER.
LAYOUT = os.environ.get("RELAY_LAYOUT", "photographers")
PHOTOGRAPHER = os.environ.get("RELAY_PHOTOGRAPHER", "")
# Optional: an object with busy(path) and completed(path), set by an
# in-process FTP server so a file still being uploaded is never read.
UPLOADS = None


def configure(
    *,
    root=None,
    originals=None,
    culled=None,
    api=None,
    key=None,
    token=None,
    layout=None,
    photographer=None,
    workers=None,
    poll_seconds=None,
    settle_seconds=None,
    cull=None,
    cull_session_minutes=None,
    uploads=None,
):
    """Sets the agent up without environment variables (the desktop program)."""
    global _wanted_after
    _wanted_after = None
    global ROOT, KEEP, CULLED_DIR, PENDING, API, KEY, TOKEN, LAYOUT, PHOTOGRAPHER
    global WORKERS, POLL_SECONDS, SETTLE_SECONDS, CULL, CULL_SESSION_MINUTES, UPLOADS
    if root is not None:
        ROOT = pathlib.Path(root)
    if originals is not None:
        KEEP = pathlib.Path(originals)
        CULLED_DIR = KEEP / "culled"
        PENDING = KEEP / ".culled-pending.tsv"
    if culled is not None:
        CULLED_DIR = pathlib.Path(culled)
    if api is not None:
        API = api.rstrip("/")
    if key is not None:
        KEY = key
    if token is not None:
        TOKEN = token
    if layout is not None:
        if layout not in ("photographers", "bodies"):
            raise ValueError("layout must be photographers or bodies")
        LAYOUT = layout
    if photographer is not None:
        PHOTOGRAPHER = photographer
    if workers is not None:
        WORKERS = workers
    if poll_seconds is not None:
        POLL_SECONDS = poll_seconds
    if settle_seconds is not None:
        SETTLE_SECONDS = settle_seconds
    if cull is not None:
        CULL = cull
    if cull_session_minutes is not None:
        CULL_SESSION_MINUTES = cull_session_minutes
    if uploads is not None:
        UPLOADS = uploads


def is_relay_key(value: str) -> bool:
    return bool(RELAY_KEY_PATTERN.match(value or ""))


def credential() -> str:
    """The bearer secret: a photographer's relay key wins over RELAY_TOKEN."""
    return KEY or TOKEN


def headers():
    return {"Authorization": "Bearer " + credential()}


# ------------------------------------------------------------------- stats --


class Stats:
    """What the desktop status screen shows. Thread-safe counters only."""

    def __init__(self):
        self._lock = threading.Lock()
        self.sent_previews = 0
        self.sent_culled = 0
        self.duplicates = 0
        self.refused = 0
        self.originals_sent = 0
        self.previews_rescued = 0
        self.errors = 0
        self.last_error = ""
        self.last_error_at = 0.0
        self.waiting_files = 0
        self.wanted = 0
        self.api_ok_at = 0.0
        self.api_fail_at = 0.0
        self.api_status = 0  # last HTTP status from the relay, 0 = unreachable

    def add(self, field: str, n: int = 1) -> None:
        with self._lock:
            setattr(self, field, getattr(self, field) + n)

    def set(self, **fields) -> None:
        with self._lock:
            for name, value in fields.items():
                setattr(self, name, value)

    def error(self, message: str) -> None:
        with self._lock:
            self.errors += 1
            self.last_error = message[:200]
            self.last_error_at = time.time()

    def api(self, status: int) -> None:
        with self._lock:
            self.api_status = status
            if 200 <= status < 500 and status not in (401, 403):
                self.api_ok_at = time.time()
            else:
                self.api_fail_at = time.time()

    def snapshot(self) -> dict:
        with self._lock:
            return {k: v for k, v in self.__dict__.items() if not k.startswith("_")}


stats = Stats()

session = requests.Session()
_key_refused = threading.Event()  # the relay's last answer was 401
_last_size: dict = {}
_lock = threading.Lock()
# Per burst source (a photographer, or one camera body in the desktop layout):
# the burst so far (last frame's time and pHash, the sharpest frame's
# sharpness). Per photographer: when their last new shot arrived.
_burst: dict = {}
_last_shot: dict = {}


def _request(method: str, url: str, **kwargs) -> requests.Response:
    try:
        r = session.request(method, url, **kwargs)
    except requests.RequestException:
        stats.api(0)
        raise
    stats.api(r.status_code)
    if r.status_code == 401:
        _key_refused.set()
    else:
        _key_refused.clear()
    return r


def names_photographer() -> bool:
    """Whether requests must name the photographer. A desktop laptop's key
    already does, and the server goes by the key; a folder name or a typo made
    during an offline setup must not be able to contradict it."""
    return not (KEY and LAYOUT == "bodies")


def refusal_of(r: requests.Response):
    """The server's reason when it will never take this frame, else None. 403
    is another photographer's frame; a 403 that isn't ours to read (a proxy or
    login page in the way) is not a verdict on the frame."""
    if r.status_code == 400:
        return r.text[:200]
    if r.status_code == 403 and not names_photographer():
        try:
            return str(r.json()["error"])[:200]
        except (ValueError, KeyError, TypeError):
            return None
    return None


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


def cull_verdict(burst_key: str, scores: dict):
    """'soft', 'exposure' or None. Bursts are followed per source (a
    photographer, or one camera body) in the order frames arrive (camera file
    order); the first frame of a burst is never soft -- there is nothing to
    compare it with yet."""
    t = _parse_time(scores["taken_at"])
    ph = imagehash.hex_to_hash(scores["phash"])
    with _lock:
        prev = _burst.get(burst_key)
        joins = (
            prev is not None and t is not None and prev["t"] is not None
            and 0 <= t - prev["t"] <= BURST_GAP_SECONDS
            and (prev["phash"] - ph) <= BURST_MAX_HAMMING
        )
        top = max(prev["top"], scores["sharpness"]) if joins else scores["sharpness"]
        _burst[burst_key] = {"t": t, "phash": ph, "top": top}
    if not CULL:
        return None
    if scores["luma_mean"] < LUMA_DARK or scores["clip_pct"] > CLIP_FLAG_PCT:
        return "exposure"
    if joins and top > 0 and scores["sharpness"] / top < SOFT_RATIO:
        return "soft"
    return None


def source_of(path: pathlib.Path) -> str:
    """The first folder under ROOT: a photographer, or a camera body."""
    return path.relative_to(ROOT).parts[0]


def photographer_of(path: pathlib.Path):
    if LAYOUT == "bodies":
        # The desktop program: one photographer, from their relay key.
        slug = PHOTOGRAPHER
    else:
        slug = source_of(path).lower()
    if not slug or len(slug) > 32 or not set(slug) <= SLUG_OK:
        return None
    return slug


def burst_key_of(path: pathlib.Path, photographer: str) -> str:
    # Two bodies shoot independent sequences: follow each body's bursts on
    # its own. The server still groups across bodies by camera time.
    return f"{photographer}/{source_of(path)}" if LAYOUT == "bodies" else photographer


def park(path: pathlib.Path, why: str) -> None:
    """A file that can never be ingested: kept, out of the inbox, for a human."""
    bad = KEEP / "refused"
    bad.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"^relay-[0-9a-f]{24}-", "", path.name)
    try:
        os.link(path, bad / name)
    except FileExistsError:
        os.link(path, bad / path.name)
    path.unlink()
    stats.add("refused")
    stats.error(f"{path.name}: {why}")
    log.error("parked %s in %s: %s", path.name, bad, why)


def ingest(path: pathlib.Path) -> None:
    photographer = photographer_of(path)
    if photographer is None:
        log.warning("skipping %s: folder name is not a valid photographer slug", path)
        return
    # Claim before hashing. A replacement at the camera path is another
    # queued file. A crash leaves a normal, discoverable JPEG for retry.
    name = re.sub(r"^relay-[0-9a-f]{24}-", "", path.name)
    claimed = path.with_name(f"relay-{secrets.token_hex(12)}-{name}")
    # Reserve the destination exclusively. Even a name collision must not
    # let a POSIX rename replace a queued original.
    with claimed.open("xb"):
        pass
    try:
        path.replace(claimed)
    except OSError as exc:
        claimed.unlink()
        if getattr(exc, "winerror", None) == 32:
            # Windows sharing violation: the writer still has the original
            # open. Leave it queued for the next scan, like a busy FTP file.
            return
        raise
    try:
        _ingest_claimed(claimed, photographer, name)
    except Exception:
        if claimed.exists():
            try:
                os.link(claimed, path)
            except FileExistsError:
                pass  # both remain queued
            else:
                claimed.unlink()
        raise


def _ingest_claimed(path, photographer, name):
    if path.stat().st_size > MAX_ORIGINAL_BYTES:
        park(path, "over 30 MB, the server would refuse the original")
        return
    sha = sha1_of(path)
    target = KEEP / f"{sha}.jpg"
    try:
        scores, img = analyse(path)
    except PermissionError:
        raise  # still held open by something: try again next pass
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as e:
        # Truncated or not a JPEG at all: it won't decode on a retry either.
        park(path, f"not a readable JPEG ({e})")
        return
    reason = cull_verdict(burst_key_of(path, photographer), scores)
    body = {"sha1": sha, "filename": name, **scores}
    if names_photographer():
        body["photographer"] = photographer
    if reason:
        # Numbers only: a culled frame's pixels stay on this laptop.
        body.update({"culled": True, "cull_reason": reason})
    else:
        body["proxy_b64"] = preview_b64(img)
    r = _request("POST", f"{API}/ingest", headers=headers(), json=body, timeout=60)
    refusal = refusal_of(r)
    if refusal is not None:
        # That won't get better on retry: park it for a human.
        park(path, f"server refused it: {refusal}")
        return
    r.raise_for_status()
    # Keep the original here until it is approved -- and afterwards; nothing
    # on the relay is deleted during the event.
    result = r.json()
    if not isinstance(result, dict) or result.get("ok") is not True:
        raise ValueError("missing ingest acknowledgement")
    # A separate SFTP writer could still have an open handle across rename.
    if sha1_of(path) != sha:
        raise ValueError("file changed during ingest")
    archive(path, target)
    with _lock:
        _last_shot[photographer] = time.time()
        if reason and not result.get("duplicate"):
            with open(PENDING, "a") as f:
                f.write(f"{photographer}\t{sha}\n")
    if result.get("duplicate"):
        stats.add("duplicates")
    elif reason:
        stats.add("sent_culled")
    else:
        stats.add("sent_previews")
    log.info("ingested %s/%s -> %s (%s)", photographer, path.name, sha[:10],
             f"culled: {reason}" if reason else result.get("suggested", "duplicate"))


def archive(path, target):
    """Never replace an original, even on a duplicate or a hash collision."""
    try:
        os.link(path, target)
    except FileExistsError:
        if path.read_bytes() != target.read_bytes():
            raise FileExistsError(f"different original already stored at {target}")
    path.unlink()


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
                archive(src, dest / src.name)
                log.info("session over for %s: moved culled %s to %s", photographer, sha[:10], dest)
        tmp = PENDING.with_suffix(".tmp")
        tmp.write_text("".join(f"{p}\t{s}\n" for p, s in keep))
        os.replace(tmp, PENDING)


def _inbox_files():
    pattern = "*/**/*" if LAYOUT == "bodies" else "*/in/**/*"
    return ROOT.glob(pattern)


def ready_files():
    """Finished JPEGs only: not RAW, not still being written."""
    now = time.time()
    seen = set()
    waiting = 0
    for path in _inbox_files():
        if not path.is_file() or path.suffix.lower() not in JPEG_SUFFIXES:
            continue  # RAW, sidecars, partial uploads with temp names
        if path.name.startswith("."):
            continue
        try:
            st = path.stat()
        except FileNotFoundError:
            continue  # moved by another worker between glob and stat
        key = str(path)
        seen.add(key)
        waiting += 1
        if UPLOADS is not None:
            busy_since = UPLOADS.busy(path)
            if busy_since is not None:
                continue  # the FTP server is still writing it
            if UPLOADS.completed(path):
                yield path  # the FTP server saw the whole file arrive
                continue
        # Same size as last scan, or untouched for a minute (e.g. after a restart).
        stable = _last_size.get(key) == st.st_size or now - st.st_mtime > 60
        _last_size[key] = st.st_size
        if now - st.st_mtime < SETTLE_SECONDS or not stable:
            continue
        yield path
    for key in list(_last_size):
        if key not in seen:
            del _last_size[key]
    stats.set(waiting_files=waiting)


def scan_inbox(pool: ThreadPoolExecutor, stop=None) -> None:
    def one(path) -> bool:
        """False when the relay couldn't be reached at all."""
        try:
            ingest(path)
        except Exception as e:  # uplink down, server 5xx: try again next loop
            stats.error(f"ingest retry later: {path.name} ({e})")
            log.warning("ingest retry later: %s (%s)", path.name, e)
            return not isinstance(e, requests.ConnectionError)
        return True

    # In order within a source (camera file names count up), parallel only
    # across sources: bursts group best when frames arrive in order.
    by_source: dict = {}
    for path in sorted(ready_files()):
        by_source.setdefault(source_of(path), []).append(path)

    def run(paths):
        unreachable = 0
        for path in paths:
            if (stop is not None and stop.is_set()) or _key_refused.is_set():
                return
            unreachable = 0 if one(path) else unreachable + 1
            if unreachable >= UNREACHABLE_LIMIT:
                return

    list(pool.map(run, by_source.values()))


def send_preview(item: dict) -> None:
    """A reviewer pressed Rescue: send this culled frame's preview, with the
    same metadata as its first ingest, so it can be reviewed like any other."""
    sha = item["sha1"]
    path = find_original(sha)
    if path is None:
        stats.error(f"rescued frame missing here: {sha[:10]}")
        log.error("rescued frame missing on relay: %s (check the card)", sha)
        return
    scores, img = analyse(path)
    body = {"sha1": sha, "photographer": item.get("photographer"), "filename": path.name,
            **scores, "proxy_b64": preview_b64(img)}
    r = _request("POST", f"{API}/ingest", headers=headers(), json=body, timeout=60)
    r.raise_for_status()
    stats.add("previews_rescued")
    log.info("sent rescued preview %s", sha[:10])


def send_original(item: dict) -> None:
    sha = item["sha1"]
    path = find_original(sha)
    if path is None:
        stats.error(f"approved original missing here: {sha[:10]}")
        log.error("approved original missing on relay: %s (check the card)", sha)
        return
    with open(path, "rb") as f:
        data = f.read()
    up = _request("POST", f"{API}/original", params={"sha1": sha}, data=data,
                  headers={**headers(), "Content-Type": "image/jpeg"}, timeout=180)
    if up.status_code == 409:
        log.info("no longer wanted: %s (%s)", sha[:10], up.text)
        return
    up.raise_for_status()
    stats.add("originals_sent")
    log.info("uploaded original %s -> photo %s", sha[:10], up.json().get("photoId"))


_wanted_after = None


def send_wanted(stop=None) -> None:
    global _wanted_after
    params = {"after": _wanted_after} if _wanted_after else {}
    r = _request("GET", f"{API}/wanted", headers=headers(), params=params, timeout=30)
    r.raise_for_status()
    page = r.json()
    items = page.get("wanted", [])
    # One page per poll. Wrap at the end to retry missing/refused originals.
    _wanted_after = page.get("next")
    stats.set(wanted=len(items))
    for item in items:
        if (stop is not None and stop.is_set()) or _key_refused.is_set():
            return
        try:
            if item.get("kind") == "preview":
                send_preview(item)
            else:
                send_original(item)
        except Exception as e:
            stats.error(f"send retry later: {item.get('sha1', '?')[:10]} ({e})")
            log.warning("send retry later: %s (%s)", item.get("sha1", "?")[:10], e)


def health() -> requests.Response:
    return _request("GET", f"{API}/health", headers=headers(), timeout=15)


def check() -> int:
    r = health()
    print(r.status_code, r.text)
    return 0 if r.ok else 1


def run_loop(stop=None, once=False, passes=1) -> int:
    """The agent's loop: ingest, send what's wanted, sweep finished sessions.
    Stops when `stop` (a threading.Event) is set, or after `passes` with once
    (then 1 means the relay refused the key)."""
    KEEP.mkdir(parents=True, exist_ok=True)

    def pause(seconds):
        if stop is not None:
            stop.wait(seconds)
        else:
            time.sleep(seconds)
    with ThreadPoolExecutor(max_workers=max(1, WORKERS)) as pool:
        done = 0
        verified = LAYOUT != "bodies"
        while stop is None or not stop.is_set():
            if _key_refused.is_set() and not once:
                try:
                    health()  # clears _key_refused if the key works again
                except requests.RequestException:
                    pass
                if _key_refused.is_set():
                    list(ready_files())  # keeps the status screen's "waiting" true
                    pause(KEY_RETRY_SECONDS)
                    continue
                log.info("the relay accepts this key again: carrying on")
            try:
                if not verified:
                    # Also covers offline setup, reconnection and --once.
                    response = health()
                    response.raise_for_status()
                    if response.json().get("photographer") != PHOTOGRAPHER:
                        raise ValueError("key does not match this camera name; queued photos held")
                    verified = True
                scan_inbox(pool, stop)
                if stop is not None and stop.is_set():
                    break
                send_wanted(stop)
                sweep_culled()
            except Exception as e:  # uplink down: keep looping, nothing is lost
                if not verified:
                    list(ready_files())
                stats.error(f"loop error: {e}")
                log.warning("loop error: %s", e)
            done += 1
            if once and done >= max(1, passes):
                return 1 if not verified or _key_refused.is_set() else 0
            if _key_refused.is_set():
                log.error("the relay refused this laptop's key: nothing is sent until it is "
                          "accepted (photos keep arriving and are kept here)")
            pause(POLL_SECONDS)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--once", action="store_true", help="one scan and one upload pass, then exit")
    parser.add_argument("--passes", type=int, default=0, help="with --once: this many passes (default 1)")
    parser.add_argument("--check", action="store_true", help="check the URL and credential, then exit")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not API or not credential():
        log.error("set RELAY_URL and RELAY_KEY (or, on an organiser-run laptop, RELAY_TOKEN)")
        return 2
    if KEY and not is_relay_key(KEY):
        log.error("RELAY_KEY doesn't look like a relay key (srk_...)")
        return 2
    if LAYOUT == "bodies" and photographer_of(ROOT / "x" / "y") is None:
        log.error("RELAY_LAYOUT=bodies needs RELAY_PHOTOGRAPHER (a-z, 0-9, -)")
        return 2
    if args.check:
        return check()
    return run_loop(once=args.once, passes=args.passes)


if __name__ == "__main__":
    sys.exit(main())
