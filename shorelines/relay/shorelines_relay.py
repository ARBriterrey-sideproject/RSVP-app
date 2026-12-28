#!/usr/bin/env python3
"""
Shorelines camera relay -- one program on each photographer's own Mac or
Windows laptop.

Their camera bodies send JPEGs to this laptop over FTP (a server built into
this program: nothing to install or configure on the OS). Each frame is
scored here; a small preview goes to the app for review, likely rejects stay
here as numbers only, and the full original is uploaded only once a reviewer
approves it. Every original stays on this laptop. Nothing is ever deleted.

  shorelines-relay            first run: setup; then a menu to start
  shorelines-relay run        start straight away
  shorelines-relay setup      camera settings, reset a password, change things
  shorelines-relay --check    test the relay URL and key, then exit
  shorelines-relay --once     one pass over what's already here, then exit

The only credential on this laptop is this photographer's relay key, made by
the admin on the dashboard (Relay keys) and revocable there. The organisers'
shared RELAY_TOKEN is never installed on a photographer's laptop.
"""

import multiprocessing

if __name__ == "__main__":
    # First, before anything imports pyftpdlib: its servers module creates a
    # multiprocessing.Lock() at import, which starts a resource tracker by
    # re-running this executable. In a PyInstaller build, freeze_support()
    # is what turns that re-run into the tracker instead of a second relay.
    multiprocessing.freeze_support()

import argparse  # noqa: E402
import datetime as dt  # noqa: E402
import getpass  # noqa: E402
import json  # noqa: E402
import logging  # noqa: E402
import logging.handlers  # noqa: E402
import os  # noqa: E402
import pathlib  # noqa: E402
import shutil  # noqa: E402
import signal  # noqa: E402
import sys  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402

import requests  # noqa: E402

import relay_agent  # noqa: E402
import relay_config  # noqa: E402
import relay_ftp  # noqa: E402
from relay_config import ConfigError  # noqa: E402

__version__ = "1.0.0"

log = logging.getLogger("relay")

KEY_ENV = "SHORELINES_RELAY_KEY"
GB = 1024 ** 3


# ----------------------------------------------------------------- console --


def enable_ansi() -> bool:
    """Whether the one-screen status can redraw in place."""
    if not sys.stdout.isatty():
        return False
    if os.name != "nt":
        return True
    try:  # Windows 10+: turn on VT processing for this console
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetStdHandle(-11)
        mode = ctypes.c_uint32()
        if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return False
        return bool(kernel32.SetConsoleMode(handle, mode.value | 0x0004))
    except Exception:
        return False


def owns_console() -> bool:
    """Windows: started by a double-click, so the window closes on exit."""
    if os.name != "nt":
        return False
    try:
        import ctypes

        return ctypes.windll.kernel32.GetConsoleProcessList((ctypes.c_uint32 * 2)(), 2) <= 1
    except Exception:
        return False


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    try:
        value = input(f"{prompt}{suffix}: ").strip()
    except EOFError:
        value = ""
    return value or default


def ask_secret(prompt: str) -> str:
    try:
        return getpass.getpass(f"{prompt}: ").strip()
    except EOFError:
        return ""


