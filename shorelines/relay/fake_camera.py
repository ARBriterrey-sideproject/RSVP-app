#!/usr/bin/env python3
"""
Makes test JPEGs the way a camera would, for a dry run of the relay without a
camera. Each burst is a few near-identical frames a second apart, one of them
sharper; a .ARW "RAW" file goes alongside to check the relay skips it.

Into a folder (the Linux layout, CAMERA_ROOT/<photographer>/in/):

  python fake_camera.py --root /tmp/cameras --photographer photog1 \
      --start 2026-12-30T19:30:00 --bursts 3 --frames 4

Or over FTP to the desktop relay, as one camera body (add --tls for FTPS):

  FAKE_CAMERA_PASSWORD=... python fake_camera.py --ftp 127.0.0.1:2121 \
      --user cama --bursts 3 --frames 4
"""

import argparse
import datetime as dt
import ftplib
import io
import os
import pathlib
import random
import ssl

from PIL import Image, ImageDraw, ImageFilter

DATETIME_ORIGINAL = 36867
EXIF_IFD = 0x8769


def frame(seed: int, blur: float) -> Image.Image:
    rnd = random.Random(seed)
    img = Image.new("RGB", (3000, 2000), (rnd.randint(60, 200), rnd.randint(60, 200), rnd.randint(60, 200)))
    draw = ImageDraw.Draw(img)
    for _ in range(40):
        x, y = rnd.randint(0, 2900), rnd.randint(0, 1900)
        draw.rectangle([x, y, x + rnd.randint(30, 300), y + rnd.randint(30, 300)],
                       fill=(rnd.randint(0, 255), rnd.randint(0, 255), rnd.randint(0, 255)))
    return img.filter(ImageFilter.GaussianBlur(blur)) if blur else img


def shots(start: str, bursts: int, frames: int, make: str = "Nikon", model: str = "Z 8",
          seed_base: int = 0):
    """(filename, jpeg bytes) for each frame, then (raw name, raw bytes) per burst."""
    t = dt.datetime.fromisoformat(start)
    n = 0
    for b in range(bursts):
        sharp_one = random.randrange(frames)
        for f in range(frames):
            n += 1
            img = frame(seed=seed_base + b * 1000 + 7, blur=0 if f == sharp_one else 2.5 + f)
            exif = Image.Exif()
            exif[0x010F] = make
            exif[0x0110] = model
            exif.get_ifd(EXIF_IFD)[DATETIME_ORIGINAL] = t.strftime("%Y:%m:%d %H:%M:%S")
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=90, exif=exif)
            yield f"DSC{n:05d}.JPG", buf.getvalue()
            t += dt.timedelta(seconds=1)
        yield f"DSC{n:05d}.NEF", b"raw sensor data, not a jpeg"
        t += dt.timedelta(seconds=30)


def to_folder(root: str, photographer: str, items) -> int:
    inbox = pathlib.Path(root) / photographer / "in"
    inbox.mkdir(parents=True, exist_ok=True)
    count = 0
    for name, data in items:
        tmp = inbox / f".{name}.part"
        tmp.write_bytes(data)
        tmp.rename(inbox / name)
        count += 1
    print(f"wrote {count} files to {inbox}")
    return count


def to_ftp(address: str, user: str, password: str, items, tls: bool = False, cafile: str = None) -> int:
    host, _, port = address.partition(":")
    if tls:
        context = ssl.create_default_context(cafile=cafile) if cafile else ssl._create_unverified_context()
        if cafile:
            context.check_hostname = False  # a camera checks the certificate, not a name
        ftp = ftplib.FTP_TLS(context=context)
    else:
        ftp = ftplib.FTP()
    ftp.connect(host, int(port or 21), timeout=30)
    ftp.login(user, password)
    if tls:
        ftp.prot_p()  # encrypt the data channel too
    count = 0
    for name, data in items:
        ftp.storbinary(f"STOR {name}", io.BytesIO(data))
        count += 1
    ftp.quit()
    print(f"sent {count} files to {user}@{address}{' (FTPS)' if tls else ''}")
    return count


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--root", help="write into ROOT/<photographer>/in/ (the Linux layout)")
    p.add_argument("--photographer", default="photog1")
    p.add_argument("--ftp", metavar="HOST:PORT", help="send over FTP to the desktop relay instead")
    p.add_argument("--user", help="with --ftp: the body's FTP user (cama, camb, ...)")
    p.add_argument("--password", default=os.environ.get("FAKE_CAMERA_PASSWORD"),
                   help="with --ftp (default $FAKE_CAMERA_PASSWORD)")
    p.add_argument("--tls", action="store_true", help="with --ftp: FTPS (explicit AUTH TLS)")
    p.add_argument("--cafile", help="with --tls: verify the relay's certificate (relay-cert.pem)")
    p.add_argument("--start", default="2026-12-30T19:30:00", help="camera local time (IST)")
    p.add_argument("--bursts", type=int, default=3)
    p.add_argument("--frames", type=int, default=4)
    p.add_argument("--seed", type=int, default=0, help="vary the scenes between runs or bodies")
    a = p.parse_args()

    items = shots(a.start, a.bursts, a.frames, seed_base=a.seed)
    if a.ftp:
        if not a.user or not a.password:
            p.error("--ftp needs --user and a password (--password or $FAKE_CAMERA_PASSWORD)")
        to_ftp(a.ftp, a.user, a.password, items, tls=a.tls, cafile=a.cafile)
    elif a.root:
        to_folder(a.root, a.photographer, items)
    else:
        p.error("give --root or --ftp")


if __name__ == "__main__":
    main()
