# -*- mode: python ; coding: utf-8 -*-
#
# PyInstaller build of the desktop relay: one console executable per
# platform, `shorelines-relay` (macOS) or `shorelines-relay.exe` (Windows).
#
#   pip install -r requirements-dev.txt
#   pyinstaller --noconfirm --clean shorelines-relay.spec
#   dist/shorelines-relay --self-test
#
# It builds for the architecture of the Python running it (arm64 or x86_64
# on macOS, x64 on Windows); .github/workflows/relay-desktop.yml runs it once
# per target. Unsigned: see README.md for Gatekeeper and SmartScreen.

import os

from PyInstaller.utils.hooks import collect_submodules

HERE = os.path.abspath(SPECPATH)  # noqa: F821 (SPECPATH is set by PyInstaller)

a = Analysis(
    [os.path.join(HERE, "shorelines_relay.py")],
    pathex=[HERE],
    binaries=[],
    datas=[],
    # pyftpdlib picks its TLS handler at import time; make sure every
    # handler module is in. imagehash.phash imports scipy.fftpack lazily.
    hiddenimports=collect_submodules("pyftpdlib") + ["scipy.fftpack"],
    hookspath=[],
    runtime_hooks=[],
    # imagehash's whash (PyWavelets) and colour hashes are never used; the
    # rest is test or GUI tooling that would only bloat the binary.
    excludes=["pywt", "tkinter", "matplotlib", "pytest", "IPython", "pandas", "fake_camera"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="shorelines-relay",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    runtime_tmpdir=None,
    console=True,  # the status screen is the interface
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,  # the interpreter's own architecture
    codesign_identity=None,
    entitlements_file=None,
)
