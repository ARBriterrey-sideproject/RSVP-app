# Shorelines camera relay

A small program each official photographer runs on their **own Mac or Windows
laptop**. Your cameras send JPEGs to it over your own Wi-Fi while you shoot. It
sends a small preview of each good frame to the wedding app, you tick the ones
to publish, and only those upload in full.

- Every photo stays on your laptop. The program never deletes one, and it never
  touches your camera's card.
- There is nothing to set up on the computer itself: the FTP server your
  cameras talk to is inside the program.
- Two or more camera bodies can send at once. Each has its own login and
  folder, so two bodies that both make a `DSC00001.JPG` never clash.

Sections 1–9 are for photographers. Section 10 is for whoever builds the
program, and the appendix covers a Linux relay run by the organisers.

## 1. What you need

| | |
|---|---|
| A laptop | Mac (Apple silicon or Intel) or 64-bit Windows, on mains power |
| Free disk space | About 13 MB a shot: 5,000 shots is roughly 65 GB |
| A small travel router | See section 2 |
| Internet for the laptop | Venue Wi-Fi, a SIM router or a phone hotspot. It may drop out: photos queue and catch up |
| From the organisers | A private camera invite link (see section 4) |

Keep the relay key private. If the laptop or the key is lost, tell the
organisers and replace the key on **Connect your camera**.

## 2. Network

**Use a small travel router**, either one per photographer or one shared by all
of you. Your cameras and laptop join that router's Wi-Fi, not the venue's.

- If you can, plug the laptop into the router with a cable. That leaves the
  laptop's own Wi-Fi free for the internet connection.
- Ask the router to always give your laptop the same address (often called
  "address reservation"). That address is typed into every camera, so if it
  changes, the cameras stop finding the laptop.
- On a shared router, each photographer still runs the program on their own
  laptop, and each camera is set to its own photographer's laptop.

A laptop or phone hotspot can work for a test, but don't plan a wedding around
it: it often switches itself off or changes the laptop's address. Venue Wi-Fi
often stops devices on it from reaching each other at all.

## 3. Install

Unzip the file you were given. The program is one file, and it isn't signed by
Apple or Microsoft, so the computer will warn you the first time.

**Mac** — `shorelines-relay-macos-arm64` for Apple silicon (M1 or later),
`shorelines-relay-macos-x86_64` for Intel. (Apple menu → About This Mac shows
which.)

1. Double-click `shorelines-relay`. macOS refuses to open it.
2. Then, depending on your macOS version:
   - **macOS 15 or later:** open System Settings → Privacy & Security, scroll
     down to Security, and click **Open Anyway**. The button is there for about
     an hour after step 1.
   - **macOS 14 or earlier:** right-click the file → **Open** → **Open**.
   - **Or, on any version,** in Terminal, in the folder you unzipped to:
     `xattr -d com.apple.quarantine ./shorelines-relay`
3. It opens in a Terminal window.

**Windows** — `shorelines-relay-windows-x64`.

1. Double-click `shorelines-relay.exe`.
2. If you see "Windows protected your PC", click **More info** → **Run anyway**.

**Firewall, on both:** the first time it runs, the computer may ask whether to
allow incoming connections. Choose **Allow**. On Windows tick **Private
networks**, and make sure Windows has your router's Wi-Fi marked as a private
network. If you refuse, cameras can't connect.

The first start can take up to a minute while the computer checks the file.

**Stop the laptop sleeping** while you shoot, and keep the lid open: a sleeping
laptop receives nothing. On a Mac you can start the program with
`caffeinate -i ./shorelines-relay run`.

## 4. Set up

Open the private link on the laptop you will bring. It works once and lasts
seven days. Sign in with a verified email or phone. On **Connect your camera**
(`/dashboard/camera`), download the program and choose **Make my key**. Copy
it now. **Make a new key** stops your previous self-made key immediately.

Double-click the unzipped program. The first run starts setup automatically
and asks four things:

1. **Relay URL** — paste it.
2. **Relay key** — paste it. Nothing appears as you paste; that's deliberate.
   The program checks it and tells you the name your shots will go out under.
3. **How many camera bodies.**
4. **FTP port** — press Enter to keep 2121.

Each data folder belongs to one relay URL and camera name. If setup is
offline, enter the exact name on **Connect your camera**. The laptop holds photos
until the server confirms it. A replacement key for the same name and URL
drains the queue. For another camera name or project, use a fresh
`--data-dir` and keep the old folder intact. On upgrade, check the saved
name and URL before starting with an existing backlog.

The program then prints what to type into each camera:

