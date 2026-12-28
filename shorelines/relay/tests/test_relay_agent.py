"""The agent's credential header, the desktop layout, and a whole local run:
cameras -> built-in FTP server -> agent -> a stand-in relay over HTTP."""

import base64
import hashlib
import importlib
import io
import json
import os
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest

import fake_camera
import relay_agent
import relay_config
import relay_ftp
import shorelines_relay

KEY = "srk_" + "A1b2C3d4E5f6G7h8I9j0" + "_" + "0123456789abcdef" * 4
TOKEN = "f" * 48


@pytest.fixture(autouse=True)
def fresh_agent(monkeypatch):
    """relay_agent keeps module state (settings, bursts, counters)."""
    for name in ("RELAY_KEY", "RELAY_TOKEN", "RELAY_URL", "CAMERA_ROOT", "ORIGINALS_DIR"):
        monkeypatch.delenv(name, raising=False)
    importlib.reload(relay_agent)
    yield
    importlib.reload(relay_agent)


# ------------------------------------------------------------------ header --


def test_header_sends_the_relay_key():
    relay_agent.configure(key=KEY, token="")
    assert relay_agent.headers() == {"Authorization": f"Bearer {KEY}"}


def test_a_relay_key_wins_over_the_shared_token():
    relay_agent.configure(key=KEY, token=TOKEN)
    assert relay_agent.headers()["Authorization"] == f"Bearer {KEY}"


def test_organiser_laptop_still_sends_relay_token():
    relay_agent.configure(key="", token=TOKEN)
    assert relay_agent.headers()["Authorization"] == f"Bearer {TOKEN}"


def test_desktop_never_sends_the_shared_token_even_if_the_machine_has_one(monkeypatch, tmp_path):
    monkeypatch.setenv("RELAY_TOKEN", TOKEN)
    importlib.reload(relay_agent)
    assert relay_agent.TOKEN == TOKEN
    config = {"relay_url": "https://x/relay", "relay_key": KEY, "photographer": "anil"}
    shorelines_relay.configure_agent(config, relay_config.Paths(tmp_path))
    assert relay_agent.TOKEN == ""
    assert relay_agent.headers()["Authorization"] == f"Bearer {KEY}"


def test_relay_key_shape():
    assert relay_agent.is_relay_key(KEY)
    assert not relay_agent.is_relay_key(TOKEN)
    assert not relay_agent.is_relay_key("Bearer " + KEY)
    assert relay_agent.RELAY_KEY_PATTERN.pattern == relay_config.RELAY_KEY.pattern


# ------------------------------------------------------- desktop layout --


def test_photographer_comes_from_the_key_not_the_folder(tmp_path):
    relay_agent.configure(root=tmp_path, layout="bodies", photographer="anil")
    path = tmp_path / "b" / "DSC00001.JPG"
    assert relay_agent.photographer_of(path) == "anil"
    assert relay_agent.burst_key_of(path, "anil") == "anil/b"
    relay_agent.configure(layout="photographers")
    assert relay_agent.photographer_of(tmp_path / "ravi" / "in" / "x.jpg") == "ravi"
    assert relay_agent.burst_key_of(tmp_path / "ravi" / "in" / "x.jpg", "ravi") == "ravi"


def test_ready_files_waits_for_the_ftp_server(tmp_path):
    tracker = relay_ftp.UploadTracker()
    relay_agent.configure(root=tmp_path, layout="bodies", photographer="anil",
                          settle_seconds=3600, uploads=tracker)
    inbox = tmp_path / "a"
    inbox.mkdir()
    done, writing, old = inbox / "DSC1.JPG", inbox / "DSC2.JPG", inbox / "DSC3.NEF"
    for f in (done, writing, old):
        f.write_bytes(b"x")
    tracker.started(done)
    tracker.finished("a", done, ok=True)
    tracker.started(writing)
    # done: the server saw it finish, no settle wait. writing: still open.
    assert list(relay_agent.ready_files()) == [done]
    assert relay_agent.stats.snapshot()["waiting_files"] == 2


# ------------------------------------------------------ a whole local run --


