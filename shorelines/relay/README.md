# On-site camera relay

The laptop at the venue that sits between the official photographers' cameras
and the app. Every photographer's cameras send every JPEG to this one laptop over
SFTP, at the same time; it keeps every original on its own disk, scores each
frame, sends a small preview of each frame worth reviewing to the app, and
uploads the full original only for shots a reviewer approves.

Frames it scores as likely rejects (much softer than the rest of their burst,
or very dark or blown out) are **culled on the laptop**: their pixels never
leave it. Only their numbers go to the app, which shows a "Culled — on the
laptop" placeholder in the burst; a reviewer can press **Rescue** and the
laptop sends that frame's preview. Culled frames are never deleted — see §8.

How it fits the app, what changed from the spec, and the production steps:
[docs/face-search/Camera_Relay.md](../../docs/face-search/Camera_Relay.md).
The spec is §4.6 of `docs/rekognition-face-search-setup.md`.

```
camera ──SFTP──▶ /srv/cameras/<photographer>/in/   (this laptop)
                     │ relay_agent.py
                     ├─ scores (+ preview unless culled) ──▶ POST /ingest ──▶ review screen
                     ├─ original kept in /srv/originals/<sha1>.jpg
                     │    (culled ones move to /srv/originals/culled/<photographer>/
                     │     once that photographer's session is over)
                     └─ GET /wanted ──▶ rescued previews (POST /ingest)
                                    └─▶ approved originals (POST /original) ──▶ gallery
```

Files here:

| File | What |
|---|---|
| `relay_agent.py` | The agent. Loops forever; `--once` for one pass (`--once --passes N` for N), `--check` to test the URL and token |
| `fake_camera.py` | Drops test bursts (and a fake RAW file) into an inbox, for a dry run without a camera |
| `requirements.txt` | Python packages for both |

## 1. Network

- **A travel router of our own** makes a private Wi-Fi network for the cameras
  only. Cameras never join the venue Wi-Fi.
- **The relay plugs into that router by Ethernet** and gets a fixed address
  (a DHCP reservation on the router, e.g. `192.168.8.10`). That address is the
  "server" in every camera's FTP settings.
- **The relay reaches the internet over a separate uplink**: venue Wi-Fi on the
  laptop's own Wi-Fi card, a second SIM router, or a phone hotspot. If the
  uplink drops, cameras keep sending to the relay, and the agent catches up
  when it returns.
- Put the relay and the camera router on a small UPS or power bank.

## 2. SFTP accounts, one per photographer

