"""The built-in FTP server (relay_ftp.py), over a real socket on 127.0.0.1."""

import ftplib
import io
import os
import socket
import ssl
import stat
import threading
import time

import pytest
from pyftpdlib.authorizers import AuthenticationFailed

import relay_config
import relay_ftp


@pytest.fixture
def setup(tmp_path):
    paths = relay_config.Paths(tmp_path / "home")
    config = relay_config.empty_config()
    config.update(photographer="anil", ftp_port=0, passive_ports=[0, 0])
    passwords = relay_config.set_body_count(config, 2)
    paths.make(["a", "b"])
    relay_ftp.ensure_certificate(paths, [])
    return paths, config, passwords


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


@pytest.fixture
def server(setup):
    paths, config, passwords = setup
    base = free_port()
    config["passive_ports"] = [base, base]  # one passive port is plenty here
    tracker = relay_ftp.UploadTracker(partial_root=paths.partial)
    srv = relay_ftp.build_server(config, paths, tracker, host="127.0.0.1", port=free_port())
    srv.handler.auth_failed_timeout = 0.1  # the 3 s real delay only slows the suite
    stop = threading.Event()
    thread = threading.Thread(target=relay_ftp.serve, args=(srv, stop), daemon=True)
    thread.start()
    port = srv.socket.getsockname()[1]
    yield paths, config, passwords, tracker, port
    stop.set()
    thread.join(timeout=5)


def plain(port, user, password):
    ftp = ftplib.FTP()
    ftp.connect("127.0.0.1", port, timeout=10)
    ftp.login(user, password)
    return ftp


def tls(port, user, password, cafile):
    context = ssl.create_default_context(cafile=str(cafile))
    ftp = ftplib.FTP_TLS(context=context)
    ftp.connect("127.0.0.1", port, timeout=10)
    ftp.login(user, password)  # AUTH TLS first: the password goes encrypted
    ftp.prot_p()
    return ftp


def test_authorizer_checks_the_hash_not_a_plain_password(tmp_path):
    auth = relay_ftp.HashedAuthorizer()
    auth.add_camera("cama", relay_config.hash_password("right", iterations=1000), tmp_path)
    auth.validate_authentication("cama", "right", None)
    auth.validate_authentication("cama", "right", None)  # the remembered path
    for user, pw in [("cama", "wrong"), ("cama", ""), ("camb", "right"), ("anonymous", "")]:
        with pytest.raises(AuthenticationFailed):
            auth.validate_authentication(user, pw, None)
    assert "right" not in str(auth.user_table)


def test_certificate_is_made_once(tmp_path):
    from cryptography import x509

    paths = relay_config.Paths(tmp_path)
    assert relay_ftp.ensure_certificate(paths, ["192.168.8.23"]) is True
    assert relay_ftp.ensure_certificate(paths, ["192.168.8.23"]) is False
    cert = x509.load_pem_x509_certificate(paths.cert.read_bytes())
    ips = [str(ip) for ip in cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
           .get_values_for_type(x509.IPAddress)]
    assert "192.168.8.23" in ips and "127.0.0.1" in ips
    assert cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca
    assert x509.load_der_x509_certificate(paths.cert_der.read_bytes()) == cert
    if os.name != "nt":
        assert stat.S_IMODE(paths.key.stat().st_mode) == 0o600


def test_two_bodies_same_filename_never_collide(server):
    paths, config, passwords, tracker, port = server
    a = plain(port, "cama", passwords["a"])
    a.storbinary("STOR DSC00001.JPG", io.BytesIO(b"\xff\xd8\xff from body a"))
    a.quit()
    b = tls(port, "camb", passwords["b"], paths.cert)
    b.storbinary("STOR DSC00001.JPG", io.BytesIO(b"\xff\xd8\xff from body b"))
    b.quit()
    assert (paths.body_inbox("a") / "DSC00001.JPG").read_bytes().endswith(b"body a")
    assert (paths.body_inbox("b") / "DSC00001.JPG").read_bytes().endswith(b"body b")
    snap = tracker.snapshot()
    assert snap["received"] == {"a": 1, "b": 1}
    assert tracker.completed(paths.body_inbox("a") / "DSC00001.JPG")
    assert tracker.busy(paths.body_inbox("a") / "DSC00001.JPG") is None


def test_a_body_is_locked_into_its_own_folder(server):
    paths, config, passwords, tracker, port = server
    (paths.body_inbox("b") / "secret.jpg").write_bytes(b"b's")
    ftp = plain(port, "cama", passwords["a"])
    ftp.cwd("..")
    assert ftp.pwd() == "/"
    assert "secret.jpg" not in ftp.nlst()
    with pytest.raises(ftplib.error_perm):
        ftp.retrbinary("RETR ../b/secret.jpg", lambda _: None)
    ftp.quit()


def test_wrong_password_and_unknown_user_are_refused(server):
    paths, config, passwords, tracker, port = server
    for user, pw in [("cama", passwords["b"]), ("camz", passwords["a"]), ("anonymous", "x")]:
        with pytest.raises(ftplib.error_perm):
            plain(port, user, pw)