class QuickHTTPServer(ThreadingHTTPServer):
    """No reverse-DNS lookup of 127.0.0.1 on bind (it can take half a minute)."""

    def server_bind(self):
        import socketserver

        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class FakeRelay(BaseHTTPRequestHandler):
    """Just enough of the `relay` function: checks the key, records bodies."""

    ingests: list = []
    originals: dict = {}
    wanted: list = []
    hits: list = []  # (method, route, status), in order
    ingest_status = 200
    key = KEY

    def log_message(self, *args):
        pass

    def _send(self, status, body):
        FakeRelay.hits.append((self.command, urlparse(self.path).path.rsplit("/", 1)[-1], status))
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorised(self):
        if self.headers.get("Authorization") != f"Bearer {self.key}":
            self._send(401, {"error": "unauthorized"})
            return False
        return True

    def do_GET(self):
        if not self._authorised():
            return
        path = urlparse(self.path).path
        if path.endswith("/health"):
            self._send(200, {"ok": True, "photographer": "anil", "keyId": "A1b2C3d4E5f6G7h8I9j0"})
        elif path.endswith("/wanted"):
            self._send(200, {"wanted": list(self.wanted)})
        else:
            self._send(404, {})

    def do_POST(self):
        if not self._authorised():
            return
        url = urlparse(self.path)
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if url.path.endswith("/ingest"):
            item = json.loads(body)
            if FakeRelay.ingest_status != 200:
                self._send(FakeRelay.ingest_status, {"error": "that shot belongs to another photographer"})
                return
            FakeRelay.ingests.append(item)
            self._send(200, {"ok": True, "duplicate": False, "suggested": "best"})
        elif url.path.endswith("/original"):
            sha = parse_qs(url.query)["sha1"][0]
            FakeRelay.originals[sha] = body
            FakeRelay.wanted = [w for w in FakeRelay.wanted if w["sha1"] != sha]
            self._send(200, {"ok": True, "photoId": "p-" + sha[:6]})
        else:
            self._send(404, {})


def test_cameras_to_relay_end_to_end(tmp_path):
    FakeRelay.ingests, FakeRelay.originals, FakeRelay.wanted = [], {}, []
    http = QuickHTTPServer(("127.0.0.1", 0), FakeRelay)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{http.server_address[1]}/demo/asia-south1/relay"

    paths = relay_config.Paths(tmp_path / "home")
    config = relay_config.empty_config()
    config.update(relay_url=url, relay_key=KEY, photographer="anil")
    passwords = relay_config.set_body_count(config, 2)
    paths.make(["a", "b"])
    relay_ftp.ensure_certificate(paths, [])
    s = __import__("socket").socket()
    s.bind(("127.0.0.1", 0))
    pasv = s.getsockname()[1]
    s.close()
    config["passive_ports"] = [pasv, pasv]

    tracker = relay_ftp.UploadTracker(partial_root=paths.partial)
    shorelines_relay.configure_agent(config, paths, tracker)
    relay_agent.configure(poll_seconds=0.2)
    stop = threading.Event()
    server = relay_ftp.build_server(config, paths, tracker, host="127.0.0.1", port=0)
    port = server.socket.getsockname()[1]
    ftp_thread = threading.Thread(target=relay_ftp.serve, args=(server, stop), daemon=True)
    ftp_thread.start()
    try:
        # Body a over plain FTP, body b over FTPS: same camera file names.
        random.seed(7)  # which frame of each burst is the sharp one
        fake_camera.to_ftp(f"127.0.0.1:{port}", "cama", passwords["a"],
                           fake_camera.shots("2026-12-30T19:30:00", 2, 3, seed_base=1))
        fake_camera.to_ftp(f"127.0.0.1:{port}", "camb", passwords["b"],
                           fake_camera.shots("2026-12-30T19:31:00", 1, 3, seed_base=5),
                           tls=True, cafile=str(paths.cert))
        assert tracker.snapshot()["received"] == {"a": 8, "b": 4}  # 6+3 JPEGs, 2+1 RAW

        relay_agent.run_loop(once=True, passes=1)
        assert len(FakeRelay.ingests) == 9  # JPEGs only, RAW skipped
        assert all("photographer" not in i for i in FakeRelay.ingests)  # the key says who
        culled = [i for i in FakeRelay.ingests if i.get("culled")]
        sent = [i for i in FakeRelay.ingests if not i.get("culled")]
        assert culled and sent
        assert all("proxy_b64" not in i for i in culled)  # culled pixels stay here
        assert all(base64.b64decode(i["proxy_b64"])[:3] == b"\xff\xd8\xff" for i in sent)
        for item in FakeRelay.ingests:
            assert (paths.originals / f"{item['sha1']}.jpg").exists()
        assert not list(paths.inbox.glob("*/*.JPG"))  # moved, not copied
        assert len(list(paths.inbox.glob("*/*.NEF"))) == 3  # RAW left alone

        # A reviewer approves one: the next pass uploads exactly that original.
        approved = sent[0]["sha1"]
        FakeRelay.wanted = [{"kind": "original", "sha1": approved, "photographer": "anil"}]
        relay_agent.run_loop(once=True, passes=1)
        assert list(FakeRelay.originals) == [approved]
        assert hashlib.sha1(FakeRelay.originals[approved]).hexdigest() == approved
        assert (paths.originals / f"{approved}.jpg").exists()  # still kept here

        snap = relay_agent.stats.snapshot()
        assert snap["sent_previews"] == len(sent) and snap["sent_culled"] == len(culled)
        assert snap["originals_sent"] == 1 and snap["errors"] == 0

        text = shorelines_relay.render_status(config, paths, snap, tracker.snapshot(),
                                              500 * 1024 ** 3, time.time(), ["192.168.8.23"])
        assert "192.168.8.23" in text and "port" in text
        assert KEY not in text and "0123456789abcdef" not in text
        text.encode("ascii")  # any console can show it
    finally:
        stop.set()
        ftp_thread.join(timeout=5)
        http.shutdown()