def setup_logging(paths: relay_config.Paths, console: bool) -> None:
    paths.logs.mkdir(parents=True, exist_ok=True)
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    for handler in list(root.handlers):
        root.removeHandler(handler)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    file_handler = logging.handlers.RotatingFileHandler(
        paths.log_file, maxBytes=5 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    file_handler.setFormatter(fmt)
    root.addHandler(file_handler)
    if console:
        stream = logging.StreamHandler(sys.stdout)
        stream.setFormatter(fmt)
        root.addHandler(stream)
    # pyftpdlib logs every command; keep that in the file, at INFO.
    logging.getLogger("pyftpdlib").setLevel(logging.INFO)


# ------------------------------------------------------------------- setup --


def check_key(url: str, key: str):
    """(status, photographer) from the relay's /health. status 0 = unreachable."""
    try:
        r = requests.get(f"{url}/health", headers={"Authorization": f"Bearer {key}"}, timeout=15)
    except requests.RequestException:
        return 0, None
    photographer = None
    if r.ok:
        try:
            photographer = r.json().get("photographer")
        except ValueError:
            pass
    return r.status_code, photographer


def camera_card(config: dict, paths: relay_config.Paths, passwords: dict) -> str:
    """What to type into each camera. Passwords appear only when just set."""
    addresses = relay_config.lan_addresses()
    primary = addresses[0] if addresses else "(not connected to a network)"
    others = ", ".join(addresses[1:])
    lines = [
        "",
        "=" * 70,
        f" Camera settings -- {config['photographer']}'s camera bodies",
        "=" * 70,
        f" Server (this laptop) : {primary}" + (f"    (also: {others})" if others else ""),
        f" Port                 : {config['ftp_port']}",
        " Protocol             : FTP, or FTPS (\"FTP over TLS\", explicit)",
        " Passive mode         : ON",
        " Destination folder   : /   (or leave it blank)",
        "",
        f" {'Body':<5} {'User':<7} {'Password':<20} Folder on this laptop",
    ]
    for body in config["bodies"]:
        if body["name"] in passwords:
            shown = passwords[body["name"]]
        else:
            shown = "(hidden: reset to see)"
        lines.append(
            f" {body['name']:<5} {body['user']:<7} {shown:<20} {paths.body_inbox(body['name'])}"
        )
    lines += [""]
    if passwords:
        lines.append(" Write the new password(s) down now: they are not shown again.")
    lines += [
        " On every camera: JPEG only, auto-send ON, \"delete after upload\" OFF.",
        " The camera's card is your backup: nothing here ever deletes from it.",
        f" FTPS certificate (for a camera that asks for a root certificate):",
        f"   {paths.cert_der}",
        " If your computer asks whether to allow incoming connections, choose",
        " Allow (Windows: tick Private networks).",
        "=" * 70,
        "",
    ]
    return "\n".join(lines)


def choose_key(config: dict, args) -> None:
    """Asks for (or reads) the relay URL and key, and learns the photographer
    from the key. Raises ConfigError when it can't."""
    interactive = not args.yes
    url = args.relay_url or (config.get("relay_url") if not interactive else None)
    while True:
        if interactive and not args.relay_url:
            url = ask("Relay URL (from the admin)", config.get("relay_url", ""))
        try:
            url = relay_config.check_relay_url(url)
            break
        except ConfigError as e:
            if not interactive or args.relay_url:
                raise
            print(f"  {e}")

    if config.get("relay_url") and url != config["relay_url"]:
        raise ConfigError("This data folder belongs to another relay URL. Use a new --data-dir.")
    env_key = os.environ.get(KEY_ENV, "").strip()
    while True:
        if env_key:
            key = env_key
        elif interactive:
            have = config.get("relay_key", "")
            prompt = "Relay key (paste it; it won't be shown)"
            if have:
                prompt += f" -- Enter keeps {relay_config.masked_key(have)}"
            key = ask_secret(prompt) or have
        else:
            key = config.get("relay_key", "")
        try:
            key = relay_config.check_relay_key(key)
        except ConfigError as e:
            if not interactive or env_key:
                raise
            print(f"  {e}")
            continue
        status, photographer = check_key(url, key)
        if status == 200 and photographer:
            print(f"  Key accepted: this laptop sends as \"{photographer}\".")
            break
        if status in (401, 403):
            msg = "The relay refused this key: it was revoked, or mistyped."
            if not interactive or env_key:
                raise ConfigError(msg)
            print(f"  {msg} Ask the admin for a new one.")
            continue
        # Offline, or a relay that doesn't name the photographer.
        print("  Couldn't confirm the key with the relay"
              + (" (no connection)." if status == 0 else f" (HTTP {status})."))
        photographer = args.photographer or config.get("photographer", "")
        if interactive:
            photographer = ask("Photographer name, exactly as on the key (a-z, 0-9, -)", photographer)
        photographer = relay_config.check_photographer(photographer)
        print("  Photos will queue until the relay confirms this camera name.")
        break
    if config.get("photographer") and photographer != config["photographer"]:
        raise ConfigError("Different camera name. Keep the old key or use a new --data-dir.")
    config["relay_url"] = url
    config["relay_key"] = key
    config["photographer"] = relay_config.check_photographer(photographer)


def choose_bodies(config: dict, args) -> dict:
    if args.bodies is not None:
        count = args.bodies
    elif args.yes:
        count = len(config.get("bodies", [])) or 1
    else:
        current = str(len(config.get("bodies", [])) or 2)
        while True:
            try:
                count = int(ask(f"How many camera bodies (1-{relay_config.MAX_BODIES})", current))
                break
            except ValueError:
                print("  A number, please.")
    return relay_config.set_body_count(config, count)


def choose_port(config: dict, args) -> None:
    if args.port is not None:
        port = args.port
    elif args.yes:
        return
    else:
        try:
            port = int(ask("FTP port", str(config.get("ftp_port", relay_config.DEFAULT_FTP_PORT))))
        except ValueError:
            print("  Keeping the current port.")
            return
    if not 1024 <= port <= 65535:
        raise ConfigError("Pick a port from 1024 to 65535 (no admin rights needed)")
    config["ftp_port"] = port


def pin_identity(config, paths):
    """Bind the data folder to a project and camera, never to a rotating key."""
    marker = paths.home / ".relay-identity"
    identity = [config["relay_url"].rstrip("/"), config["photographer"]]
    paths.home.mkdir(parents=True, exist_ok=True)
    if not marker.exists():
        previous = relay_config.load(paths) or {}
        if previous.get("relay_url") and previous.get("photographer"):
            bound = [previous["relay_url"].rstrip("/"), previous["photographer"]]
        elif any(f.is_file() for folder in (paths.inbox, paths.originals)
                 for f in folder.rglob("*")):
            raise ConfigError("Unidentified backlog. Restore its config.json or use a new --data-dir.")
        else:
            bound = identity
        with marker.open("x", encoding="utf-8") as f:
            json.dump(bound, f)
    if marker.read_text(encoding="utf-8") != json.dumps(identity):
        raise ConfigError("Different relay URL or camera name. Use a new --data-dir.")


def finish_setup(config, paths, passwords) -> None:
    pin_identity(config, paths)
    paths.make(b["name"] for b in config["bodies"])
    relay_config.save(paths, config)
    if relay_ftp.ensure_certificate(paths, relay_config.lan_addresses()):
        log.info("made the FTPS certificate %s", paths.cert)
    print(camera_card(config, paths, passwords))


def setup(paths: relay_config.Paths, config: dict, args) -> dict:
    """First run, or `setup`: asks what's missing, then shows camera settings.
    On a later run, shows them again and offers resets."""
    config = config or relay_config.empty_config()
    fresh = not relay_config.is_complete(config)
    passwords = {}

    if args.reset_password:
        if fresh:
            raise ConfigError("Run setup first.")
        passwords[args.reset_password] = relay_config.reset_password(config, args.reset_password)
        finish_setup(config, paths, passwords)
        return config

    if fresh or args.relay_url or args.bodies is not None or args.port is not None or os.environ.get(KEY_ENV):
        if fresh and not args.yes:
            print("\nShorelines camera relay -- setup\n")
        if fresh or args.relay_url or os.environ.get(KEY_ENV):
            choose_key(config, args)
        passwords.update(choose_bodies(config, args))
        choose_port(config, args)
        finish_setup(config, paths, passwords)
        if args.yes or fresh:
            return config
    else:
        print(camera_card(config, paths, {}))

    while not args.yes:
        print("  [Enter] done   r: reset a body's password   b: number of bodies")
        print("  k: relay URL or key   p: FTP port")
        choice = ask("Choice").lower()
        if not choice:
            return config
        try:
            if choice == "r":
                names = ", ".join(b["name"] for b in config["bodies"])
                body = ask(f"Which body ({names})").lower()
                fresh_pw = {body: relay_config.reset_password(config, body)}
                finish_setup(config, paths, fresh_pw)
                print("  Type the new password into that camera now.")
            elif choice == "b":
                finish_setup(config, paths, choose_bodies(config, args))
            elif choice == "k":
                saved_url = args.relay_url
                args.relay_url = None
                choose_key(config, args)
                args.relay_url = saved_url
                finish_setup(config, paths, {})
            elif choice == "p":
                choose_port(config, args)
                finish_setup(config, paths, {})
            else:
                print("  ?")
        except ConfigError as e:
            print(f"  {e}")
    return config


# ------------------------------------------------------------------ status --


def _ago(ts: float, now: float) -> str:
    if not ts:
        return "never"
    s = int(now - ts)
    if s < 60:
        return f"{s}s ago"
    if s < 3600:
        return f"{s // 60}m ago"
    return f"{s // 3600}h{(s % 3600) // 60:02d}m ago"


def render_status(config: dict, paths: relay_config.Paths, agent: dict, ftp: dict,
                  free_bytes: int, now: float, addresses=None) -> str:
    """The one-screen status. Plain ASCII, so any console can show it."""
    addresses = addresses if addresses is not None else relay_config.lan_addresses()
    clock = dt.datetime.fromtimestamp(now).strftime("%H:%M:%S")
    lines = [f"Shorelines camera relay -- {config['photographer']}".ljust(60) + clock, ""]

    status = agent.get("api_status", 0)
    if status in (401, 403):
        relay = f"KEY REFUSED (HTTP {status}): revoked or wrong. Run setup with a new key."
    elif agent.get("api_ok_at", 0) >= agent.get("api_fail_at", 0) and agent.get("api_ok_at"):
        relay = f"connected (last reply {_ago(agent['api_ok_at'], now)})"
    elif agent.get("api_fail_at"):
        relay = f"OFFLINE since {_ago(agent['api_fail_at'], now)} -- retrying; photos keep arriving"
    else:
        relay = "connecting..."
    lines.append(f"Relay     {relay}")
    where = addresses[0] if addresses else "no network"
    lines.append(f"Cameras   send to {where}  port {config['ftp_port']}  (FTP or FTPS, passive)")
    warn = float(config.get("disk_warn_gb", 20)) * GB
    stop = float(config.get("disk_stop_gb", 2)) * GB
    disk = f"{free_bytes / GB:,.1f} GB free"
    if free_bytes < stop:
        disk += "  ** FULL: cameras are being refused -- free space now **"
    elif free_bytes < warn:
        disk += f"  ** LOW: under {config.get('disk_warn_gb', 20)} GB -- free space soon **"
    lines.append(f"Disk      {disk}")
    lines.append("")

    lines.append(f"{'Body':<6}{'User':<7}{'Connected':<11}{'Received':>9}   Last file")
    received_total = 0
    for body in config["bodies"]:
        name = body["name"]
        count = ftp["received"].get(name, 0)
        received_total += count
        last = ftp["last_file"].get(name)
        last_text = f"{last[0]}  {_ago(last[1], now)}" if last else "-"
        on = "yes" if ftp["connected"].get(name) else "no"
        lines.append(f"{name:<6}{body['user']:<7}{on:<11}{count:>9,}   {last_text}")
    lines.append("")

    sent = agent.get("sent_previews", 0) + agent.get("sent_culled", 0)
    lines.append(
        f"Sent      {sent:,} frames ({agent.get('sent_previews', 0):,} previews, "
        f"{agent.get('sent_culled', 0):,} culled - numbers only)   "
        f"{agent.get('originals_sent', 0):,} approved originals"
    )
    lines.append(
        f"Waiting   {agent.get('waiting_files', 0):,} to score and send   "
        f"{agent.get('wanted', 0):,} asked for by the review   "
        f"{ftp.get('uploading', 0):,} arriving now"
    )
    err = f"Errors    {agent.get('errors', 0):,}"
    if agent.get("last_error"):
        err += f"   last {_ago(agent['last_error_at'], now)}: {agent['last_error'][:70]}"
    if ftp.get("incomplete"):
        err += f"   ({ftp['incomplete']} camera upload(s) broke off; the camera resends)"
    lines.append(err)
    lines.append("")
    lines.append(f"Photos    {paths.originals}")
    lines.append(f"Log       {paths.log_file}")
    lines.append("Ctrl-C to stop.  Settings or a lost password: shorelines-relay setup")
    return "\n".join(lines)


# --------------------------------------------------------------------- run --


def configure_agent(config: dict, paths: relay_config.Paths, tracker=None) -> None:
    pin_identity(config, paths)
    relay_agent.configure(
        root=paths.inbox,
        originals=paths.originals,
        api=config["relay_url"],
        key=config["relay_key"],
        token="",  # never the shared RELAY_TOKEN on a photographer's laptop
        layout="bodies",
        photographer=config["photographer"],
        uploads=tracker,
    )


def run(config: dict, paths: relay_config.Paths, args) -> int:
    if args.port:
        config = {**config, "ftp_port": args.port}  # this run only, not saved
    paths.make(b["name"] for b in config["bodies"])
    addresses = relay_config.lan_addresses()
    relay_ftp.ensure_certificate(paths, addresses)
    tracker = relay_ftp.UploadTracker(partial_root=paths.partial)
    configure_agent(config, paths, tracker)
    stop = threading.Event()

    free = shutil.disk_usage(paths.home).free
    if free < float(config.get("disk_warn_gb", 20)) * GB:
        log.warning("only %.1f GB free on this disk", free / GB)
        print(f"WARNING: only {free / GB:.1f} GB free on this disk.")

    try:
        server = relay_ftp.build_server(config, paths, tracker, host=args.bind, port=args.port)
    except OSError as e:
        print(f"Can't open FTP port {args.port or config['ftp_port']}: {e}")
        print("Is the relay already running in another window? Or pick another port in setup.")
        return 1

    ftp_thread = threading.Thread(target=relay_ftp.serve, args=(server, stop), name="ftp", daemon=True)
    agent_thread = threading.Thread(target=relay_agent.run_loop, kwargs={"stop": stop},
                                    name="agent", daemon=True)
    # Ctrl-C (and a plain kill) set a flag rather than raise. The packaged
    # program is two processes, and one Ctrl-C reaches this one twice: from
    # the terminal and again from PyInstaller's outer process. A second
    # KeyboardInterrupt would break off the shutdown the first one started.
    asked_to_stop = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: asked_to_stop.set())
    if os.name != "nt":
        signal.signal(signal.SIGTERM, lambda *_: asked_to_stop.set())
    ftp_thread.start()
    agent_thread.start()
    log.info("relay %s started for %s: FTP on %s:%s, data in %s", __version__,
             config["photographer"], args.bind, args.port or config["ftp_port"], paths.home)

    ansi = not args.plain and enable_ansi()
    last_line = 0.0
    refresh_at = time.monotonic() + 30
    try:
        while not asked_to_stop.is_set():
            now = time.time()
            if ansi:
                if time.monotonic() >= refresh_at:
                    addresses = relay_config.lan_addresses()
                    refresh_at = time.monotonic() + 30
                text = render_status(config, paths, relay_agent.stats.snapshot(),
                                     tracker.snapshot(), shutil.disk_usage(paths.home).free,
                                     now, addresses)
                sys.stdout.write("\x1b[H" + text.replace("\n", "\x1b[K\n") + "\x1b[K\x1b[J")
                sys.stdout.flush()
            elif now - last_line >= 30:
                a, f = relay_agent.stats.snapshot(), tracker.snapshot()
                log.info("status: received %s, sent %s (+%s culled), originals %s, waiting %s, errors %s",
                         sum(f["received"].values()), a["sent_previews"], a["sent_culled"],
                         a["originals_sent"], a["waiting_files"], a["errors"])
                last_line = now
            if not ftp_thread.is_alive():
                log.error("the FTP server stopped unexpectedly")
                break
            asked_to_stop.wait(1)
    finally:
        print("\nStopping...")
        stop.set()
        ftp_thread.join(timeout=5)
        agent_thread.join(timeout=20)
        log.info("relay stopped")
        print(f"Stopped. Every photo is kept in {paths.home}")
    if agent_thread.is_alive():
        # One upload on a slow connection can outlast the wait above, and
        # Python would sit here until it ends. Safe to drop: a frame moves out
        # of the inbox only once the relay has it, and is resent otherwise.
        logging.shutdown()
        os._exit(0)
    return 0


