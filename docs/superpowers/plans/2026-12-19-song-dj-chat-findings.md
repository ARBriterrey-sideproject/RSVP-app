# Task 4 findings: song, DJ, chat, polls

Checked 2026-12-20 against the emulator suite (`demo-shorelines`) with `next dev`, mostly at 390px, using Playwright Chromium. No source changes, commits or deploys. Screenshots are in `.superpowers/sdd/2026-12-19-pre-wedding-master-plan/task-4-screens/`, prefixed `preview-`, `dj-` or `chat-`.

| Short name | Ref |
|---|---|
| preview | `origin/preview` 411cf13 (what is about to ship) |
| dj | `origin/feat/dj-lane-role` e44041d |
| chat | `origin/feat/chat-anon-keywords` 5ed2344 |

merge-base(preview, dj) and merge-base(preview, chat) are both b7e727d. preview is 56 commits ahead of that base.

## Pass / fail

C = Critical, I = Important (numbers refer to the defect list). "n/c" = not checked. "n/a" = not on that ref.

| Viewpoint | Surface | preview | dj | chat |
|---|---|---|---|---|
| Guest | `/today` song request, signed in and attending | PASS (request banner) | PASS (queue) | n/c |
| Guest | `/today` song area, signed out | FAIL (I3) | FAIL (I4) | n/c |
| Guest | Song search, request, upvote, repeat count | n/a | PASS | n/c |
| Guest | `/chat` group: newest message visible | FAIL (C2) | FAIL (C2) | FAIL (C2) |
| Guest | `/chat` send and server refusals | PASS | PASS | PASS |
| Guest | `/chat` concierge and staff reply | PASS, name leak (I1) | PASS, name leak (I1) | PASS, name leak (I1) |
| Guest | `/chat` cooldown | PASS | PASS | n/c |
| Guest | Anonymous posting, keyword animation, sign-out | n/a | n/a | PASS |
| Guest | `/polls` vote once, second vote refused, closed poll | PASS | PASS | n/c |
| Guest | `/today` poll card, signed out | FAIL (I5) | FAIL (I5) | n/c |
| Guest | Session survives `/memories`, `/photos`, `/polls` | FAIL (C1) | FAIL (C1; `/polls` not reproduced) | FAIL (C1) |
| Guest | `/join` | n/a (404) | PASS | PASS |
| DJ | `/dashboard/dj` order, now playing, Stop, swipe, Undo (390, 834, 1180) | n/a | PASS | n/c |
| DJ | Sees only Song requests; `rsvps`/`memories` return 403 | n/a | PASS | n/a |
| Guest | Opening `/dashboard/dj` | n/a | PASS (no access) | n/c |
| Couple/admin | `SongRequestsPanel` | PASS | PASS, cutoff caveat (I6) | n/c |
| Couple/admin | `LiveChatPanel` reply and delete | PASS (also Hide), I1, I2 | PASS, I1 | PASS, I1, I2 |
| Couple | `PollsPanel` create and close | PASS | PASS | n/c |
| Couple/admin/coordinator | `StaffAccessPanel`: DJ role assignment | n/a | PASS | n/a |

Details behind the passes:

- **Song queue (dj):** iTunes search worked. A repeat request merged into one row with count 2. Upvote toggles. With iTunes blocked the guest sees "Search isn't available right now. You can still send it as typed." and the typed request works. There are no per-guest limits, and a verified guest with no RSVP can request (both deliberate on that branch).
- **Staff access (dj):** couple can assign `dj` and `coordinator`, admin can assign all four, coordinator sees no card and gets 403 from the API. Couple assigning `couple`/`admin`, or touching an admin, gets 403.
- **Chat (preview):** anonymous session can read but not post to the group (403 `verify_required`). Report, Hide and Delete worked. A burst of 6 gave 1×200 and 5×429. Over 500 characters and another guest's thread were refused.
- **Anonymous chat (chat):** other guests see "Anonymous", staff see the real name, a guest's direct read of `chatAnonAuthors` is 403, the couple's off switch works, and deleting a message also removes its author record.
- **Odia:** the guest screens checked were translated. Server error messages stay in English (M2). Odia dates rendering in English is the Playwright Chromium limitation in `CLAUDE.md`, not a defect.