def test_a_revoked_key_is_shown_and_nothing_is_moved(tmp_path):
    FakeRelay.ingests = []
    FakeRelay.key = "srk_" + "Z" * 20 + "_" + "e" * 64  # the relay no longer accepts ours
    http = QuickHTTPServer(("127.0.0.1", 0), FakeRelay)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    try:
        paths = relay_config.Paths(tmp_path)
        paths.make(["a"])
        config = {"relay_url": f"http://127.0.0.1:{http.server_address[1]}/relay",
                  "relay_key": KEY, "photographer": "anil"}
        shorelines_relay.configure_agent(config, paths)
        relay_agent.configure(settle_seconds=0)
        name, data = next(fake_camera.shots("2026-12-30T19:30:00", 1, 1))
        (paths.body_inbox("a") / name).write_bytes(data)
        import os
        os.utime(paths.body_inbox("a") / name, (time.time() - 120, time.time() - 120))
        relay_agent.run_loop(once=True)
        assert (paths.body_inbox("a") / name).exists()  # kept for when a new key arrives
        snap = relay_agent.stats.snapshot()
        assert snap["api_status"] == 401 and snap["errors"] >= 1
        cfg = {**relay_config.empty_config(), **config, "bodies": [{"name": "a", "user": "cama"}]}
        text = shorelines_relay.render_status(cfg, paths, snap, relay_ftp.UploadTracker().snapshot(),
                                              500 * 1024 ** 3, time.time(), [])
        assert "KEY REFUSED" in text
    finally:
        FakeRelay.key = KEY
        http.shutdown()


@pytest.fixture
def waiting(tmp_path):
    """A desktop agent with ten frames from body a waiting, and a fake relay."""
    import os

    FakeRelay.ingests, FakeRelay.originals, FakeRelay.wanted = [], {}, []
    FakeRelay.hits, FakeRelay.ingest_status, FakeRelay.key = [], 200, KEY
    http = QuickHTTPServer(("127.0.0.1", 0), FakeRelay)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    paths = relay_config.Paths(tmp_path)
    paths.make(["a"])
    shorelines_relay.configure_agent(
        {"relay_url": f"http://127.0.0.1:{http.server_address[1]}/relay",
         "relay_key": KEY, "photographer": "anil"}, paths)
    relay_agent.configure(settle_seconds=0, poll_seconds=0.05)
    old = time.time() - 120
    jpegs = [i for i in fake_camera.shots("2026-12-30T19:30:00", 1, 10) if i[0].endswith(".JPG")]
    for name, data in jpegs:
        path = paths.body_inbox("a") / name
        path.write_bytes(data)
        os.utime(path, (old, old))
    yield paths
    FakeRelay.key, FakeRelay.ingest_status = KEY, 200
    http.shutdown()


def left(paths):
    return len(list(paths.body_inbox("a").glob("*.JPG")))