```
 Server (this laptop) : 192.168.8.23
 Port                 : 2121
 Protocol             : FTP, or FTPS ("FTP over TLS", explicit)
 Passive mode         : ON
 Destination folder   : /   (or leave it blank)

 Body  User    Password             Folder on this laptop
 a     cama    ............         .../inbox/a
 b     camb    ............         .../inbox/b
```

**Write the passwords down: they are shown once.** Press Enter to start the relay. To see the settings again or
reset one body's password, run the program and press `s`, or run
`shorelines-relay setup`.

## 5. Your cameras

**First check that your exact body has FTP.** Look for "FTP" in its network
menu or its manual. Some bodies don't have it, and some need an accessory.

On every body:

1. **Send JPEG only**, at full size. The program ignores RAW files.
2. **Auto-send ON**, so frames go as you shoot.
3. **"Delete after upload" OFF.** Your card is your backup for the whole event.
4. **Same clock on every camera**, India time, set from the same phone each
   morning. Bursts and events are sorted by the camera's time.
5. **Passive (PASV) mode ON**, if the camera has the option.
6. Give each body **its own user name** (`cama`, `camb`, …).
7. Carry spare batteries: sending over Wi-Fi drains them.

Start with plain **FTP**. On a router only you use, that's fine. FTPS encrypts
the transfer but usually needs the program's certificate loaded onto the camera
first.

### Nikon

In the network menu, look for **Connect to FTP server**: make a profile, enter
the server, port, user and password, then turn on **Auto upload** under
Options. Also there: **Delete after upload** (keep OFF), **Upload RAW + JPEG
as** (choose JPEG) and **PASV mode**.

- **Test every body well before the day.** Nikon's Z9 manual says FTP servers
  running third-party software are "not supported", and this program is one.
  That doesn't mean it fails, but Nikon won't help if it does.
- For FTPS, copy `relay-cert.cer` (setup prints where it is) to the top level
  of a memory card, rename it `ROOT.CER`, and import it with **Manage root
  certificate**.

### Fujifilm

Look for the FTP settings in the network/USB settings menu: set the server type,
address, port, user, password and PASV mode, then turn on **AUTO IMAGE TRANSFER
ORDER** and set **SELECT FILE TYPE** to JPEG only.

- **Check whether your body needs an accessory.** Fujifilm's manuals for the
  X-H2 and X-H2S describe FTP with the optional **FT-XH file transmitter**,
  sold separately. Other bodies differ, so read your own manual early enough to
  buy or borrow one.

## 6. While you shoot

Start the program and press Enter. One screen shows everything:

```
Relay     connected (last reply 1s ago)
Cameras   send to 192.168.8.23  port 2121  (FTP or FTPS, passive)
Disk      412.0 GB free

Body  User   Connected   Received   Last file
a     cama   yes              412   DSC00412.JPG  2s ago
b     camb   no               180   DSC00180.JPG  6m ago

Sent      592 frames (431 previews, 161 culled - numbers only)   38 approved originals
Waiting   0 to score and send   0 asked for by the review   0 arriving now
Errors    0
```

- **Culled** means the program judged a frame a likely reject: much softer than
  the rest of its burst, or very dark or blown out. It stays on your laptop and
  shows as a placeholder on the review screen, where **Rescue** brings it back.
- **Received** counts every file a camera sends, RAW included.
- Below 20 GB free it warns you. Below 2 GB it refuses new files, and your
  cameras keep them.
- **Ctrl-C** stops it. Start it again any time and it carries on.

## 7. Review and publish

You review in your browser, on the same laptop or any other device.

1. Go to the wedding site's **/dashboard** and sign in.
2. Press **Ask for access**. An organiser approves you as a photographer.
3. Open **Photographer review**. You see your own shots only.
4. Tick what to publish. The laptop uploads those originals, so leave the
   program running until "asked for by the review" is back to 0.

Every decision can be undone, and nothing you do there deletes a photo from
your laptop.

## 8. Test before the event

With each body, on the real router:

- [ ] Shoot 20 frames. All 20 count under **Received** and appear on the review
      screen.
- [ ] Shoot RAW+JPEG. Only the JPEG matters; the RAW is ignored.
- [ ] Approve two shots. They appear in the gallery.
- [ ] Turn the laptop's internet off for a minute and keep shooting. Frames
      queue under **Waiting**, then go when it's back.
- [ ] Turn the camera off mid-burst and on again. It carries on sending.
- [ ] Leave auto-send on for an hour and check the battery.

`shorelines-relay --check` tests the URL and key without any camera.

## 9. When something goes wrong