## Critical

**C1. Opening `/memories`, `/photos` or `/polls` by full page load can sign a verified guest out.**
Affects: preview, dj, chat.
Reproduce: verify a phone, then type or reload `/memories?tier=f` (or `/photos`, `/polls`). The session is now a new anonymous user. On preview `/rsvp` then asks for the OTP again. In-app navigation from Today kept the session.
Observed: `/memories` and `/photos` every time on all three refs. `/polls` 4/4 on preview (one earlier run kept the session), 4/4 on chat, not reproduced on dj. The `/polls` code is the same shape on all three, so treat it as timing-dependent and affected everywhere.
Likely cause (code reading): `if (!auth.currentUser && !signInStarted) signInAnonymously(auth)` runs before Firebase has restored the stored session. preview's `ChatScreen` already waits for `onAuthStateChanged` first.
Lines: preview `polls/PollsScreen.tsx:154`, `memories/MemoriesComposer.tsx:45`, `photos/PhotoUploadScreen.tsx:81`; dj `:150`, `:45`, `:58`; chat `:152`, `:45`, `:58` (all under `shorelines/src/components/`).
Data is not lost, since verifying the same number returns the same reply.

**C2. The newest chat message is hidden behind the fixed composer.**
Affects: preview, dj, chat.
Reproduce: fill the group room until it scrolls, then scroll to the bottom at 390×844 or 360×640.
On preview at 390×844 the newest bubble is at y 716–736 and the composer covers 702–768. On chat the anonymous switch makes the composer taller (107px, about 43px of the bubble hidden).
The list's `paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24` does not include the composer's height. `shorelines/src/components/chat/ChatScreen.tsx`: preview `:228`, `:351`; dj `:156`, `:233`; chat `:241`, `:375`.
Screenshots: `preview-guest-en-chat-group-overflow.png`, `chat-guest-en-group-anon-scrolled-bottom.png`.

## Important

**I1. Guests see a staff member's email address as their chat name.** preview, dj, chat.
Reproduce: reply in a concierge thread from an email/password account with no display name. The guest sees `couple@test.local · coordinator`. The badge says "coordinator" even for the couple.
`shorelines/src/components/dashboard/LiveChatPanel.tsx`: preview `:46-48`, dj `:39-41`, chat `:61-63`. Badge text: `messages/en.json` `staffBadge`.

**I2. A staff account with no display name and no RSVP cannot post in the group room.** preview and chat observed; dj by code only.
Reproduce: sign in as such an account, open `/chat`, send. preview shows "That message couldn't be sent"; chat shows the raw "name must be a string". The dashboard panel has no group composer, so there is no other way to post there.
The client sends no name and the server requires one from staff: preview `functions/src/index.ts:1720-1721` with `ChatScreen.tsx:151`; dj and chat `functions/src/index.ts:1672-1673`.

**I3. Signed-out guest gets a dead-end song request.** preview only.
Reproduce: signed out, open `/today` in the Sangeet window, submit a song. It returns 401 and shows the English "Sign in before requesting a song." with no sign-in link, also in Odia. An anonymous or no-RSVP guest gets "You're not attending that event."
`components/today/TodayScreen.tsx` `SongRequestBanner` (about `:195-300`, rendered `:706-714`).

**I4. Signed-out guest is told the queue is empty when it is not.** dj only (chat n/c).
Reproduce: add three songs, open `/today` signed out. It says "No songs yet. Be the first."
The permission error is swallowed as an empty list: `components/today/SongQueue.tsx:80-83`.

**I5. Signed-out guest never sees the poll card.** preview, dj.
Reproduce: with open polls, open `/today` signed out. No card, and a permission-denied error in the console. That card is the only in-app way to `/polls`.
preview `TodayScreen.tsx:510-518` with `firestore.rules:127`; dj `TodayScreen.tsx:376-384` with `firestore.rules:156`.