def test_a_refused_key_stops_sending_and_resumes_when_accepted(waiting):
    """Not every waiting frame, every three seconds, for the rest of the day."""
    FakeRelay.key = "srk_" + "Z" * 20 + "_" + "e" * 64
    relay_agent.KEY_RETRY_SECONDS = 0.4
    stop = threading.Event()
    thread = threading.Thread(target=relay_agent.run_loop, kwargs={"stop": stop}, daemon=True)
    thread.start()
    try:
        time.sleep(1.5)
        posts = [h for h in FakeRelay.hits if h[0] == "POST"]
        assert not posts  # health refuses the key before any photo leaves
        assert 2 <= len(FakeRelay.hits) <= 7, FakeRelay.hits  # then just /health, now and then
        assert left(waiting) == 10
        FakeRelay.key = KEY  # accepted again
        deadline = time.time() + 20
        while time.time() < deadline and left(waiting):
            time.sleep(0.1)
        assert left(waiting) == 0 and len(FakeRelay.ingests) == 10
    finally:
        stop.set()
        thread.join(timeout=10)


def test_stopping_does_not_wait_for_the_whole_queue(waiting, monkeypatch):
    stop = threading.Event()
    done = []
    real = relay_agent.ingest

    def ingest(path):
        real(path)
        done.append(path)
        if len(done) == 2:
            stop.set()

    monkeypatch.setattr(relay_agent, "ingest", ingest)
    relay_agent.run_loop(stop=stop)
    assert len(done) == 2 and left(waiting) == 8


def test_with_no_connection_a_pass_gives_up_early(waiting, monkeypatch):
    """Offline at the venue: don't re-score a full card's worth every pass."""
    relay_agent.configure(api="http://127.0.0.1:9/relay")
    # The link drops after the initial identity check.
    monkeypatch.setattr(relay_agent, "health", lambda: reply(b'{"photographer":"anil"}'))
    tried = []
    real = relay_agent.ingest
    monkeypatch.setattr(relay_agent, "ingest", lambda p: (tried.append(p), real(p)))
    relay_agent.run_loop(once=True)
    assert len(tried) == relay_agent.UNREACHABLE_LIMIT < 10
    assert left(waiting) == 10  # all kept, tried again next pass


def test_another_photographers_frame_is_parked_not_retried_forever(waiting):
    FakeRelay.ingest_status = 403
    relay_agent.run_loop(once=True)
    assert left(waiting) == 0 and not FakeRelay.ingests
    assert len(list((waiting.originals / "refused").glob("*.JPG"))) == 10


def test_a_linux_relay_still_names_the_photographer(tmp_path):
    """RELAY_TOKEN carries no name, so each request must."""
    FakeRelay.ingests, FakeRelay.hits, FakeRelay.key = [], [], TOKEN
    http = QuickHTTPServer(("127.0.0.1", 0), FakeRelay)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    try:
        relay_agent.configure(root=tmp_path / "in", originals=tmp_path / "originals",
                              api=f"http://127.0.0.1:{http.server_address[1]}/relay", token=TOKEN)
        relay_agent.KEEP.mkdir()
        inbox = tmp_path / "in" / "photog1" / "in"
        inbox.mkdir(parents=True)
        name, data = next(fake_camera.shots("2026-12-30T19:30:00", 1, 1))
        (inbox / name).write_bytes(data)
        relay_agent.ingest(inbox / name)
        assert [i["photographer"] for i in FakeRelay.ingests] == ["photog1"]
    finally:
        FakeRelay.key = KEY
        http.shutdown()


def test_an_unreadable_jpeg_is_parked_not_retried_forever(tmp_path):
    paths = relay_config.Paths(tmp_path)
    paths.make(["a"])
    relay_agent.configure(root=paths.inbox, originals=paths.originals, layout="bodies",
                          photographer="anil", api="http://127.0.0.1:9/relay", key=KEY)
    bad = paths.body_inbox("a") / "DSC00001.JPG"
    bad.write_bytes(b"\xff\xd8\xff truncated")
    relay_agent.ingest(bad)
    assert not bad.exists()
    assert (paths.originals / "refused" / "DSC00001.JPG").exists()
    assert relay_agent.stats.snapshot()["refused"] == 1


def test_non_interactive_setup_takes_the_photographer_from_the_key(tmp_path, monkeypatch, capsys):
    FakeRelay.key = KEY
    http = QuickHTTPServer(("127.0.0.1", 0), FakeRelay)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    try:
        monkeypatch.setenv(shorelines_relay.KEY_ENV, KEY)
        url = f"http://127.0.0.1:{http.server_address[1]}/relay"
        home = tmp_path / "home"
        code = shorelines_relay.main(["setup", "--yes", "--data-dir", str(home),
                                      "--relay-url", url, "--bodies", "2", "--port", "28121"])
        assert code == 0
        out = capsys.readouterr().out
        config = relay_config.load(relay_config.Paths(home))
        assert config["photographer"] == "anil"  # from /health, not typed
        assert config["ftp_port"] == 28121 and len(config["bodies"]) == 2
        assert "cama" in out and "camb" in out
        assert KEY not in out
        # Shown once: a re-run of setup doesn't print them again.
        monkeypatch.delenv(shorelines_relay.KEY_ENV)
        assert shorelines_relay.main(["setup", "--yes", "--data-dir", str(home),
                                      "--reset-password", "b"]) == 0
        again = capsys.readouterr().out
        assert "(hidden: reset to see)" in again  # body a
        assert (relay_config.Paths(home).tls / "relay-cert.cer").exists()
    finally:
        http.shutdown()