| What you see | What to do |
|---|---|
| The camera can't connect | Is it on the same router as the laptop? Does the address on the screen match the camera's? Was the firewall prompt refused? Is the program running? |
| The camera says the login is wrong | Reset that body's password: `s` in the menu, then `r` |
| `OFFLINE … retrying` | The laptop has no internet. Keep shooting: it catches up by itself |
| `KEY REFUSED` | Your key was revoked or mistyped. Make a new key on **Connect your camera**, stop the program (Ctrl-C), start it again and press `s`, then `k`. Photos already on the laptop are sent once the new key works |
| `Can't open FTP port` | The program is already open in another window, or something else uses that port. Pick another in setup, and change it in the cameras too |
| `Disk … LOW` or `FULL` | Free some space. Don't delete the relay's own photos unless you have copied them somewhere safe |
| "parked …" under Errors | That file isn't a readable JPEG, is over 30 MB, or was refused by the app. It's in `originals/refused/`. Check it by hand; the card still has it |
| `approved original missing here` | The file was moved off the laptop. Put it back in `originals/` under its old name, or ask the organisers |

**Where everything is kept:**

- Mac: `~/Library/Application Support/ShorelinesRelay/`
- Windows: `%LOCALAPPDATA%\ShorelinesRelay\`

Use a local disk with hard links (APFS or NTFS). Keep the inbox and
originals on the same volume. A repeat FTP filename gets a separate copy.
Set cameras to send whole files. The server refuses resume, append, rename
and delete. Check this with each body before the event. After an interrupted
transfer, resend the whole photo from the card. Keep cards until you have
verified the backups.

A photo stays queued until the app acknowledges ingest. A login page or
invalid response leaves it in the inbox for retry. Leave the relay running
so it can poll subsequent pages of approved originals even if earlier files
are missing or too large.

Inside, `originals/` has every photo (named by its fingerprint, not the camera's
file name), `originals/culled/` the likely rejects, and `logs/relay.log` the
log. The relay key is in `config.json`, readable only by you on a Mac.

**After the event:** give the couple every file in `originals/`, *including*
`culled/`. Then ask the organisers to revoke your key, and delete the
ShorelinesRelay folder once the couple confirm they have everything.

---

## 10. For whoever builds it

| File | What |
|---|---|
| `shorelines_relay.py` | The program: setup, status screen, start and stop |
| `relay_ftp.py` | The FTP/FTPS server (pyftpdlib), one login per body |
| `relay_config.py` | Per-user folder, config file, passwords (stored as hashes) |
| `relay_agent.py` | Scores, culls and sends. Also the Linux agent on its own |
| `fake_camera.py` | Makes test bursts, into a folder or over FTP/FTPS |
| `shorelines-relay.spec` | PyInstaller recipe: one console file per platform |
| `tests/` | `python -m pytest` |

**Relay keys.** An admin makes one per photographer on the dashboard (**Relay
keys**). The name on the key is the name on every shot, so give the
photographer's account the **same name** under "cameras" when you approve it,
or their review screen is empty. Never put the shared `RELAY_TOKEN` on a
photographer's laptop; the program refuses it. More in
[docs/face-search/Camera_Relay.md](../../docs/face-search/Camera_Relay.md).

**Build all three** (Apple silicon, Intel, Windows): run the GitHub workflow
**Relay desktop build**, or push a tag such as `relay-v1.0.0`. Each binary is an
artifact on the run, kept for 30 days.

**Build on your own machine** (PyInstaller only builds for the system it runs
on):

```bash
# macOS
python3 -m venv venv && venv/bin/pip install -r requirements-dev.txt
venv/bin/pyinstaller --noconfirm --clean shorelines-relay.spec
dist/shorelines-relay --self-test
```

```powershell
# Windows
py -m venv venv; venv\Scripts\pip install -r requirements-dev.txt
venv\Scripts\pyinstaller --noconfirm --clean shorelines-relay.spec
dist\shorelines-relay.exe --self-test
```

**Dry run without a camera**, against the emulators. Make a key on the
emulator's dashboard first:

```bash
export SHORELINES_RELAY_KEY=srk_...
python shorelines_relay.py setup --yes --data-dir /tmp/relay --bodies 2 \
    --relay-url http://127.0.0.1:5001/demo-shorelines/asia-south1/relay
