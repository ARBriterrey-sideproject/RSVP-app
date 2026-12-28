"use client";

/**
 * The guest's hearts, toggled optimistically: the heart fills the moment it's
 * tapped and the write follows. Firestore's own latency compensation shows a
 * local write in the snapshot straight away, so the override below only
 * covers the instant before that, and a refused write (the photo was hidden a
 * moment ago) rolls back by itself when the snapshot does.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { setFavourite, subscribeFavourites } from "@/lib/firebase/galleryExtras";

export interface Favourites {
  /** The guest's hearted photo ids, including ones whose photo is now hidden. */
  ids: Set<string>;
  isFavourite: (photoId: string) => boolean;
  toggle: (photoId: string) => void;
}

const EMPTY = new Set<string>();

export function useFavourites(uid: string | null): Favourites {
  const [stored, setStored] = useState<{ uid: string; ids: Set<string> } | null>(null);
  const [overrides, setOverrides] = useState<Map<string, boolean>>(new Map());

  useEffect(() => {
    if (!uid) return;
    return subscribeFavourites(
      uid,
      (ids) => setStored({ uid, ids }),
      () => setStored({ uid, ids: new Set() })
    );
  }, [uid]);

  // A snapshot belonging to an earlier uid (anonymous, then verified) is not
  // this guest's.
  const base = stored && stored.uid === uid ? stored.ids : EMPTY;

  const isFavourite = useCallback(
    (photoId: string) => overrides.get(photoId) ?? base.has(photoId),
    [overrides, base]
  );

  const toggle = useCallback(
    (photoId: string) => {
      if (!uid) return;
      const next = !(overrides.get(photoId) ?? base.has(photoId));
      setOverrides((current) => new Map(current).set(photoId, next));
      setFavourite(uid, photoId, next)
        .catch(() => {})
        .finally(() =>
          setOverrides((current) => {
            const copy = new Map(current);
            copy.delete(photoId);
            return copy;
          })
        );
    },
    [uid, overrides, base]
  );

  const ids = useMemo(() => {
    const merged = new Set(base);
    for (const [photoId, on] of overrides) {
      if (on) merged.add(photoId);
      else merged.delete(photoId);
    }
    return merged;
  }, [base, overrides]);

  return { ids, isFavourite, toggle };
}
