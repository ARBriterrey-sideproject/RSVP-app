/**
 * Where a guest is signed in anonymously (/polls, /memories, /photos, /chat,
 * /join, the song queue, face search; RsvpFlow does the same itself).
 *
 * `auth.currentUser` is null on every full page load until Firebase has read the
 * stored session back, so testing it replaced a verified guest with an
 * anonymous one. The first `onAuthStateChanged` callback is the earliest point
 * at which "no user" is actually known.
 */

import {
  onAuthStateChanged,
  signInAnonymously,
  type Auth,
  type User,
} from "firebase/auth";

// Module-level: Strict Mode's double mount, or two components mounted at once,
// must share one sign-in.
let signingIn = false;

/**
 * Whether this browser holds a guest session of any kind, anonymous included.
 * Guests no longer sign in (owner's call, 29 Dec 2026), so every guest feature
 * — RSVP, voting, songs, chat, face search — accepts an anonymous session.
 */
export function hasGuestSession(user: User | null): user is User {
  return user !== null;
}

/** Subscribes to auth state, starting an anonymous session if there is none. */
export function watchGuestSession(
  auth: Auth,
  onUser: (user: User | null) => void
): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user && !signingIn) {
      signingIn = true;
      signInAnonymously(auth)
        // Flaky venue network: the next screen to mount tries again.
        .catch(() => {})
        .finally(() => {
          signingIn = false;
        });
    }
    onUser(user);
  });
}
