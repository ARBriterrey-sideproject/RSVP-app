/**
 * The one place a guest is signed in anonymously (/polls, /memories, /photos,
 * /chat).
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
 * A proven phone number, as opposed to merely a session: the same test as
 * RsvpFlow's. An anonymous session is not a verified guest.
 */
export function isVerified(user: User | null): boolean {
  return user !== null && !user.isAnonymous;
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
