"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { inviteFromFragment } from "@/lib/photographerInvites";
import { claimPhotographerInvite } from "@/lib/firebase/photographerInvites";
import { StaffSignIn } from "./StaffSignIn";
import { DashboardGate } from "./DashboardGate";
import { useStaffAuth } from "./StaffAuthProvider";
import { ConnectCamera } from "./ConnectCamera";
import { action, secondary } from "./CameraControls";

const storageKey = "shorelines.cameraInvite";
function readInvite() {
  const fragment = window.location.hash;
  if (fragment.startsWith("#invite=")) {
    const token = inviteFromFragment(fragment);
    history.replaceState(history.state, "", location.pathname + location.search);
    try {
      if (token) localStorage.setItem(storageKey, token);
      else localStorage.removeItem(storageKey);
    } catch {
      /* Private browsing can disable storage. Keep the in-memory token. */
    }
    return token ?? "invalid";
  }
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}
function forget(token: string) {
  try {
    if (localStorage.getItem(storageKey) === token) localStorage.removeItem(storageKey);
  } catch {
    /* Storage unavailable. */
  }
}
const layout = "mx-auto max-w-lg space-y-4 px-6 py-16 font-sans text-driftwood";
export function CameraGate() {
  const { state } = useStaffAuth();
  const [token, setToken] = useState<string | null | undefined>();
  const [camera, setCamera] = useState("");
  const finish = useCallback((name: string) => {
    setCamera(name);
    setToken(null);
  }, []);
  const initialized = useRef(false);
  useEffect(() => {
    function load() {
      if (initialized.current && !location.hash.startsWith("#invite=")) return;
      initialized.current = true;
      const value = readInvite();
      queueMicrotask(() => setToken(value));
    }
    load();
    window.addEventListener("hashchange", load);
    return () => window.removeEventListener("hashchange", load);
  }, []);
  if (token === undefined || state.status === "loading")
    return (
      <main className={layout} role="status">
        One moment…
      </main>
    );
  if (state.status === "signed-out" || state.user.isAnonymous)
    return <StaffSignIn invited={!!token} />;
  if (state.status === "unverified") return <DashboardGate>{null}</DashboardGate>;
  if (token)
    return <Claim key={state.user.uid + token} user={state.user} token={token} finish={finish} />;
  if (state.status === "ready" && state.role !== "photographer")
    return (
      <main className={layout}>
        <p>This page is for photographers.</p>
        <a className={secondary} href="/dashboard">
          Back to dashboard
        </a>
      </main>
    );
  return (
    <DashboardGate>
      <ConnectCamera key={state.user.uid} initialCamera={camera} />
    </DashboardGate>
  );
}

function Claim({
  user,
  token,
  finish,
}: {
  user: User;
  token: string;
  finish: (camera: string) => void;
}) {
  const { refresh, signOut } = useStaffAuth();
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  const attempt = useRef<Promise<string> | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    // Both StrictMode effect subscriptions share one request, including the refresh.
    attempt.current ??= claimPhotographerInvite(token).then(async ({ camera }) => {
      forget(token);
      await user.getIdToken(true);
      await refresh();
      return camera;
    });
    attempt.current.then(
      (camera) => {
        if (current) finish(camera);
      },
      (e) => {
        if (!current) return;
        if (e instanceof FirebaseError && e.code === "functions/not-found") {
          forget(token);
          setInvalid(true);
        }
        setError(e instanceof Error ? e.message : "Could not check this invite. Try again.");
      },
    );
    return () => {
      current = false;
    };
  }, [finish, refresh, token, user, retry]);
  return (
    <main className={layout}>
      <p aria-live="polite">{error || "Checking your camera invite…"}</p>
      {error && (
        <div className="flex flex-wrap gap-3">
          {!invalid && (
            <button
              className={action}
              onClick={() => {
                attempt.current = null;
                setError("");
                setRetry((n) => n + 1);
              }}
            >
              Try again
            </button>
          )}
          <button
            className={secondary}
            onClick={async () => {
              if (invalid) finish("");
              await signOut();
            }}
          >
            Sign out and use another account
          </button>
          <a href="/dashboard" className={secondary}>
            Dashboard
          </a>
        </div>
      )}
    </main>
  );
}
