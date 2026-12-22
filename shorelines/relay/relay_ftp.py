"""
The FTP server built into the desktop relay (pyftpdlib).

One login per camera body, each locked into its own folder under inbox/, so
two bodies' DSC00001.JPG never collide. Plain FTP and explicit FTPS (AUTH TLS)
on the same port, with a self-signed certificate made on first run. Nothing
on the operating system is configured: no system accounts, no OpenSSH, no
admin rights.

The server tells the relay agent exactly when a file has finished arriving
(on_file_received), so the agent never reads a half-written JPEG, and moves a
file a camera abandoned half-way into partial/ rather than deleting it.
Camera logins can create files but cannot change or remove earlier uploads.
"""

import datetime as dt
import hmac
import ipaddress
import logging
import multiprocessing
import os
import pathlib
import secrets
import shutil
import socket
import threading
import time

from pyftpdlib.authorizers import AuthenticationFailed, DummyAuthorizer
from pyftpdlib.handlers import FTPHandler


def _import_ftp_server():
    """pyftpdlib.servers creates a multiprocessing.Lock() at import, only to
    see whether it can offer MultiprocessFTPServer (unused here). That lock
    starts multiprocessing's resource tracker: a second process that, in a
    PyInstaller build, re-runs this whole executable and outlives it. Make
    the probe fail (pyftpdlib catches it) so no tracker is ever started."""
    real_lock = multiprocessing.Lock

    def no_lock(*_args, **_kwargs):
        raise OSError("the relay doesn't use MultiprocessFTPServer")

    multiprocessing.Lock = no_lock
    try:
        from pyftpdlib.servers import FTPServer as server_class
    finally:
        multiprocessing.Lock = real_lock
    return server_class


FTPServer = _import_ftp_server()

import relay_config  # noqa: E402

log = logging.getLogger("relay.ftp")

# No append, delete or rename over a queued original.
CAMERA_PERMS = "elrmwT"


def _norm(path) -> str:
    return os.path.normcase(os.path.realpath(str(path)))


class UploadTracker:
    """What the FTP server has seen, shared with the agent and the status
    screen. Called from the FTP thread and read from the others."""

    def __init__(self, partial_root=None):
        self._lock = threading.Lock()
        self._busy = {}  # path -> when the upload started
        self._done = {}  # path -> when it finished
        self.partial_root = pathlib.Path(partial_root) if partial_root else None
        self.received = {}  # body -> files received since start
        self.last_file = {}  # body -> (name, time)
        self.connected = {}  # body -> open sessions
        self.incomplete = 0
        self.refused_full = 0

    # -- the agent's side (relay_agent.UPLOADS)
    def busy(self, path):
        with self._lock:
            return self._busy.get(_norm(path))

    def completed(self, path) -> bool:
        with self._lock:
            return _norm(path) in self._done

    # -- the FTP server's side
    def started(self, path) -> None:
        with self._lock:
            key = _norm(path)
            self._busy[key] = time.time()
            self._done.pop(key, None)

    def cancelled(self, path) -> None:
        with self._lock:
            self._busy.pop(_norm(path), None)

    def finished(self, body, path, ok: bool) -> None:
        key = _norm(path)
        if not ok:
            self._keep_partial(body, path)
        with self._lock:
            self._busy.pop(key, None)
            if ok:
                self._done[key] = time.time()
                self.received[body] = self.received.get(body, 0) + 1
                self.last_file[body] = (os.path.basename(str(path)), time.time())
            else:
                self.incomplete += 1
            # Forget finished files the agent has already moved on.
            if len(self._done) > 2000:
                for old in [p for p in self._done if not os.path.exists(p)]:
                    del self._done[old]

    def _keep_partial(self, body, path) -> None:
        """Out of the inbox so it is never ingested half-written; never deleted.
        The camera resends the whole file."""
        src = pathlib.Path(path)
        if not src.exists() or self.partial_root is None:
            return
        dest_dir = self.partial_root / (body or "unknown")
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / f"{dt.datetime.now():%Y%m%d-%H%M%S}-{secrets.token_hex(8)}-{src.name}"
        try:
            os.link(src, dest)
            src.unlink()
            log.warning("incomplete upload from body %s kept in %s", body, dest)
        except OSError as e:
            log.warning("couldn't move incomplete upload %s: %s", src, e)

    def login(self, body) -> None:
        with self._lock:
            self.connected[body] = self.connected.get(body, 0) + 1

    def logout(self, body) -> None:
        with self._lock:
            self.connected[body] = max(0, self.connected.get(body, 0) - 1)

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "received": dict(self.received),
                "last_file": dict(self.last_file),
                "connected": dict(self.connected),
                "incomplete": self.incomplete,
                "refused_full": self.refused_full,
                "uploading": len(self._busy),
            }


