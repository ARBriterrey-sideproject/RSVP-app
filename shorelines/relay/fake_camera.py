#!/usr/bin/env python3
"""
Drops test JPEGs into a relay inbox, the way a camera would, for a dry run of
relay_agent.py without a camera. Each burst is a few near-identical frames a
second apart, one of them sharper; a .ARW "RAW" file is dropped alongside to
check the agent skips it.

  python fake_camera.py --root /tmp/cameras --photographer photog1 \
      --start 2026-12-30T19:30:00 --bursts 3 --frames 4
"""

import argparse
import datetime as dt
import pathlib
import random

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


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--root", required=True)
    p.add_argument("--photographer", default="photog1")
    p.add_argument("--start", default="2026-12-30T19:30:00", help="camera local time (IST)")
    p.add_argument("--bursts", type=int, default=3)
    p.add_argument("--frames", type=int, default=4)
    a = p.parse_args()

    inbox = pathlib.Path(a.root) / a.photographer / "in"
    inbox.mkdir(parents=True, exist_ok=True)
    t = dt.datetime.fromisoformat(a.start)
    n = 0
    for b in range(a.bursts):
        sharp_one = random.randrange(a.frames)
        for f in range(a.frames):
            n += 1
            img = frame(seed=b * 1000 + 7, blur=0 if f == sharp_one else 2.5 + f)
            exif = Image.Exif()
            exif[0x010F] = "Sony"
            exif[0x0110] = "ILCE-1"
            exif.get_ifd(EXIF_IFD)[DATETIME_ORIGINAL] = t.strftime("%Y:%m:%d %H:%M:%S")
            tmp = inbox / f".DSC{n:05d}.JPG.part"
            img.save(tmp, "JPEG", quality=90, exif=exif)
            tmp.rename(inbox / f"DSC{n:05d}.JPG")
            t += dt.timedelta(seconds=1)
        (inbox / f"DSC{n:05d}.ARW").write_bytes(b"raw sensor data, not a jpeg")
        t += dt.timedelta(seconds=30)
    print(f"wrote {n} JPEGs (+{a.bursts} RAW) to {inbox}")


if __name__ == "__main__":
    main()
