"use client";

import { useEffect, useState } from "react";
import { cameraSlug } from "@/lib/photographerInvites";
import {
  createPhotographerInvite,
  listPhotographerInvites,
  revokePhotographerInvite,
  type InviteSummary,
} from "@/lib/firebase/photographerInvites";
import { action, secondary, CopyButton } from "./CameraControls";

export function PhotographerInvitesPanel() {
  const [camera, setCamera] = useState("");
  const [created, setCreated] = useState<{ url: string; camera: string; inviteId: string } | null>(
    null,
  );
  const [list, setList] = useState<InviteSummary[]>([]);
  const [active, setActive] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    const { invites, activeCameras } = await listPhotographerInvites();
    setList(invites);
    setActive(activeCameras);
  }
  useEffect(() => {
    const timer = window.setTimeout(() => void load().catch((e) => setError(e.message)), 0);
    return () => window.clearTimeout(timer);
  }, []);
  async function change(id?: string) {
    setBusy(true);
    setError("");
    try {
      if (id) {
        await revokePhotographerInvite(id);
        if (created?.inviteId === id) setCreated(null);
      } else {
        const link = await createPhotographerInvite(camera);
        setCreated({
          camera,
          inviteId: link.inviteId,
          url: window.location.origin + "/dashboard/camera#invite=" + link.token,
        });
        setCamera("");
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }
  const name = camera || created?.camera;
  const duplicate =
    active.includes(name ?? "") ||
    list.some(
      (i) =>
        i.camera === name && i.state === "open" && (camera || i.inviteId !== created?.inviteId),
    );
  return (
    <div className="mt-4 space-y-4 font-sans text-sm text-driftwood">
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (camera && !busy) void change();
        }}
      >
        <label className="block font-medium">
          Camera name
          <input
            className="mt-1 block min-h-11 w-full rounded-card bg-white px-3 ring-1 ring-hairline focus-visible:outline-coral"
            value={camera}
            onChange={(e) => setCamera(cameraSlug(e.target.value))}
            disabled={busy}
            placeholder="anil"
            required
          />
        </label>
        <p>This name goes on every photo they send. Use a different name for each photographer.</p>
        {duplicate && (
          <p role="status" className="text-coral-ink">
            {name} already has an active key or open invite. People with this name can review the
            same photos.
          </p>
        )}
        <button className={action} disabled={!camera || busy}>
          Create invite
        </button>
      </form>
      {error && (
        <p role="alert" className="text-coral-ink">
          {error}
        </p>
      )}
      {created && (
        <div key={created.inviteId} className="space-y-3 rounded-card bg-white p-4">
          <p role="status">
            Private link for <strong>{created.camera}</strong>. Copy it now. It won&apos;t be shown
            again.
          </p>
          <code className="block select-all break-all text-xs">{created.url}</code>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={created.url} label="Copy link" />
            <CopyButton
              label="Copy message"
              value={
                "Please open this private link on the laptop you’ll bring to the wedding to connect your camera. It works once and lasts 7 days. " +
                created.url
              }
            />
          </div>
        </div>
      )}
      <ul>
        {list.map((i) => (
          <li
            key={i.inviteId}
            className="flex items-center justify-between gap-2 border-t border-hairline py-3"
          >
            <div className="min-w-0 break-words">
              <strong>{i.camera}</strong> · {i.state}
              <p className="text-xs text-driftwood-soft">
                {i.claimedByIdentity}
                {i.state === "open" && "Expires " + new Date(i.expiresAt).toLocaleString()}
              </p>
            </div>
            {i.state === "open" && (
              <button className={secondary} disabled={busy} onClick={() => void change(i.inviteId)}>
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xs">To remove a photographer after they claim a link, use Staff access.</p>
    </div>
  );
}