class HashedAuthorizer(DummyAuthorizer):
    """Camera logins checked against PBKDF2 hashes, never plain passwords.

    A successful login is remembered for this run as an HMAC under a random
    per-process key, so a camera that reconnects for every file doesn't make
    the server re-derive PBKDF2 each time.
    """

    def __init__(self):
        super().__init__()
        self._remember_key = secrets.token_bytes(32)
        self._remembered = {}

    def add_camera(self, user: str, password_hash: str, home, perm=CAMERA_PERMS) -> None:
        super().add_user(user, "", str(home), perm=perm)
        self.user_table[user]["pwd"] = password_hash

    def validate_authentication(self, username, password, handler):
        if not self.has_user(username) or username == "anonymous":
            raise AuthenticationFailed("Authentication failed.")
        tag = hmac.new(self._remember_key, password.encode("utf-8"), "sha256").digest()
        known = self._remembered.get(username)
        if known is not None and hmac.compare_digest(known, tag):
            return
        if not relay_config.verify_password(password, self.user_table[username]["pwd"]):
            raise AuthenticationFailed("Authentication failed.")
        self._remembered[username] = tag


class CameraHandlerMixin:
    """Reports uploads to the tracker, and refuses new ones when the disk is
    nearly full (the camera keeps the shot on its card and retries)."""

    tracker: UploadTracker = None
    user_to_body: dict = {}
    disk_path = None
    disk_stop_bytes = 0

    def _body(self):
        return self.user_to_body.get(self.username)

    def ftp_STOR(self, file, mode="w"):
        if self.disk_path is not None and self.disk_stop_bytes:
            try:
                free = shutil.disk_usage(self.disk_path).free
            except OSError:
                free = None
            if free is not None and free < self.disk_stop_bytes:
                self.tracker.refused_full += 1
                self.respond("452 The laptop's disk is nearly full.")
                return None
        if self._restart_position or mode != "w":
            self._restart_position = 0
            self.respond("550 Send the entire file again.")
            return None
        if os.path.lexists(file):
            stem, suffix = os.path.splitext(file)
            file = f"{stem}-{secrets.token_hex(8)}{suffix}"
        # Exclusive creation protects even simultaneous transfers.
        # Clear any old completion flag before the new path becomes visible.
        self.tracker.started(file)
        result = None
        try:
            result = super().ftp_STOR(file, "x")
            return result
        finally:
            if not result:
                self.tracker.cancelled(file)

    def on_login(self, username):
        # A second USER/PASS in one session replaces the first login.
        if getattr(self, "_counted_body", None) is not None:
            self.tracker.logout(self._counted_body)
        self._counted_body = self.user_to_body.get(username)
        self.tracker.login(self._counted_body)

    def on_disconnect(self):
        if getattr(self, "_counted_body", None) is not None:
            self.tracker.logout(self._counted_body)
            self._counted_body = None

    def on_file_received(self, file):
        self.tracker.finished(self._body(), file, ok=True)

    def on_incomplete_file_received(self, file):
        self.tracker.finished(self._body(), file, ok=False)