python shorelines_relay.py run --data-dir /tmp/relay        # in another window
FAKE_CAMERA_PASSWORD=... python fake_camera.py --ftp 127.0.0.1:2121 --user cama
FAKE_CAMERA_PASSWORD=... python fake_camera.py --ftp 127.0.0.1:2121 --user camb --tls --seed 9
```

`fake_camera.py` blurs all but one frame of each burst, so most are culled.
Plain `http` is accepted only for `127.0.0.1` and `localhost`.

**Ports:** 2121 for control and 60000–60099 for passive data, both changeable
(the second as `passive_ports` in `config.json`). The passive range sits inside
the 32768–61000 that Nikon documents.

### How it culls

The same thresholds as `functions/src/culling.ts` (change both together). Per
camera body, in file order, frames within 4 s and 14 pHash bits of the one
before are one burst. A frame is culled as **exposure** when its mean
brightness is below 30/255 or over 40 % of it is crushed or blown, and as
**soft** when its sharpness is under 0.35 of the sharpest frame of its burst
*so far*. So a burst's first frame is never culled as soft, and a frame softer
than a *later* one is sent normally and only flagged on the review screen.
Sharpness is the variance of a Laplacian over the centre of an 800 px greyscale
copy (numpy; no OpenCV). The server ranks a burst from these numbers and never
scores pixels itself.

---

## Appendix: an organiser-run Linux relay

The original design: one Linux laptop at the venue, run by the organisers, that
every photographer's cameras send to over SFTP. It still works, and is only
worth it if someone on site can look after it. Up to about 4 photographers and
8 bodies; past that the router's Wi-Fi is what slows down.

This machine is the organisers' own, so it may hold the shared `RELAY_TOKEN`.

### SFTP accounts, one per photographer

The account name becomes the photographer's name in the app: lowercase letters,
digits and `-`, at most 32. Use letters and digits only in passwords. A
photographer with two bodies uses one account and a folder per body (`/in/a`,
`/in/b`).

```bash
sudo apt install openssh-server
sudo groupadd cameras

cat <<'CONF' | sudo tee /etc/ssh/sshd_config.d/camera-sftp.conf
Match Group cameras
    ChrootDirectory /srv/cameras/%u
    ForceCommand internal-sftp
    AllowTcpForwarding no
    X11Forwarding no
    PasswordAuthentication yes
CONF

for u in photog1 photog2 photog3; do
  sudo useradd -g cameras -s /usr/sbin/nologin -d /in "$u"
  sudo mkdir -p /srv/cameras/$u/in
  sudo chown root:root /srv/cameras/$u && sudo chmod 755 /srv/cameras/$u   # chroot root must be root-owned
  sudo chown $u:cameras /srv/cameras/$u/in                                  # cameras write here
  echo "$u:CHANGE_ME_LETTERS_AND_DIGITS" | sudo chpasswd
done
sudo systemctl restart ssh
```

If more than 10 cameras may reconnect at the same moment, also set
`MaxStartups 30:30:100`. The agent's user must be able to move files out of
`in/`: `sudo usermod -aG cameras relay && sudo chmod 775 /srv/cameras/*/in`.
Delete these accounts after the event.

### Install and run

```bash
sudo useradd -m relay
sudo mkdir -p /srv/originals && sudo chown relay /srv/originals
sudo -u relay python3 -m venv /home/relay/venv
sudo -u relay /home/relay/venv/bin/pip install -r requirements.txt
sudo cp relay_agent.py /home/relay/
```

| Variable | Default | |
|---|---|---|
| `RELAY_URL` | — (required) | The `relay` function's URL (Firebase console → Functions) |
| `RELAY_TOKEN` | — (required, or `RELAY_KEY`) | The shared secret from `firebase functions:secrets:set RELAY_TOKEN` |
| `RELAY_KEY` | — | One photographer's relay key instead of the token. It wins if both are set, and only that photographer's folder is then accepted |
| `CAMERA_ROOT` | `/srv/cameras` | Holds `<photographer>/in/` |
| `ORIGINALS_DIR` | `/srv/originals` | Every original, as `<sha1>.jpg`. Never deleted by the agent |
| `CULL` | `1` | `0` sends every frame's preview |
| `CULL_SESSION_MINUTES` | `30` | After this long with no new shot, a photographer's culled originals move to `CULLED_DIR` |
| `CULLED_DIR` | `ORIGINALS_DIR/culled` | As `<photographer>/<sha1>.jpg`. Never deleted |
| `WORKERS` | `2` | Photographers handled in parallel |
| `POLL_SECONDS` | `3` | Pause between passes |
| `SETTLE_SECONDS` | `6` | A file this recent, or still growing, waits |

`relay_agent.py --check` tests the URL and credential; `--once` does one pass.

`/etc/systemd/system/camera-relay.service`, with the token in
`/etc/camera-relay.env` (`RELAY_TOKEN=…`, `chmod 600`, owned by root):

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

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now camera-relay
journalctl -u camera-relay -f
```

The dry run is the same with `fake_camera.py --root /tmp/cameras --photographer
photog1`, `CAMERA_ROOT=/tmp/cameras` and `ORIGINALS_DIR=/tmp/originals`.
