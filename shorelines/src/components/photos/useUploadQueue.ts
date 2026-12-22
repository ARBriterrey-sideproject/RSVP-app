"use client";

/**
 * The upload queue behind the Photos screen — built for beach signal.
 *
 * One file at a time, so progress reads honestly and a weak connection isn't
 * split six ways. A failed file goes back in the queue on its own with a
 * growing wait (2s, 8s, 30s); after that it stops and offers a Retry button,
 * since a file that has failed four times is usually not going to succeed by
 * itself. While the browser reports offline, nothing starts; the queue resumes
 * on the `online` event.
 *
 * The queue lives in memory: closing the page loses whatever hasn't sent,
 * which is why the screen asks guests to keep it open and why a
 * `beforeunload` prompt is raised while anything is pending. Persisting it in
 * IndexedDB is a follow-up (plan §6).
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { imageContentType, MAX_GALLERY_BYTES, uploadGalleryPhoto } from "@/lib/firebase/gallery";
import { logGalleryEvent } from "@/lib/firebase/galleryExtras";

export type QueueStatus = "queued" | "uploading" | "waiting" | "done" | "failed";

export type QueueRefusal = "not-an-image" | "too-large";

export interface QueueItem {
  key: string;
  file: File;
  /** An object URL for a preview, or null where the browser can't show the type. */
  preview: string | null;
  status: QueueStatus;
  fraction: number;
  attempts: number;
  /** Set when the file was refused before any upload was tried. */
  refusal: QueueRefusal | null;
  retryAt: number;
}

const BACKOFF_MS = [2_000, 8_000, 30_000];
const PREVIEWABLE = /^image\/(jpeg|png|webp|gif)$/;

let keySeq = 0;

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export function useUploadQueue(ownerUid: string | null) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true
  );
  const [tick, setTick] = useState(0);
  const running = useRef(false);
  /** Every preview URL handed out, so unmount can revoke them all. */
  const previews = useRef(new Set<string>());

  const pending = items.some((item) =>
    ["queued", "uploading", "waiting"].includes(item.status)
  );

  useEffect(() => {
    if (!pending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Required by some browsers to show the prompt at all.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  // Revoke previews when the screen goes away.
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const add = useCallback((files: FileList | File[]) => {
    const next: QueueItem[] = Array.from(files).map((file) => {
      const type = imageContentType(file);
      const refusal: QueueRefusal | null = !type
        ? "not-an-image"
        : file.size >= MAX_GALLERY_BYTES
          ? "too-large"
          : null;
      const preview = type && PREVIEWABLE.test(type) ? URL.createObjectURL(file) : null;
      if (preview) previews.current.add(preview);
      return {
        key: `q${++keySeq}`,
        file,
        preview,
        status: refusal ? "failed" : "queued",
        fraction: 0,
        attempts: 0,
        refusal,
        retryAt: 0,
      };
    });
    setItems((current) => [...current, ...next]);
  }, []);

  const retryFailed = useCallback(() => {
    setItems((current) =>
      current.map((item) =>
        item.status === "failed" && !item.refusal
          ? { ...item, status: "queued", attempts: 0, retryAt: 0, fraction: 0 }
          : item
      )
    );
  }, []);

  const clearFinished = useCallback(() => {
    setItems((current) =>
      current.filter((item) => {
        const finished = item.status === "done" || item.refusal !== null;
        if (finished && item.preview && previews.current.delete(item.preview)) {
          URL.revokeObjectURL(item.preview);
        }
        return !finished;
      })
    );
  }, []);

  // Wake up when the earliest backoff expires.
  useEffect(() => {
    const waits = items
      .filter((item) => item.status === "waiting")
      .map((item) => item.retryAt - Date.now());
    if (waits.length === 0) return;
    const timer = window.setTimeout(
      () => {
        setItems((current) =>
          current.map((item) =>
            item.status === "waiting" && item.retryAt <= Date.now()
              ? { ...item, status: "queued" }
              : item
          )
        );
        setTick((n) => n + 1);
      },
      Math.max(0, Math.min(...waits))
    );
    return () => window.clearTimeout(timer);
  }, [items]);

  // The worker: start the next queued file when nothing is in flight.
  useEffect(() => {
    if (running.current || !ownerUid || !online) return;
    const next = items.find((item) => item.status === "queued");
    if (!next) return;

    running.current = true;
    const patch = (changes: Partial<QueueItem>) =>
      setItems((current) =>
        current.map((item) => (item.key === next.key ? { ...item, ...changes } : item))
      );
    patch({ status: "uploading", fraction: 0 });

    uploadGalleryPhoto(ownerUid, next.file, (fraction) => patch({ fraction }))
      .then((photoId) => {
        patch({ status: "done", fraction: 1 });
        logGalleryEvent("upload", { photoId });
      })
      .catch(() => {
        const attempts = next.attempts + 1;
        const wait = BACKOFF_MS[attempts - 1];
        patch(
          wait === undefined
            ? { status: "failed", attempts }
            : { status: "waiting", attempts, retryAt: Date.now() + wait }
        );
      })
      .finally(() => {
        running.current = false;
        setTick((n) => n + 1);
      });
  }, [items, ownerUid, online, tick]);

  const counts = {
    total: items.length,
    done: items.filter((item) => item.status === "done").length,
    failed: items.filter((item) => item.status === "failed" && !item.refusal).length,
  };

  return { items, add, retryFailed, clearFinished, online, pending, counts };
}
