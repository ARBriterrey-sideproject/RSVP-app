"""The desktop relay's settings and FTP logins (relay_config.py)."""

import json
import os
import stat

import pytest

import relay_config
from relay_config import ConfigError

GOOD_KEY = "srk_" + "A1b2C3d4E5f6G7h8I9j0" + "_" + "0123456789abcdef" * 4


def test_passwords_are_typeable_on_a_camera():
    for _ in range(200):
        pw = relay_config.new_password()
        assert len(pw) == relay_config.PASSWORD_LENGTH
        assert set(pw) <= set(relay_config.PASSWORD_ALPHABET)
        # nothing that reads alike on a camera screen
        assert not set(pw) & set("0o1li")
    assert len({relay_config.new_password() for _ in range(200)}) == 200


def test_password_hash_round_trip():
    stored = relay_config.hash_password("k7mnp2qrs8tx", iterations=1000)
    assert stored.startswith("pbkdf2_sha256$1000$")
    assert "k7mnp2qrs8tx" not in stored
    assert relay_config.verify_password("k7mnp2qrs8tx", stored)
    assert not relay_config.verify_password("k7mnp2qrs8ty", stored)
    assert not relay_config.verify_password("", stored)
    # salted: the same password never hashes the same twice
    assert relay_config.hash_password("x", iterations=1000) != relay_config.hash_password("x", iterations=1000)


@pytest.mark.parametrize("stored", ["", "plain", "md5$1$a$b", "pbkdf2_sha256$x$y$z", "pbkdf2_sha256$1$$"])
def test_a_malformed_hash_never_verifies(stored):
    assert not relay_config.verify_password("anything", stored)


def test_one_login_and_folder_per_body():
    config = relay_config.empty_config()
    added = relay_config.set_body_count(config, 2)
    assert sorted(added) == ["a", "b"]
    assert [(b["name"], b["user"]) for b in config["bodies"]] == [("a", "cama"), ("b", "camb")]
    for body in config["bodies"]:
        assert relay_config.verify_password(added[body["name"]], body["password_hash"])
        assert "password" not in body  # only the hash is kept
    # Each body's password is its own.
    assert added["a"] != added["b"]
    assert not relay_config.verify_password(added["a"], config["bodies"][1]["password_hash"])


def test_adding_a_body_keeps_the_others_passwords():
    config = relay_config.empty_config()
    first = relay_config.set_body_count(config, 2)
    hashes = {b["name"]: b["password_hash"] for b in config["bodies"]}
    added = relay_config.set_body_count(config, 3)
    assert list(added) == ["c"]
    assert {b["name"]: b["password_hash"] for b in config["bodies"][:2]} == hashes
    assert relay_config.verify_password(first["a"], config["bodies"][0]["password_hash"])
    # Fewer bodies drops logins from the end; the folder isn't touched here.
    assert relay_config.set_body_count(config, 1) == {}
    assert [b["name"] for b in config["bodies"]] == ["a"]


@pytest.mark.parametrize("count", [0, -1, relay_config.MAX_BODIES + 1])
def test_body_count_is_bounded(count):
    with pytest.raises(ConfigError):
        relay_config.set_body_count(relay_config.empty_config(), count)


def test_reset_password_replaces_only_that_body():
    config = relay_config.empty_config()
    old = relay_config.set_body_count(config, 2)
    b_hash = config["bodies"][1]["password_hash"]
    new = relay_config.reset_password(config, "a")
    assert new != old["a"]
    assert relay_config.verify_password(new, config["bodies"][0]["password_hash"])
    assert not relay_config.verify_password(old["a"], config["bodies"][0]["password_hash"])
    assert config["bodies"][1]["password_hash"] == b_hash
    with pytest.raises(ConfigError):
        relay_config.reset_password(config, "z")


def test_body_of_user():
    config = relay_config.empty_config()
    relay_config.set_body_count(config, 2)
    assert relay_config.body_of_user(config, "camb") == "b"
    assert relay_config.body_of_user(config, "nobody") is None