**One laptop serves every photographer at once.** Each photographer gets their
own SFTP account, and all their cameras connect to this laptop simultaneously;
the agent works through every account's `in/` folder on each pass (in parallel
across photographers, `WORKERS`, and in file order within one). Plan for up to
**4 photographers and 8 camera bodies** on one laptop: past that the travel
router's Wi-Fi, not the laptop, is what slows down. Add `MaxStartups 30:30:100`
to the sshd config below if more than 10 cameras may reconnect at the same
moment (OpenSSH's default throttles unauthenticated connections past 10).

A photographer shooting on **two bodies** uses the same account on both, but
gives each body its own destination folder (`/in/a` on one, `/in/b` on the
other): both cameras count file names from `DSC00001.JPG`, and two bodies
writing to one folder would overwrite each other's files.

Linux relay (Ubuntu or Debian). SFTP with OpenSSH is preferred: all three brands
list it on current bodies, it is one port (22), encrypted, and needs no
certificate on the camera. The account name becomes the photographer's name in
the app, so use lowercase letters, digits and `-` only, at most 32 characters
(`photog1`, `anil-sony`). Passwords: letters and digits only — typing on a
camera menu is slow and some fields refuse symbols.

```bash
sudo apt install openssh-server
sudo groupadd cameras

cat <<'EOF' | sudo tee /etc/ssh/sshd_config.d/camera-sftp.conf
Match Group cameras
    ChrootDirectory /srv/cameras/%u
    ForceCommand internal-sftp
    AllowTcpForwarding no
    X11Forwarding no
    PasswordAuthentication yes
EOF

for u in photog1 photog2 photog3; do
  sudo useradd -g cameras -s /usr/sbin/nologin -d /in "$u"
  sudo mkdir -p /srv/cameras/$u/in
  sudo chown root:root /srv/cameras/$u && sudo chmod 755 /srv/cameras/$u   # chroot root must be root-owned
  sudo chown $u:cameras /srv/cameras/$u/in                                  # cameras write here
  echo "$u:CHANGE_ME_LETTERS_AND_DIGITS" | sudo chpasswd
done
sudo systemctl restart ssh
```

The agent's user must be able to read and move files in `in/`:
`sudo usermod -aG cameras relay && sudo chmod 775 /srv/cameras/*/in`.

On each camera set the destination folder to `/in`. **Delete these accounts
after the event.**

Fallbacks, only for a body that can't do SFTP:

- **FTPS** — load a root certificate onto every camera from a card.
- **Plain FTP** — only on the private camera network. Open TCP 21 and a passive
  range inside 32768–61000 (Nikon's documented range) on the relay firewall.
- **Nikon** officially supports only standard FTP services such as Windows IIS.
  Test each Nikon body against OpenSSH first; if it misbehaves, run a Windows
  relay with IIS FTP and point `CAMERA_ROOT` at its folders (the agent runs on
  Windows too).

## 3. Camera settings

What each brand supports (from the manufacturers' manuals; check each exact
body's own FTP guide):

| Brand | Protocols | Auto-send while shooting | Watch out for |
|---|---|---|---|
| Sony | FTP, FTPES (FTPS), SFTP. Up to 9 servers saved | Yes | FTPES needs a root certificate on the camera. Leave the transferred JPEG size at full size |
| Canon | FTP, FTPS, SFTP (R3, R5, R5 C, R5 Mark II confirmed) | Yes ("Automatic transfer") | FTPS needs a root certificate from a card. Ports 21 (FTP/FTPS), 22 (SFTP). Older bodies may need an accessory |
| Nikon | FTP, SFTP, FTPS (Z9, Z8, Z6III, Zf, Z5II, Z50II) | Yes ("Auto upload") | Officially standard FTP services only (e.g. IIS). Ports 21/22 plus 32768–61000. "Delete after upload" must be OFF |

On every camera:

1. **JPEG only.** RAW+JPEG shooters: send only the JPEG of each pair (Nikon's
   "Upload RAW + JPEG as"; named differently per brand). The agent skips RAW
   anyway.
2. **Full-size JPEG.** It's a local network; nothing to save by shrinking.
3. **Auto transfer on.**
4. **Never delete from the card.** The card is the photographer's backup for
   the whole event.
5. **Same clock on every camera**, India time, set from the same phone at the
   start of each day. Burst grouping and placing photos in events both use the
   camera's capture time.
6. **Spare batteries.** Wi-Fi transfer drains them; mains power if possible.
7. **Letters and digits only** in the FTP user name and password. Sony limits
   the server host name to letters, digits, `-` and `.`.

## 4. Install and run

```bash
sudo useradd -m relay
sudo mkdir -p /srv/originals && sudo chown relay /srv/originals
sudo -u relay python3 -m venv /home/relay/venv
sudo -u relay /home/relay/venv/bin/pip install -r requirements.txt
sudo cp relay_agent.py /home/relay/
```

Environment variables:

| Variable | Default | |
|---|---|---|
| `RELAY_URL` | — (required) | The `relay` function's URL, e.g. `https://asia-south1-<project>.cloudfunctions.net/relay` (Firebase console → Functions shows it) |
| `RELAY_TOKEN` | — (required) | The secret set with `firebase functions:secrets:set RELAY_TOKEN`. The only credential on this laptop |
| `CAMERA_ROOT` | `/srv/cameras` | Holds `<photographer>/in/` |
| `ORIGINALS_DIR` | `/srv/originals` | Every original, named `<sha1>.jpg`. Never deleted by the agent |
| `CULL` | `1` | `0` turns local culling off: every frame's preview is sent |
| `CULL_SESSION_MINUTES` | `30` | A photographer silent this long has finished a session; their culled originals then move to `CULLED_DIR`. It only marks the session finished |
| `CULLED_DIR` | `ORIGINALS_DIR/culled` | Culled originals, as `<photographer>/<sha1>.jpg`. Never deleted by the agent; handed to the couple with everything else |
| `WORKERS` | `2` | Photographers processed in parallel (one photographer's files always go in order) |
| `POLL_SECONDS` | `3` | Pause between passes |
| `SETTLE_SECONDS` | `6` | A file this recent, or still growing, may be mid-transfer and waits |

Check the URL and token before the cameras are on: `relay_agent.py --check`
prints `200 {"ok":true,…}`.

systemd unit, `/etc/systemd/system/camera-relay.service`:

```ini
[Unit]
Description=Shorelines camera relay
After=network-online.target
Wants=network-online.target

[Service]
User=relay
Group=cameras
Environment=RELAY_URL=https://asia-south1-PROJECT.cloudfunctions.net/relay
Environment=CAMERA_ROOT=/srv/cameras
Environment=ORIGINALS_DIR=/srv/originals
EnvironmentFile=/etc/camera-relay.env
ExecStart=/home/relay/venv/bin/python /home/relay/relay_agent.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Put the token in `/etc/camera-relay.env` (`RELAY_TOKEN=…`, `chmod 600`, owned by
root) so it isn't in the unit file. Then:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now camera-relay
journalctl -u camera-relay -f
```

Disk: size it for the whole event at about 13 MB per shot (45,000 shots ≈ 600 GB).
Culled frames take the same space as any other: nothing is thrown away.

### How the laptop culls

The same thresholds as `functions/src/culling.ts` (change both together). Per
photographer, in file order, frames within 4 s and 14 pHash bits of the one
before are one burst. A frame is culled as **exposure** when its mean
brightness is below 30/255 or over 40 % of it is crushed or blown, and as
**soft** when its sharpness is under 0.35 of the sharpest frame of its burst
*so far* — so a burst's first frame is never culled as soft, and a frame
softer than one that comes *after* it is sent normally and only flagged on the
review screen. Sharpness is the variance of a Laplacian over the centre of a
800 px greyscale copy (numpy; no OpenCV).

The server never scores pixels: it ranks a burst (best frame, alternates,
flags) from the numbers the laptop sends. An older agent that doesn't cull
simply sends every preview, and everything still works.

## 5. Dry run without a camera

Against the emulators (see `docs/face-search/Camera_Relay.md` for the token):

```bash
python3 -m venv /tmp/relay-venv && /tmp/relay-venv/bin/pip install -r requirements.txt
export RELAY_URL=http://127.0.0.1:5001/demo-shorelines/asia-south1/relay
export RELAY_TOKEN=<the value in functions/.env.local>
export CAMERA_ROOT=/tmp/cameras ORIGINALS_DIR=/tmp/originals
/tmp/relay-venv/bin/python fake_camera.py --root /tmp/cameras --photographer photog1 --bursts 3 --frames 4
/tmp/relay-venv/bin/python relay_agent.py
```

Open `/dashboard/review`, approve a few frames, and watch the agent upload them.
`fake_camera.py` blurs every frame of a burst but one, so most of them are
culled: they show as placeholders, and **Rescue** on one makes the next pass
send its preview. Add `CULL_SESSION_MINUTES=0` to see culled originals move to
`$ORIGINALS_DIR/culled/` straight away.

## 6. Before the event, for each camera body

- Connect it to the camera router and the relay; shoot 20 frames; confirm all
  20 arrive in its `in/` folder and appear on the review screen.
- Shoot RAW+JPEG; confirm only the JPEG arrives (or that the RAW is ignored).
- Unplug the relay's Ethernet mid-burst, plug it back in, and confirm the
  camera retries and nothing is lost.
- Pull the uplink; confirm files keep arriving and are ingested once it returns.
- Check battery drain over an hour of auto-send.
- Check the camera clock against the phone.

## 7. When things go wrong

| Problem | What happens / what to do |
|---|---|
| Uplink down | Cameras keep sending; originals pile up on disk; the agent logs `loop error` and catches up when the link returns. Nothing to do |
| Relay crash or reboot | systemd restarts it. Everything is keyed by sha1, so re-sending is harmless |
| Agent logs `server refused …` | The file is moved to `ORIGINALS_DIR/refused/`. Usually a corrupt or non-JPEG file; check it by hand |
| `approved original missing on relay` / `rescued frame missing on relay` | The original is in neither `ORIGINALS_DIR` nor `CULLED_DIR`. Copy it from the photographer's card, rename it to `<sha1>.jpg` (`sha1sum file`), and the next pass sends it |
| A camera stops sending | Battery, Wi-Fi out of range, or the card full. The card has every shot regardless |
| Laptop disk full | Cameras start failing. Move `CULLED_DIR` and older `ORIGINALS_DIR` files to an external drive — but only ones whose shots are already uploaded, and keep the drive: every file is the couple's, and a rescue or a late approval needs it back in place |
| 401 from the API | The token on the laptop doesn't match the secret. Fix `/etc/camera-relay.env`, then `systemctl restart camera-relay` |

## 8. After the event

- Delete the SFTP accounts.
- **Hand the couple every file:** all of `ORIGINALS_DIR`, *including* the
  `culled/` folder. Culled frames were only judged likely rejects by a script;
  they are full-size originals like the rest, and the couple decide what to
  keep. The agent never deletes any of them.
- Keep `ORIGINALS_DIR` until the couple have everything they want, then delete
  it on the date agreed with them (spec §7.3) and record that date. Previews
  of binned shots in the cloud are deleted with
  `functions/scripts/purge-rejected-shots.mjs` (it touches the Bin only).