# --------------------------------------------------------------- self-test --


def self_test() -> int:
    """For a fresh build: proves the bundled pieces work on this machine --
    scoring a JPEG (numpy, Pillow, imagehash/scipy), the certificate
    (cryptography) and an FTPS upload into a body's folder (pyftpdlib,
    pyOpenSSL). Touches nothing outside a temporary folder; no network."""
    import ftplib
    import io
    import ssl
    import tempfile

    from PIL import Image, ImageDraw

    with tempfile.TemporaryDirectory() as tmp:
        paths = relay_config.Paths(tmp)
        config = relay_config.empty_config()
        config["photographer"] = "selftest"
        passwords = relay_config.set_body_count(config, 1)
        paths.make(["a"])
        relay_ftp.ensure_certificate(paths, [])

        img = Image.new("RGB", (600, 400), (120, 140, 160))
        ImageDraw.Draw(img).rectangle([100, 100, 300, 250], fill=(240, 200, 40))
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=90)
        jpeg = buf.getvalue()
        sample = pathlib.Path(tmp) / "sample.jpg"
        sample.write_bytes(jpeg)
        scores, _ = relay_agent.analyse(sample)
        assert len(scores["phash"]) == 16, scores
        print(f"score   ok  sharpness={scores['sharpness']:.0f} phash={scores['phash']}")

        tracker = relay_ftp.UploadTracker(partial_root=paths.partial)
        server = relay_ftp.build_server(config, paths, tracker, host="127.0.0.1", port=0)
        stop = threading.Event()
        thread = threading.Thread(target=relay_ftp.serve, args=(server, stop), daemon=True)
        thread.start()
        try:
            context = ssl.create_default_context(cafile=str(paths.cert))
            context.check_hostname = False
            ftp = ftplib.FTP_TLS(context=context)
            ftp.connect("127.0.0.1", server.socket.getsockname()[1], timeout=15)
            ftp.login("cama", passwords["a"])
            ftp.prot_p()
            ftp.storbinary("STOR DSC00001.JPG", io.BytesIO(jpeg))
            ftp.quit()
        finally:
            stop.set()
            thread.join(timeout=5)
        landed = paths.body_inbox("a") / "DSC00001.JPG"
        assert landed.read_bytes() == jpeg, "upload didn't land"
        print("ftps    ok  upload landed in body a's folder")
    print(f"self-test OK ({__version__}, Python {sys.version.split()[0]})")
    return 0


