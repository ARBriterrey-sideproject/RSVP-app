"""
Where the desktop relay keeps things, and its settings and FTP logins.

Everything lives in one per-user folder (platformdirs' user data dir), so
nothing on the operating system needs configuring and no admin rights are
needed:

  macOS    ~/Library/Application Support/ShorelinesRelay/
  Windows  %LOCALAPPDATA%\\ShorelinesRelay\\

  config.json             relay URL, relay key, photographer, FTP logins
  inbox/<body>/           each camera body's FTP folder (a, b, ...)
  originals/<sha1>.jpg    every original, never deleted
  originals/culled/       culled originals, once a session is over
  originals/refused/      files that could not be ingested, for a human
  partial/<body>/         uploads a camera abandoned half-way, kept
  tls/                    the self-signed FTPS certificate
  logs/relay.log

FTP passwords are stored only as a PBKDF2 hash: they are shown once, when
set, and a lost one is reset rather than shown again.
"""

import base64
import datetime as dt
import hashlib
import hmac
import ipaddress
import json
import os
import pathlib
import re
import secrets
import socket
import string
import threading
import time

APP_NAME = "ShorelinesRelay"
CONFIG_VERSION = 1

DEFAULT_FTP_PORT = 2121  # above 1023: no admin rights needed on macOS
DEFAULT_PASSIVE_PORTS = (60000, 60099)  # inside Nikon's documented 32768-61000
MAX_BODIES = 8
BODY_NAMES = string.ascii_lowercase[:MAX_BODIES]  # a, b, c, ...

# Camera menus are typed with a dial: lowercase letters and digits only, and
# none that read alike (0/o, 1/l/i).
PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
PASSWORD_LENGTH = 12  # 31^12, about 59 bits
PBKDF2_ITERATIONS = 100_000

PHOTOGRAPHER_SLUG = re.compile(r"^[a-z0-9-]{1,32}$")
# The same shape relay_agent.RELAY_KEY_PATTERN checks; createRelayKey mints it.
RELAY_KEY = re.compile(r"^srk_[A-Za-z0-9]{20}_[0-9a-f]{64}$")


class ConfigError(Exception):
    pass


# -------------------------------------------------------------------- paths --


def default_home() -> pathlib.Path:
    override = os.environ.get("SHORELINES_RELAY_HOME")
    if override:
        return pathlib.Path(override).expanduser()
    from platformdirs import user_data_dir

    return pathlib.Path(user_data_dir(APP_NAME, appauthor=False, roaming=False))


class Paths:
    def __init__(self, home):
        self.home = pathlib.Path(home)
        self.config = self.home / "config.json"
        self.inbox = self.home / "inbox"
        self.originals = self.home / "originals"
        self.culled = self.originals / "culled"
        self.partial = self.home / "partial"
        self.tls = self.home / "tls"
        self.cert = self.tls / "relay-cert.pem"
        self.key = self.tls / "relay-key.pem"
        self.cert_der = self.tls / "relay-cert.cer"
        self.logs = self.home / "logs"
        self.log_file = self.logs / "relay.log"

    def body_inbox(self, body: str) -> pathlib.Path:
        return self.inbox / body

    def make(self, bodies=()) -> None:
        for folder in (self.home, self.inbox, self.originals, self.partial, self.tls, self.logs):
            folder.mkdir(parents=True, exist_ok=True)
        for body in bodies:
            self.body_inbox(body).mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------- passwords --


def new_password() -> str:
    return "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(PASSWORD_LENGTH))


def hash_password(password: str, *, iterations: int = PBKDF2_ITERATIONS, salt: bytes = None) -> str:
    salt = salt if salt is not None else secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    b64 = lambda raw: base64.b64encode(raw).decode("ascii")  # noqa: E731
    return f"pbkdf2_sha256${iterations}${b64(salt)}${b64(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, iterations, salt, digest = stored.split("$")
        if scheme != "pbkdf2_sha256":
            return False
        expected = base64.b64decode(digest)
        actual = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), base64.b64decode(salt), int(iterations)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, expected)


# ------------------------------------------------------------------- config --


def user_for(body: str) -> str:
    """A body's FTP login: letters only, for camera menus. a -> cama."""
    return f"cam{body}"


def empty_config() -> dict:
    return {
        "version": CONFIG_VERSION,
        "relay_url": "",
        "relay_key": "",
        "photographer": "",
        "ftp_port": DEFAULT_FTP_PORT,
        "passive_ports": list(DEFAULT_PASSIVE_PORTS),
        "bodies": [],
        "disk_warn_gb": 20,
        "disk_stop_gb": 2,
    }


def check_relay_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    if url.startswith("https://") and len(url) > len("https://"):
        return url
    # Plain http only for a local emulator: a relay key must never cross a
    # network unencrypted.
    if re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?/", url + "/"):
        return url
    raise ConfigError("The relay URL must start with https://")