def test_another_bodys_password_cant_log_in_as_it(server):
    paths, config, passwords, tracker, port = server
    with pytest.raises(ftplib.error_perm):
        plain(port, "camb", passwords["a"])


def wait_for(predicate, seconds=5.0):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def test_an_aborted_upload_is_kept_not_ingested_or_deleted(server):
    paths, config, passwords, tracker, port = server
    ftp = plain(port, "cama", passwords["a"])
    conn = ftp.transfercmd("STOR DSC00009.JPG")
    conn.sendall(b"\xff\xd8\xff half a jpeg")
    assert wait_for(lambda: tracker.snapshot()["uploading"] == 1)
    assert tracker.busy(paths.body_inbox("a") / "DSC00009.JPG") is not None
    try:
        ftp.abort()  # ABOR while the data connection is still open
    except (ftplib.Error, OSError):
        pass
    conn.close()
    assert wait_for(lambda: tracker.snapshot()["incomplete"] == 1)
    kept = list((paths.partial / "a").glob("*DSC00009.JPG"))
    assert kept and kept[0].read_bytes().endswith(b"half a jpeg")  # kept, not deleted
    assert not (paths.body_inbox("a") / "DSC00009.JPG").exists()  # never ingested
    assert tracker.snapshot()["received"] == {}
    ftp.close()


def test_connected_bodies_are_counted(server):
    paths, config, passwords, tracker, port = server
    a = plain(port, "cama", passwords["a"])
    assert wait_for(lambda: tracker.snapshot()["connected"].get("a") == 1)
    a.login("cama", passwords["a"])  # a camera that logs in twice in one session
    a.quit()
    assert wait_for(lambda: tracker.snapshot()["connected"].get("a") == 0)


def test_a_nearly_full_disk_refuses_new_uploads(setup):
    paths, config, passwords = setup
    config["disk_stop_gb"] = 10 ** 9  # more than any disk has
    config["passive_ports"] = [free_port()] * 2
    tracker = relay_ftp.UploadTracker(partial_root=paths.partial)
    srv = relay_ftp.build_server(config, paths, tracker, host="127.0.0.1", port=free_port())
    stop = threading.Event()
    thread = threading.Thread(target=relay_ftp.serve, args=(srv, stop), daemon=True)
    thread.start()
    try:
        ftp = plain(srv.socket.getsockname()[1], "cama", passwords["a"])
        with pytest.raises(ftplib.error_temp, match="452"):
            ftp.storbinary("STOR DSC00001.JPG", io.BytesIO(b"\xff\xd8\xff"))
        ftp.quit()
        assert tracker.refused_full == 1
        assert not (paths.body_inbox("a") / "DSC00001.JPG").exists()
    finally:
        stop.set()
        thread.join(timeout=5)


def test_tracker_marks_busy_until_finished(tmp_path):
    tracker = relay_ftp.UploadTracker(partial_root=tmp_path / "partial")
    f = tmp_path / "x.jpg"
    f.write_bytes(b"1")
    tracker.started(f)
    assert tracker.busy(f) is not None and not tracker.completed(f)
    tracker.finished("a", f, ok=True)
    assert tracker.busy(f) is None and tracker.completed(f)
    tracker.started(f)  # a resend of the same name is busy again
    assert not tracker.completed(f)


def test_same_body_resend_preserves_both_files(server):
    paths, _, passwords, _, port = server
    with plain(port, "cama", passwords["a"]) as ftp:
        for data in (b"first", b"second"):
            ftp.storbinary("STOR DSC1.JPG", io.BytesIO(data))
        with pytest.raises(ftplib.error_perm):
            ftp.delete("DSC1.JPG")
        with pytest.raises(ftplib.error_perm):
            ftp.storbinary("APPE DSC1.JPG", io.BytesIO(b"overwritten"))
    assert sorted(p.read_bytes() for p in paths.body_inbox("a").glob("*.JPG")) == [b"first", b"second"]


def test_stor_opens_exclusively_even_while_first_upload_is_busy(tmp_path):
    from types import SimpleNamespace

    class Handler(relay_ftp.CameraHandlerMixin, relay_ftp.FTPHandler):
        def __init__(self):
            self.tracker = relay_ftp.UploadTracker()
            self._restart_position = 0
            self.data_channel = None
            self.fs = SimpleNamespace(open=open)

        def run_as_current_user(self, fn, *args):
            return fn(*args)

        def respond(self, message):
            assert message.startswith("150")

    handler = Handler()
    original = str(tmp_path / "DSC1.JPG")
    first = handler.ftp_STOR(original)
    with handler._in_dtp_queue[0] as a:
        a.write(b"first")
        second = handler.ftp_STOR(original)
        with handler._in_dtp_queue[0] as b:
            b.write(b"second")
            assert a.mode == b.mode == "xb"
    assert first != second
    assert sorted(p.read_bytes() for p in tmp_path.glob("*.JPG")) == [b"first", b"second"]