# -------------------------------------------------------------------- main --


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="shorelines-relay",
        description="Shorelines camera relay: cameras -> this laptop -> review -> gallery.",
    )
    p.add_argument("command", nargs="?", choices=["run", "setup"], help="run (start now) or setup")
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    p.add_argument("--data-dir", help="keep everything here instead of the per-user app folder")
    p.add_argument("--check", action="store_true", help="test the relay URL and key, then exit")
    p.add_argument("--once", action="store_true", help="one pass over what's already here, then exit")
    p.add_argument("--passes", type=int, default=0, help="with --once: this many passes")
    p.add_argument("--plain", action="store_true", help="log lines instead of the status screen")
    p.add_argument("--bind", default="0.0.0.0", help="address the FTP server listens on (default all)")
    p.add_argument("--port", type=int, help="FTP port (setup: save it; run: this time only)")
    # Non-interactive setup (the key comes from $SHORELINES_RELAY_KEY, never argv).
    p.add_argument("--yes", action="store_true", help="setup: don't ask, use the flags given")
    p.add_argument("--relay-url", help="setup: the relay URL")
    p.add_argument("--bodies", type=int, help="setup: how many camera bodies")
    p.add_argument("--photographer", help="setup, offline only: the name on the key")
    p.add_argument("--reset-password", metavar="BODY", help="setup: reset one body's password")
    p.add_argument("--self-test", action="store_true", help=argparse.SUPPRESS)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        sys.stdout.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass
    if args.self_test:
        return self_test()
    paths = relay_config.Paths(args.data_dir or relay_config.default_home())
    setup_logging(paths, console=args.plain or args.once)
    try:
        config = relay_config.load(paths)
        interactive = sys.stdin.isatty() and not args.yes

        if args.command == "setup" or not relay_config.is_complete(config):
            if not interactive and not args.yes:
                print("Not set up yet. Run: shorelines-relay setup")
                return 2
            config = setup(paths, config, args)
            if args.command == "setup":
                return 0

        if args.check:
            configure_agent(config, paths)
            r = relay_agent.health()
            print(r.status_code, r.text)
            return 0 if r.ok else 1
        if args.once:
            configure_agent(config, paths)
            return relay_agent.run_loop(once=True, passes=args.passes)

        if interactive and args.command != "run":
            print(f"\nShorelines camera relay -- {config['photographer']} -- {paths.home}")
            choice = ask("[Enter] start   s: camera settings / reset a password   q: quit").lower()
            if choice == "q":
                return 0
            if choice == "s":
                config = setup(paths, config, args)
        print("\x1b[2J" if not args.plain and enable_ansi() else "", end="")
        return run(config, paths, args)
    except ConfigError as e:
        print(f"Setup problem: {e}")
        return 2
    except KeyboardInterrupt:  # at a prompt; running, Ctrl-C is run()'s to handle
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        print()
        return 130


if __name__ == "__main__":
    code = main()
    if owns_console():
        input("Press Enter to close this window.")
    sys.exit(code)