def check_relay_key(key: str) -> str:
    key = (key or "").strip()
    if not RELAY_KEY.match(key):
        raise ConfigError(
            "That isn't a relay key. It starts with srk_ and comes from the "
            "dashboard's Relay keys panel (ask the admin)."
        )
    return key


def check_photographer(name: str) -> str:
    name = (name or "").strip().lower()
    if not PHOTOGRAPHER_SLUG.match(name):
        raise ConfigError("A photographer name is 1-32 of a-z, 0-9 and -")
    return name


def masked_key(key: str) -> str:
    return f"{key[:8]}...{key[-4:]}" if key else "(none)"


def load(paths: Paths) -> dict:
    if not paths.config.exists():
        return None
    try:
        data = json.loads(paths.config.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ConfigError(f"Can't read {paths.config}: {e}")
    config = empty_config()
    config.update(data)
    return config


def save(paths: Paths, config: dict) -> None:
    """Written atomically, readable by this user only (it holds the relay key)."""
    paths.home.mkdir(parents=True, exist_ok=True)
    tmp = paths.config.with_suffix(".tmp")
    text = json.dumps(config, indent=2, sort_keys=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, paths.config)
    try:
        os.chmod(paths.config, 0o600)
    except OSError:
        pass  # Windows: the per-user AppData folder is the protection


def is_complete(config: dict) -> bool:
    return bool(
        config
        and config.get("relay_url")
        and config.get("relay_key")
        and config.get("photographer")
        and config.get("bodies")
    )


def set_body_count(config: dict, count: int) -> dict:
    """Keeps existing bodies (and their passwords), adds new ones, drops extra
    logins from the end. Returns {body: new password} for the bodies added --
    the only time those passwords exist outside their hash. A dropped body's
    folder and files are left alone."""
    if not 1 <= count <= MAX_BODIES:
        raise ConfigError(f"Between 1 and {MAX_BODIES} camera bodies")
    bodies = list(config.get("bodies", []))[:count]
    have = {b["name"] for b in bodies}
    added = {}
    for name in BODY_NAMES[:count]:
        if name in have:
            continue
        password = new_password()
        bodies.append(
            {
                "name": name,
                "user": user_for(name),
                "password_hash": hash_password(password),
                "password_set_at": dt.datetime.now().isoformat(timespec="seconds"),
            }
        )
        added[name] = password
    bodies.sort(key=lambda b: b["name"])
    config["bodies"] = bodies
    return added


def reset_password(config: dict, body: str) -> str:
    for entry in config.get("bodies", []):
        if entry["name"] == body:
            password = new_password()
            entry["password_hash"] = hash_password(password)
            entry["password_set_at"] = dt.datetime.now().isoformat(timespec="seconds")
            return password
    raise ConfigError(f"No camera body {body!r}")


def body_of_user(config: dict, user: str):
    for entry in config.get("bodies", []):
        if entry["user"] == user:
            return entry["name"]
    return None


# ---------------------------------------------------------------- network --


class _HostAddresses:
    """Keep at most one outstanding lookup, even if mDNS never returns."""

    def __init__(self):
        self.lock = threading.Lock()
        self.worker = None
        self.addresses = ()
        self.refresh_after = 0.0

    def _resolve(self):
        try:
            addresses = socket.gethostbyname_ex(socket.gethostname())[2]
        except OSError:
            addresses = ()
        with self.lock:
            self.addresses = addresses
            self.refresh_after = time.monotonic() + 5

    def get(self):
        with self.lock:
            if self.worker is not None and self.worker.is_alive():
                return self.addresses
            if time.monotonic() < self.refresh_after:
                return self.addresses
            # A daemon won't hold up interpreter shutdown. Give quick answers
            # a chance to make the certificate and the initial camera card.
            self.worker = threading.Thread(target=self._resolve, daemon=True)
            self.worker.start()
        self.worker.join(timeout=0.4)
        return self.addresses


_host_addresses = _HostAddresses()


def lan_addresses() -> list:
    """This laptop's IPv4 addresses that a camera could reach, best guess
    first. UDP probes only pick routes. Hostname resolution may use DNS."""
    found = []

    def add(ip):
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            return
        if addr.version != 4 or addr.is_loopback or addr.is_link_local or addr.is_unspecified:
            return
        if ip not in found:
            found.append(ip)

    for probe in ("10.255.255.255", "192.168.255.255", "172.31.255.255"):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect((probe, 1))
            add(s.getsockname()[0])
        except OSError:
            pass
        finally:
            s.close()
    for ip in _host_addresses.get():
        add(ip)
    # Private (camera-network) addresses first.
    found.sort(key=lambda ip: not ipaddress.ip_address(ip).is_private)
    return found