def test_setup_refuses_the_shared_token(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv(shorelines_relay.KEY_ENV, TOKEN)
    code = shorelines_relay.main(["setup", "--yes", "--data-dir", str(tmp_path),
                                  "--relay-url", "https://x.test/relay", "--bodies", "1"])
    assert code == 2
    assert "isn't a relay key" in capsys.readouterr().out
    assert not (tmp_path / "config.json").exists()


@pytest.mark.skipif(__import__("os").name == "nt", reason="POSIX signals")
def test_ctrl_c_twice_still_stops_cleanly(tmp_path):
    """The packaged program gets SIGINT twice for one Ctrl-C: from the
    terminal, and again from PyInstaller's outer process. The second one must
    not break off the shutdown the first one started."""
    import os
    import pathlib
    import signal
    import subprocess
    import sys

    paths = relay_config.Paths(tmp_path)
    config = relay_config.empty_config()
    config.update(relay_url="http://127.0.0.1:9/relay", relay_key=KEY, photographer="anil")
    relay_config.set_body_count(config, 1)
    paths.make(["a"])
    relay_config.save(paths, config)
    s = __import__("socket").socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    program = pathlib.Path(shorelines_relay.__file__)
    child = subprocess.Popen(
        [sys.executable, "-u", str(program), "run", "--data-dir", str(tmp_path), "--plain",
         "--bind", "127.0.0.1", "--port", str(port)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, text=True,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
    try:
        for line in child.stdout:
            if "started for anil" in line:
                break
        time.sleep(0.5)
        for _ in range(3):
            child.send_signal(signal.SIGINT)
            time.sleep(0.02)
        out, _ = child.communicate(timeout=30)
    finally:
        child.kill()
    assert child.returncode == 0, out
    assert "Stopped." in out and "Traceback" not in out, out
    assert "relay stopped" in paths.log_file.read_text()


def queued_photo(tmp_path):
    paths = relay_config.Paths(tmp_path)
    paths.make(["a"])
    config = {"relay_url": "https://example.org/relay", "relay_key": KEY, "photographer": "anil"}
    shorelines_relay.configure_agent(config, paths)
    relay_agent.configure(settle_seconds=0)
    name, data = next(fake_camera.shots("2026-12-30T19:30:00", 1, 1))
    path = paths.body_inbox("a") / name
    path.write_bytes(data)
    return paths, config, path, data


def reply(payload):
    response = relay_agent.requests.Response()
    response.status_code = 200
    response._content = payload
    return response


def test_filename_reused_during_ingest(tmp_path, monkeypatch):
    paths, _, path, data = queued_photo(tmp_path)
    sha = hashlib.sha1(data).hexdigest()

    def resend(*args, **kwargs):
        assert kwargs["json"]["sha1"] == sha
        path.write_bytes(b"next photo")
        return reply(b'{"ok":true}')

    monkeypatch.setattr(relay_agent, "_request", resend)
    relay_agent.ingest(path)
    assert path.read_bytes() == b"next photo"
    assert (paths.originals / f"{sha}.jpg").read_bytes() == data


def test_archive_never_overwrites_an_original(tmp_path):
    paths, _, path, data = queued_photo(tmp_path)
    target = paths.originals / "existing.jpg"
    target.write_bytes(b"other photo")
    with pytest.raises(FileExistsError):
        relay_agent.archive(path, target)
    assert path.read_bytes() == data and target.read_bytes() == b"other photo"


@pytest.mark.parametrize("payload", [b"<html>login</html>", b"{", b"{}", b'{"ok":false}', b'{"ok":1}'])
def test_ingest_requires_acknowledgement(tmp_path, monkeypatch, payload):
    paths, _, path, data = queued_photo(tmp_path)
    monkeypatch.setattr(relay_agent, "_request", lambda *a, **kw: reply(payload))
    with pytest.raises(ValueError):
        relay_agent.ingest(path)
    assert path.read_bytes() == data
    assert not list(paths.originals.glob("*.jpg"))


def test_backlog_identity_and_rotation(tmp_path, monkeypatch):
    paths, config, path, data = queued_photo(tmp_path)
    for changed in ({"photographer": "ravi"}, {"relay_url": "https://other.org/relay"}):
        with pytest.raises(relay_config.ConfigError):
            shorelines_relay.configure_agent({**config, **changed}, paths)
    rotated = {**config, "relay_key": KEY[:-1] + "0"}
    shorelines_relay.configure_agent(rotated, paths)
    calls = []
    responses = iter([b'{"photographer":"ravi"}', b'{"photographer":"anil"}',
                      b'{"ok":true}', b'{"wanted":[]}'])

    def request(method, url, **kwargs):
        calls.append(url.split("/")[-1])
        return reply(next(responses))

    monkeypatch.setattr(relay_agent, "_request", request)
    assert relay_agent.run_loop(once=True) == 1
    assert calls == ["health"] and path.read_bytes() == data
    assert relay_agent.run_loop(once=True) == 0
    assert calls == ["health", "health", "ingest", "wanted"]
    assert not path.exists()
    assert relay_agent.find_original(hashlib.sha1(data).hexdigest()).read_bytes() == data


def test_wanted_advances_past_missing_originals_then_wraps(monkeypatch):
    pages = iter([b'{"wanted":[{"sha1":"missing"}],"next":"cursor"}',
                  b'{"wanted":[{"sha1":"later"}]}', b'{"wanted":[]}'])
    params, sent = [], []

    def request(*args, **kwargs):
        params.append(kwargs["params"])
        return reply(next(pages))

    def send(item):
        if item["sha1"] == "missing":
            raise FileNotFoundError()
        sent.append(item["sha1"])

    monkeypatch.setattr(relay_agent, "_request", request)
    monkeypatch.setattr(relay_agent, "send_original", send)
    for _ in range(3):
        relay_agent.send_wanted()
    assert params == [{}, {"after": "cursor"}, {}]
    assert sent == ["later"]


def test_open_writer_cannot_archive_changed_bytes_under_old_hash(tmp_path, monkeypatch, caplog):
    paths, _, path, data = queued_photo(tmp_path)
    if os.name == "nt":
        check_busy_writer(paths, path, data, monkeypatch, caplog)
        return

    with path.open("ab") as writer:
        def finish(*args, **kwargs):
            writer.write(b"more bytes")
            writer.flush()
            return reply(b'{"ok":true}')

        monkeypatch.setattr(relay_agent, "_request", finish)
        with pytest.raises(ValueError, match="changed during ingest"):
            relay_agent.ingest(path)
    assert path.read_bytes() == data + b"more bytes"
    assert not list(paths.originals.glob("*.jpg"))


def check_busy_writer(paths, path, data, monkeypatch, caplog, *, simulate=False):
    sent = []

    def accept(*args, **kwargs):
        sent.append(kwargs["json"]["sha1"])
        return reply(b'{"ok":true}')

    monkeypatch.setattr(relay_agent, "_request", accept)
    with ThreadPoolExecutor(max_workers=1) as pool:
        with path.open("ab") as writer, monkeypatch.context() as busy:
            if simulate:
                def sharing_violation(src, dest):
                    exc = PermissionError("file in use")
                    exc.winerror = 32
                    raise exc

                busy.setattr(type(path), "replace", sharing_violation)

            for _ in range(3):  # initial size check, then two busy scans
                relay_agent.scan_inbox(pool)
            assert list(path.parent.iterdir()) == [path]
            assert path.read_bytes() == data
            assert not sent and not list(paths.originals.glob("*.jpg"))
            assert relay_agent.stats.snapshot()["errors"] == 0
            assert "ingest retry later" not in caplog.text
            writer.write(b"more bytes")

        relay_agent.scan_inbox(pool)  # changed size
        relay_agent.scan_inbox(pool)  # stable again
    final = data + b"more bytes"
    sha = hashlib.sha1(final).hexdigest()
    assert sent == [sha]
    assert (paths.originals / f"{sha}.jpg").read_bytes() == final
    assert not list(path.parent.iterdir())


def test_simulated_windows_sharing_violation(tmp_path, monkeypatch, caplog):
    paths, _, path, data = queued_photo(tmp_path)
    check_busy_writer(paths, path, data, monkeypatch, caplog, simulate=True)
