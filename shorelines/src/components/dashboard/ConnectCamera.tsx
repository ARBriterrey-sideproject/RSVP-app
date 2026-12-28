"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { downloads } from "@/lib/photographerInvites";
import {
  getMyCameraSetup,
  createMyRelayKey,
  type CameraSetup,
} from "@/lib/firebase/photographerInvites";
import type { CreatedRelayKey } from "@/lib/firebase/relayKeys";
import { action, secondary, CopyButton } from "./CameraControls";
import { useVisiblePoll } from "./useVisiblePoll";
import { useStaffAuth } from "./StaffAuthProvider";

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 rounded-card bg-card p-5 ring-1 ring-hairline sm:p-7">
      <h2 className="font-display text-2xl leading-tight text-deeptide">{title}</h2>
      {children}
    </section>
  );
}

function SecretField({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-2 rounded-card bg-white p-4">
      <strong>{label}</strong>
      <code className="block select-all break-all text-sm">{value}</code>
      <CopyButton key={value} value={value} label={"Copy " + label.toLowerCase()} />
    </div>
  );
}

export function ConnectCamera({ initialCamera }: { initialCamera: string }) {
  const { signOut } = useStaffAuth();
  const [setup, setSetup] = useState<CameraSetup | null>(null);
  const [selected, setSelected] = useState(initialCamera);
  const [issued, setIssued] = useState<CreatedRelayKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [keyError, setKeyError] = useState("");
  const [suggested, setSuggested] = useState("");
  const generation = useRef(0);
  const check = useCallback(async () => {
    const id = ++generation.current;
    try {
      const result = await getMyCameraSetup();
      if (id === generation.current) {
        setSetup(result);
        setError("");
        setIssued((old) => (result.cameras.some((c) => c.key?.keyId === old?.keyId) ? old : null));
      }
    } catch (e) {
      if (id === generation.current)
        setError(e instanceof Error ? e.message : "Could not check the connection.");
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(check, 0);
    const ua = navigator.userAgent;
    const index = /Windows/i.test(ua) ? 0 : /Macintosh/i.test(ua) ? 1 : -1;
    if (index >= 0) queueMicrotask(() => setSuggested(downloads[index].name));
    return () => window.clearTimeout(timer);
  }, [check]);
  useVisiblePoll(check, !busy);
  const current = setup?.cameras.find((c) => c.camera === selected) ?? setup?.cameras[0];
  const key = current?.key;
  async function make() {
    if (!current || busy) return;
    if (key && !window.confirm("Make a new key? The old one stops working at once.")) return;
    setBusy(true);
    setKeyError("");
    generation.current++;
    try {
      const result = await createMyRelayKey(current.camera);
      setIssued(result);
      setSetup(
        (old) =>
          old && {
            ...old,
            cameras: old.cameras.map((c) =>
              c.camera === result.photographer
                ? {
                    ...c,
                    key: {
                      keyId: result.keyId,
                      createdAt: new Date().toISOString(),
                      lastUsedAt: null,
                    },
                  }
                : c,
            ),
          },
      );
      await check();
    } catch (e) {
      setKeyError(e instanceof Error ? e.message : "Could not make your key. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="mx-auto max-w-3xl space-y-5 px-4 py-10 font-sans text-[15px] leading-relaxed text-driftwood sm:px-8 sm:py-16">
      <div className="flex items-center justify-between">
        <a href="/dashboard" className="inline-flex min-h-11 items-center text-deeptide underline">
          Dashboard
        </a>
        <button className={secondary} onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
      <h1 className="font-display text-4xl leading-tight text-deeptide sm:text-5xl">
        Connect your camera
      </h1>
      {error && (
        <div role="alert" className="space-y-2 text-coral-ink">
          <p>{error}</p>
          <button className={secondary} onClick={() => void check()}>
            Retry
          </button>
        </div>
      )}
      {!setup && !error && <p role="status">Loading camera settings…</p>}
      {setup && !current && <p>Ask the organisers to add your camera.</p>}
      {setup && current && (
        <>
          {setup.cameras.length > 1 ? (
            <label className="block">
              Camera name
              <select
                className="ml-3 min-h-11 max-w-full rounded-card bg-card px-3 ring-1 ring-hairline"
                value={current.camera}
                disabled={busy}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setKeyError("");
                }}
              >
                {setup.cameras.map((c) => (
                  <option key={c.camera}>{c.camera}</option>
                ))}
              </select>
            </label>
          ) : (
            <p className="break-all">
              Camera name <strong>{current.camera}</strong>
            </p>
          )}
          <Step title="1. Download the relay">
            <p>
              Choose your laptop and unzip the file. On a Mac, check Apple menu → About This Mac for
              the chip. Your browser can only guess.
            </p>
            <div className="flex flex-wrap gap-3">
              {downloads.map((d) => (
                <a key={d.name} href={d.url} className={suggested === d.name ? action : secondary}>
                  {d.name}
                  {suggested === d.name ? " · Suggested" : ""}
                </a>
              ))}
            </div>
            <p>The program is unsigned. The first start can take up to a minute.</p>
            <details>
              <summary className="min-h-11 cursor-pointer py-2 font-medium text-deeptide">
                Windows first open
              </summary>
              Double-click <code>shorelines-relay.exe</code>. If you see “Windows protected your
              PC”, click <strong>More info → Run anyway</strong>.
            </details>
            <details>
              <summary className="min-h-11 cursor-pointer py-2 font-medium text-deeptide">
                Mac first open
              </summary>
              <p>
                Double-click <code>shorelines-relay</code>. When macOS refuses to open it, follow
                these steps.
              </p>
              <ul className="ml-5 list-disc space-y-2">
                <li>
                  macOS 15 or later. Open System Settings → Privacy &amp; Security. Scroll down to
                  Security and click <strong>Open Anyway</strong> within about an hour.
                </li>
                <li>
                  macOS 14 or earlier. Right-click the file → <strong>Open → Open</strong>.
                </li>
                <li>
                  On any version you can instead run this in Terminal in the unzipped folder.
                  <code className="block select-all break-words">
                    xattr -d com.apple.quarantine ./shorelines-relay
                  </code>
                </li>
              </ul>
              <p>It opens in a Terminal window.</p>
            </details>
            <p>
              Choose <strong>Allow</strong> for incoming connections. On Windows tick{" "}
              <strong>Private networks</strong> and mark your router’s Wi-Fi as private. Keep the
              lid open and stop the laptop sleeping.
            </p>
          </Step>
          <Step title="2. Set up the program">
            <p>
              Double-click to start setup on the first run. Paste the relay URL, then the relay key.
              Press Enter after each. The key stays hidden as you paste.
            </p>
            <SecretField label="Relay URL" value={setup.relayUrl} />
            {issued && issued.keyId === key?.keyId && (
              <>
                <p role="status">
                  Copy your key now. You can’t see it again after leaving this page.
                </p>
                <SecretField label="Camera key" value={issued.key} />
              </>
            )}
            {key && <p>Key made {new Date(key.createdAt).toLocaleString()}.</p>}
            <button className={action} disabled={busy} onClick={() => void make()}>
              {busy ? "Making key…" : key ? "Make a new key" : "Make my key"}
            </button>
            {keyError && (
              <p role="alert" className="text-coral-ink">
                {keyError}
              </p>
            )}
            <p>
              Check the name is <strong className="break-all">{current.camera}</strong>. If offline,
              enter that exact name when asked. Enter the number of camera bodies, then press Enter
              to keep FTP port 2121.
            </p>
            <p>
              <strong>Save each body’s password now.</strong> It appears once. Press Enter at the
              start menu and leave the program running.
            </p>
            <p>
              To replace a key, stop with Ctrl-C, reopen, type <strong>s</strong> then{" "}
              <strong>k</strong> at the prompts. Keep the URL and paste the new key. Press Enter at
              Choice to finish. Use <strong>s</strong> then <strong>r</strong> to reset a body’s
              password.
            </p>
            {setup.cameras.length > 1 && (
              <p>
                Each camera name needs its own data folder. Use a fresh <code>--data-dir</code> for
                another name. Keep the old folder intact.
              </p>
            )}
          </Step>
          <Step title="3. Point the camera at the laptop">
            <p>
              Join the same private router. In your camera’s FTP settings use the server address,
              port, user and password on the program’s screen. Use a separate user for each body.
              Leave the destination blank or enter /.
            </p>
            <p>
              Use FTP, passive mode on, auto-send on, full-size JPEG only and delete after upload
              off. Keep the card as backup. Match all camera clocks to India time.
            </p>
            <ul className="ml-5 list-disc space-y-2">
              <li>
                <strong>Sony and Canon.</strong> Check your model’s manual for FTP support and any
                required accessory. Use the settings above.
              </li>
              <li>
                <strong>Nikon.</strong> Network menu → Connect to FTP server. Make a profile and
                turn on Auto upload under Options. Test each body early.
              </li>
              <li>
                <strong>Fujifilm.</strong> Look for FTP in network/USB settings. Enable AUTO IMAGE
                TRANSFER ORDER and set SELECT FILE TYPE to JPEG only. Check if you need a file
                transmitter.
              </li>
            </ul>
          </Step>
          <Step title="4. Check it’s connected">
            <p aria-live="polite" className="font-medium text-deeptide">
              {key?.lastUsedAt
                ? "Last heard from " +
                  formatDistanceToNow(new Date(key.lastUsedAt), { addSuffix: true })
                : "Not heard from yet"}
            </p>
            <p>
              This shows when the laptop reached us with this key. To check the camera, take a test
              shot and look for it on the laptop.
            </p>
            <button className={secondary} disabled={busy} onClick={() => void check()}>
              Check again
            </button>
          </Step>
          <Step title="5. Review your photos">
            <a className={action} href="/dashboard/review">
              Open the review screen
            </a>
          </Step>
        </>
      )}
    </main>
  );
}