**I6. "Lift cutoff" stops helping once the event starts.** dj observed; preview by code only.
Reproduce: lift the Sangeet cutoff. At 18:15 the queue shows; at 19:00 it is gone, because it renders for the next event only and the Sangeet is now the current one.
dj `TodayScreen.tsx:562-578`; preview `:499-512`.

## Minor

- **M1.** Text typed while a message is sending is wiped: dj `ChatScreen.tsx:78`, chat `:151`. preview is fine.
- **M2.** Raw English server errors in all locales: chat composer (dj `ChatScreen.tsx:80`, chat `:160`), song forms (preview, dj).
- **M3.** dj: an anonymous-auth session can post to the group under any name, such as "Amruta · Staff" (staff colour is not spoofable). preview blocks this with the phone gate.
- **M4.** dj: "Flag" has no visible effect for guests, and Delete has no confirmation.
- **M5.** chat: staff see the "Post anonymously" switch and are refused when they use it. After the couple turns it off, the switch can reappear for up to 60s.
- **M6.** dj: the no-access screen for an anonymous session shows a blank identity.
- **M7.** Console `false for 'get' @ L…` page errors on phone-guest pages (preview, chat). Probably follows from C1; not proven.
- **M8.** `CLAUDE.md` says `overrideSongDeadline` is admin-only; on dj it is couple rank (`src/lib/auth/roles.ts:114`).

## Authorship and whether polls is complete

Commit counts by git author on each feature's own component and lib files (changes inside `TodayScreen` and `functions/src/index.ts` are not counted):

| Feature | preview | dj | chat |
|---|---|---|---|
| Polls | Andhan Rahul Buddhan 5 (to 2026-12-09) | Andhan 4 | Andhan 4, SattleBage3 1 |
| Chat | Andhan 8 (to 2026-12-09) | Andhan 5 | Andhan 5, SattleBage3 1 |
| Songs / DJ | Andhan 3 (to 2026-08-21) | Claude 10, Andhan 5, SattleBage3 2 | Claude 10, Andhan 4, SattleBage3 3 |

All start at Andhan's ad626be (2026-08-19). 5ed2344 is authored by SattleBage3 (2026-12-08).

**Polls works for basic use:** create, vote once, results, close, closed list. The panel has a Reopen button (not exercised). There is no edit or delete, so a typo in a poll can only be closed, not removed. Signed-out guests cannot discover it (I5), and C1 affects the `/polls` page itself. By code, a guest whose session was replaced could vote a second time, since votes are keyed by uid.

## D4: should `feat/chat-anon-keywords` ship for this wedding?

**Recommendation: no. Do not merge it.**

Dry runs with `git merge-tree --write-tree`:

| Merge | Conflicted files |
|---|---|
| chat into dj | 2: `functions/src/index.ts` (five hunks, each "keep both"), `package.json` (test scripts) |
| chat into preview | **19**, including `ChatScreen`, `LiveChatPanel`, `TodayScreen`, `functions/src/index.ts`, `firestore.indexes.json`, all four message files |
| dj into preview | 13, including `ChatScreen`, `TodayScreen`, `functions/src/index.ts`, all four message files |

- The easy chat-into-dj merge is misleading, because what ships is preview.
- chat predates preview's chat changes. Its server code has no phone-verification gate, no `chatOpen` kill switch and no profanity filter (none of these strings appear in its `functions/src/index.ts`). How anonymous posts work with those, and with Report and Hide, would have to be designed and tested.
- It fixes none of the Critical or Important defects, and the wedding is 8 days away.
- Its features did work on their own branch. If one piece is wanted, hand-port only the guest sign-out (`GuestSignOut.tsx`, two render sites, strings). preview has no guest sign-out.

Whoever merges dj into preview must keep preview's chat gates: dj lacks them too.

Fix C1, C2, I1, I2 and I3 on preview whatever is decided about the two branches.

## Not checked

- Production, real Firebase, App Check, real Android or iOS devices (including the on-screen keyboard over the chat composer).
- Hindi and Kannada.
- chat ref: song queue, DJ screen, poll voting and the song/poll panels.
- preview's two-reports auto-hide and `/live` remote-guest screens.
- Reopening a poll; whether the server accepts a song after the event starts with the cutoff lifted.
- Phone or Google staff sign-in.