class CameraFTPHandler(CameraHandlerMixin, FTPHandler):
    pass


try:
    from pyftpdlib.handlers import TLS_FTPHandler

    class CameraFTPSHandler(CameraHandlerMixin, TLS_FTPHandler):
        # Both plain FTP and FTPS on one port: a camera that sends AUTH TLS
        # gets an encrypted session, one that doesn't still works.
        tls_control_required = False
        tls_data_required = False

except ImportError:  # pyOpenSSL missing: plain FTP only
    CameraFTPSHandler = None


# --------------------------------------------------------------- the cert --


def ensure_certificate(paths: relay_config.Paths, addresses=()) -> bool:
    """A self-signed certificate for FTPS, made once. Also written as a DER
    .cer file, the form cameras that check a server's certificate load from a
    card. Returns True if it was made now."""
    if paths.cert.exists() and paths.key.exists():
        return False
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    paths.tls.mkdir(parents=True, exist_ok=True)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    host = socket.gethostname() or "relay"
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"Shorelines relay ({host})"[:64])])
    alt = [x509.DNSName("localhost")]
    try:
        alt.append(x509.DNSName(host))
    except ValueError:
        pass
    for ip in {"127.0.0.1", *addresses}:
        alt.append(x509.IPAddress(ipaddress.ip_address(ip)))
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=3 * 365))
        .add_extension(x509.SubjectAlternativeName(alt), critical=False)
        # Its own root: a camera that wants "the root certificate" loads this.
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, key_encipherment=True, key_cert_sign=True,
                content_commitment=False, data_encipherment=False, key_agreement=False,
                crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    )
    fd = os.open(paths.key, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(key_pem)
    paths.cert.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    paths.cert_der.write_bytes(cert.public_bytes(serialization.Encoding.DER))
    return True


# ------------------------------------------------------------- the server --


def build_server(config: dict, paths: relay_config.Paths, tracker: UploadTracker,
                 host: str = "0.0.0.0", port: int = None, tls: bool = True):
    authorizer = HashedAuthorizer()
    user_to_body = {}
    for body in config["bodies"]:
        home = paths.body_inbox(body["name"])
        home.mkdir(parents=True, exist_ok=True)
        authorizer.add_camera(body["user"], body["password_hash"], home)
        user_to_body[body["user"]] = body["name"]

    base = CameraFTPSHandler if (tls and CameraFTPSHandler is not None) else CameraFTPHandler
    attrs = {
        "authorizer": authorizer,
        "tracker": tracker,
        "user_to_body": user_to_body,
        "disk_path": str(paths.home),
        "disk_stop_bytes": int(float(config.get("disk_stop_gb", 2)) * 1024 ** 3),
        "banner": "Shorelines camera relay ready.",
        "passive_ports": range(int(config["passive_ports"][0]), int(config["passive_ports"][1]) + 1),
        "permit_foreign_addresses": False,
    }
    if base is not CameraFTPHandler:
        attrs["certfile"] = str(paths.cert)
        attrs["keyfile"] = str(paths.key)
        attrs["ssl_context"] = None  # built from the files on first use
    handler = type("RelayHandler", (base,), attrs)
    server = FTPServer((host, int(config["ftp_port"]) if port is None else port), handler)
    server.max_cons = 64
    server.max_cons_per_ip = 16
    return server


def serve(server, stop: threading.Event) -> None:
    """Runs the server until `stop` is set, then closes every connection. One
    poll at a time, so the stop event is seen within half a second."""
    log.info("FTP server listening on %s:%s", *server.address[:2])
    try:
        while not stop.is_set():
            # The IO loop itself: serve_forever() would log a start line per call.
            server.ioloop.loop(0.5, blocking=False)
    finally:
        server.close_all()
        log.info("FTP server stopped")