def test_relay_url_must_be_https_except_a_local_emulator():
    assert relay_config.check_relay_url("https://asia-south1-x.cloudfunctions.net/relay/") == \
        "https://asia-south1-x.cloudfunctions.net/relay"
    assert relay_config.check_relay_url("http://127.0.0.1:5053/demo-shorelines/asia-south1/relay")
    for bad in ["", "http://example.com/relay", "ftp://x", "https://", "http://127.0.0.1.evil.com/x"]:
        with pytest.raises(ConfigError):
            relay_config.check_relay_url(bad)


def test_only_a_relay_key_is_accepted_never_the_shared_token():
    assert relay_config.check_relay_key(f"  {GOOD_KEY}\n") == GOOD_KEY
    for bad in [
        "",
        "0123456789abcdef" * 3,  # what a RELAY_TOKEN looks like
        GOOD_KEY.upper(),
        GOOD_KEY[:-1],
        GOOD_KEY + "0",
        "Bearer " + GOOD_KEY,
    ]:
        with pytest.raises(ConfigError):
            relay_config.check_relay_key(bad)


def test_photographer_names():
    assert relay_config.check_photographer(" Anil-2 ") == "anil-2"
    for bad in ["", "anil kumar", "a" * 33, "anil_k", "anil/../x"]:
        with pytest.raises(ConfigError):
            relay_config.check_photographer(bad)


def test_save_and_load(tmp_path):
    paths = relay_config.Paths(tmp_path / "home")
    config = relay_config.empty_config()
    config.update(relay_url="https://example.test/relay", relay_key=GOOD_KEY, photographer="anil")
    passwords = relay_config.set_body_count(config, 2)
    relay_config.save(paths, config)
    assert relay_config.load(paths) == config
    assert relay_config.is_complete(relay_config.load(paths))
    text = paths.config.read_text()
    for pw in passwords.values():
        assert pw not in text  # passwords are never written down
    if os.name != "nt":
        assert stat.S_IMODE(paths.config.stat().st_mode) == 0o600  # it holds the relay key
    assert not list(paths.home.glob("*.tmp"))


def test_load_fills_in_new_defaults(tmp_path):
    paths = relay_config.Paths(tmp_path)
    paths.config.write_text(json.dumps({"relay_url": "https://x/relay"}))
    config = relay_config.load(paths)
    assert config["ftp_port"] == relay_config.DEFAULT_FTP_PORT
    assert config["bodies"] == []
    assert not relay_config.is_complete(config)
    assert relay_config.load(relay_config.Paths(tmp_path / "none")) is None


def test_home_folder_can_be_moved(tmp_path, monkeypatch):
    monkeypatch.setenv("SHORELINES_RELAY_HOME", str(tmp_path / "elsewhere"))
    assert relay_config.default_home() == tmp_path / "elsewhere"
    monkeypatch.delenv("SHORELINES_RELAY_HOME")
    home = relay_config.default_home()
    assert home.name == relay_config.APP_NAME
    assert "srv" not in home.parts


def test_paths_make_one_inbox_per_body(tmp_path):
    paths = relay_config.Paths(tmp_path)
    paths.make(["a", "b"])
    for folder in ("inbox/a", "inbox/b", "originals", "partial", "tls", "logs"):
        assert (tmp_path / folder).is_dir()


def test_masked_key_never_shows_the_secret():
    masked = relay_config.masked_key(GOOD_KEY)
    assert masked.startswith("srk_A1b2")
    assert "0123456789abcdef" not in masked


def test_slow_lookup_does_not_block_or_lose_secondary_addresses(monkeypatch):
    import threading
    import time

    monkeypatch.setattr(relay_config, "_host_addresses", relay_config._HostAddresses())
    release = threading.Event()
    calls = []

    def resolve(host):
        calls.append(host)
        release.wait(3)
        return host, [], ["192.0.2.42", "127.0.0.1", "192.0.2.42"]

    monkeypatch.setattr(relay_config.socket, "gethostbyname_ex", resolve)
    try:
        start = time.monotonic()
        for _ in range(3):
            relay_config.lan_addresses()
        assert time.monotonic() - start < 1
        assert len(calls) == 1
    finally:
        release.set()
    deadline = time.monotonic() + 1
    while "192.0.2.42" not in (addresses := relay_config.lan_addresses()):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert addresses.count("192.0.2.42") == 1
    assert "127.0.0.1" not in addresses
