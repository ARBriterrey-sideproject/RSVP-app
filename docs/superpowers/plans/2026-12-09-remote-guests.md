# Remote Guests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give invitees who can't attend a decline screen with a blessing link and an updates opt-in, an in-app ceremony livestream, and a moderated chat, before 28 Dec; then a highlights gallery and a thank-you after the wedding.

**Architecture:** Two new runtime fields in `config/live` (`stream`, `chatOpen`) flow through the existing path: `updateWeddingLive` → `getWeddingLive` whitelist → `live.ts` → screens. The stream is an unlisted YouTube `youtube-nocookie.com` embed rendered only inside `/live`. Chat moderation is server-side: a word-filter and verified-phone check in `sendChatMessage`, a `hidden` flag on messages that the rules and the guest query both honour, and a `reportChatMessage` callable. "Remote guest" is derived from a reply whose `perEventAttendance` values are all false; nothing new is stored for it.

**Tech Stack:** Next.js 16, React 19, next-intl (en/hi/kn/or), Firebase Functions v2 (`asia-south1`), Firestore rules, vitest (rules + functions), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-remote-guests-design.md`

## Global Constraints

- Livestream = the Wedding event only; same YouTube ID is reused for the recording. Embed host is `https://www.youtube-nocookie.com/embed/<id>`.
- `stream` is `{ videoId: string (11 chars, [A-Za-z0-9_-]), event: "wedding" }`; setting it needs couple rank (a coordinator is refused).
- No polls for remote guests. Chat posting to the group room needs a verified (non-anonymous) phone session.
- Flagged/hidden messages are never returned to guests; staff see them with a "Hidden" badge and an Unhide action. Two distinct guest reports auto-hide a message.
- `chatOpen` kill switch lives in `config/live`; default open when absent.
- Every guest string exists in all four locales (`messages/{en,hi,kn,or}.json`); restart `next dev` after editing `messages/`. The dashboard is English-only.
- Callables: `onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, ...)`. Role ranks are duplicated in `roles.ts`, `functions/src/index.ts` and both rules files; don't add a capability without checking all.
- New `config/live` fields must be added to the `getWeddingLive` whitelist **and** parsed in `src/lib/wedding/live.ts`, or guests never see them. `config/live` is written only by `updateWeddingLive`; replace new fields whole (no dotted keys, no empty-map leaves).
- Cloud Functions must be rebuilt (`cd functions && npm run build`) before the emulator sees a change.
- **No deploy, no merge to `preview`/`production` without the user's explicit approval.** Order when approved: feature branch → `preview` → `production`; deploy functions + rules first (`firebase deploy --only functions,firestore:rules,firestore:indexes --project prod`), then merge.

## Review Focus

- Anonymous session (from `/polls`, `/memories`, `/photos`) opens `/chat`: must see read-only chat with a "verify to join" prompt, never a send box that errors.
- Message hidden while a guest has chat open: it must disappear from their live listener without a reload.
- Pasted stream input that isn't a YouTube link (empty, a playlist, a `youtu.be/ID?t=30`, a bare 11-char ID, garbage): accepted forms extract the ID; garbage shows an error and saves nothing.
- Stream configured but the event hasn't started: countdown, not a blank player; ID cleared: "stream not set up yet" state.
- Leetspeak/spaced/native-script abuse ("f u c k", "ch0d", Devanagari equivalents) is blocked, while innocent words containing a bad substring (the Scunthorpe problem: "class", "assassin", "Gopalpur") are allowed.
- A guest who toggles `wantsUpdates` then later edits/withdraws their reply: the flag is kept/cleared consistently, and an attending guest never gets "keep me posted" shown.

---

### Task 1: `config/live` carries `stream` and `chatOpen`

**Files:**
- Modify: `shorelines/functions/src/index.ts` (`updateWeddingLive` ~1922, `getWeddingLive` ~2141)
- Modify: `shorelines/src/lib/firebase/liveConfig.ts` (`LiveConfigUpdate`)
- Modify: `shorelines/src/lib/wedding/live.ts`, `shorelines/src/content/schema.ts` (types only)
- Test: `shorelines/tests/functions/callables.test.ts`

**Interfaces:**
- Produces: `LiveConfig.stream?: { videoId: string; event: "wedding" } | null`, `LiveConfig.chatOpen: boolean` (parsed default `true`); `LiveConfigUpdate.stream?: { videoId: string } | null` (null clears) and `LiveConfigUpdate.chatOpen?: boolean`.
- `parseLiveConfig` in `live.ts` must return both fields; consumers in Tasks 3, 6, 7 read them via the existing live-config reader (`getLiveConfig({ fresh? })`; find its actual name in `live.ts`).

- [ ] **Step 1: Write failing tests** in `callables.test.ts`, `describe("updateWeddingLive stream/chatOpen")`:
  - couple-token call `{ stream: { videoId: "dQw4w9WgXcQ" } }` → 200, doc `config/live` has `stream.videoId === "dQw4w9WgXcQ"` and `stream.event === "wedding"`.
  - same call with a coordinator token → `PERMISSION_DENIED`.
  - `videoId: "short"` and `"has space!!!"` → `INVALID_ARGUMENT`.
  - `{ stream: null }` removes the field (use `FieldValue.delete()`, so the doc no longer has `stream`).
  - `{ chatOpen: false }` by couple → stored; by coordinator → `PERMISSION_DENIED`.
  - `GET getWeddingLive` response includes `stream` and `chatOpen` (the whitelist trap).
  Seed users with `forgedToken(uid, { role: ... })` and the same helpers the neighbouring `updateWeddingLive` tests use.
- [ ] **Step 2: Run** `cd shorelines && npm run test:emulators` filtered to the new describe (`npx vitest run tests/functions -t "stream/chatOpen"` inside `firebase emulators:exec`). Expected: FAIL.
- [ ] **Step 3: Implement** in `updateWeddingLive`: destructure `stream`, `chatOpen`; add `touchesStream`/`touchesChatOpen` to the "at least one field" assertion; both require couple rank; validate `videoId` with `/^[A-Za-z0-9_-]{11}$/`; write `stream: { videoId, event: "wedding" }` or `FieldValue.delete()`; `chatOpen` boolean only. Add both to the `getWeddingLive` whitelist. Extend `parseLiveConfig` and the TS types.
- [ ] **Step 4: Rebuild functions and rerun** the tests. Expected: PASS; existing `updateWeddingLive` tests still pass.
- [ ] **Step 5: Commit** `feat(live): stream and chatOpen in config/live`

### Task 2: Dashboard "Livestream" panel

**Files:**
- Create: `shorelines/src/lib/wedding/youtube.ts`, `shorelines/src/components/dashboard/LivestreamPanel.tsx`
- Modify: dashboard panel registry (find where `SchedulePanel` is mounted), `shorelines/src/lib/auth/roles.ts` (new capability `manageStream` = couple rank)
- Test: `shorelines/tests/unit/youtube.test.ts` (add a vitest include for `tests/unit` in the vitest config if none exists)

**Interfaces:**
- Produces: `parseYouTubeId(input: string): string | null`; `can(role, "manageStream")`.
- Consumes: `LiveConfigUpdate.stream` and `chatOpen` from Task 1 via the existing `liveConfig.ts` wrapper.

- [ ] **Step 1: Write failing tests** for `parseYouTubeId`: returns `"dQw4w9WgXcQ"` for `https://www.youtube.com/watch?v=dQw4w9WgXcQ`, `https://youtu.be/dQw4w9WgXcQ?t=30`, `https://www.youtube.com/live/dQw4w9WgXcQ`, `https://youtube.com/embed/dQw4w9WgXcQ`, and bare `dQw4w9WgXcQ`; returns `null` for `""`, `"hello"`, `https://example.com/watch?v=dQw4w9WgXcQ`, and a playlist-only URL.
- [ ] **Step 2: Run** `npx vitest run tests/unit/youtube.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `parseYouTubeId` (hosts youtube.com/www/m, youtu.be, youtube-nocookie.com only). Build `LivestreamPanel`: paste input → shows extracted ID and a preview link, Save / Clear buttons, a "Chat open" toggle (Task 1's `chatOpen`), disabled with an explanation for roles below couple. Panel reads with `{ fresh: true }`.
- [ ] **Step 4: Run** unit test (PASS), then `npm run lint` and a manual check on the dashboard against the emulators with a couple account.
- [ ] **Step 5: Commit** `feat(dashboard): livestream panel`

### Task 3: `/live` page and landing entry

**Files:**
- Create: `shorelines/src/app/live/page.tsx`, `shorelines/src/components/live/LiveScreen.tsx`
- Modify: `shorelines/src/components/invite/InviteCta.tsx` (secondary link), `shorelines/src/components/today/UpcomingScreen.tsx` and `TodayScreen.tsx` (a "Watch the ceremony" card), `messages/{en,hi,kn,or}.json` (`live.*`)
- Test: `shorelines/tests/e2e/live.spec.ts`

**Interfaces:**
- Consumes: `LiveConfig.stream`, the Wedding event's start/end from `EVENTS` (post-overlay).
- Produces: `LiveScreen({ videoId, startsAt, endsAt }: { videoId: string | null; startsAt: string; endsAt: string })` with three states: no ID → "not set up yet"; before `startsAt` → countdown; otherwise the iframe. Iframe: `src=https://www.youtube-nocookie.com/embed/${videoId}?rel=0&modestbranding=1`, `allow="autoplay; encrypted-media; picture-in-picture; fullscreen"`, `referrerPolicy="strict-origin-when-cross-origin"`, `title` localized. Page is a server component reading live config (revalidate 60), no auth required.

- [ ] **Step 1: Write e2e** `live.spec.ts`: with no stream set the page shows the "not set up" text and no `iframe`; after seeding `config/live.stream` via the Admin SDK helper (see `helpers.ts`) and `?asOf=` after the wedding start, an `iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]` exists; with `asOf` before start, a countdown shows and no iframe.
- [ ] **Step 2: Run** `npm run test:e2e -- live.spec.ts`. Expected: FAIL (404).
- [ ] **Step 3: Implement** page and `LiveScreen`; reuse the existing `?asOf=` plumbing the other routes use; add the link below the RSVP button on the landing and a card on Today/Upcoming; add `live.*` strings in all four locales.
- [ ] **Step 4: Run** e2e. Expected: PASS. Restart dev server after locale edits.
- [ ] **Step 5: Commit** `feat(live): /live page with ceremony embed`

### Task 4: Decline screen — blessing link and `wantsUpdates`

**Files:**
- Modify: `shorelines/functions/src/index.ts` (`submitRsvp` ~515), `shorelines/src/lib/firebase/rsvps.ts` (`RsvpRecord.wantsUpdates`), `shorelines/src/components/rsvp/steps/StepDone.tsx`, `shorelines/src/components/dashboard/RepliesPanel.tsx`, `messages/*.json`
- Test: `shorelines/tests/functions/callables.test.ts`, `shorelines/tests/e2e/rsvp.spec.ts`

**Interfaces:**
- Produces: payload field `wantsUpdates?: boolean`; stored `rsvps.wantsUpdates: boolean` (default `false`). Server stores it only when the reply has no attendance; an attending reply always stores `false`. The `invites/{shareCode}` mirror does not carry it.
- Consumes: `declined` prop in `StepDone`; `/memories` link.

- [ ] **Step 1: Write failing tests**: callable — declined reply with `wantsUpdates: true` stores `true`; attending reply with `wantsUpdates: true` stores `false`; omitted → `false`; mirror doc has no `wantsUpdates`. E2E — decline path shows a "Send a blessing" link to `/memories` and a "Keep me posted" checkbox; ticking it and re-opening shows it ticked; the decline copy contains no raw `{date}` token.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement** server field handling inside the existing transaction `base` object; add the checkbox (calls the same submit path, no new callable) and blessing link to the decline branch of `StepDone`; remove the stale `{date}` from the decline strings in all four locales (it is a leftover — the RSVP deadline was withdrawn); add a "Wants updates" column and filter to `RepliesPanel` with a copy-numbers action gated on `viewContactDetails`.
- [ ] **Step 4: Run** tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(rsvp): decline screen with blessing link and updates opt-in`

### Task 5: Remote-guest helper; hide Polls

**Files:**
- Create: `shorelines/src/lib/guest/remote.ts`
- Modify: wherever `/polls` is linked or tabbed (`grep -rn "polls" shorelines/src/components`), `shorelines/src/app/polls/page.tsx`
- Test: `shorelines/tests/unit/remote.test.ts`

**Interfaces:**
- Produces: `isRemoteGuest(g: Pick<GuestRsvp, "loaded" | "perEventAttendance">): boolean` — `true` only when `loaded`, the map is non-empty-or-present as a reply, and every value is `false`; `false` while not loaded or when there is no reply (an unreplied visitor is not "remote").
- Consumes: `useGuestRsvp()` from `src/components/today/useGuestRsvp.ts`.

- [ ] **Step 1: Write failing tests**: all-false → true; one true → false; not loaded → false; no reply → false.
- [ ] **Step 2: Run** `npx vitest run tests/unit/remote.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** helper; hide every polls entry point for remote guests; `/polls` itself shows a friendly "polls are for guests at the wedding" note instead of the vote UI.
- [ ] **Step 4: Run** tests (PASS) and lint.
- [ ] **Step 5: Commit** `feat(guest): remote-guest helper and polls hiding`

### Task 6: Chat server — filter, verified phone, hidden flag, kill switch

**Files:**
- Create: `shorelines/functions/src/profanity.ts` (word lists + `isProfane(text: string): boolean`)
- Modify: `shorelines/functions/src/index.ts` (`sendChatMessage` ~1594, `moderateChatMessage` ~1666), `shorelines/firestore.rules` (chat ~170–200), `shorelines/firestore.indexes.json`
- Test: `shorelines/tests/functions/callables.test.ts`, `shorelines/tests/functions/profanity.test.ts`, `shorelines/tests/rules/firestore.test.ts`

**Interfaces:**
- Produces: `isProfane(text: string): boolean`. Messages are written with `hidden: false, reportedBy: []`. `moderateChatMessage` gains actions `"hide"` and `"unhide"` (staff coordinator+, set `hidden`). Rule: for group-room messages a non-staff read requires `resource.data.hidden == false`; staff read all. Guest client query (Task 8) adds `where("hidden","==",false)`; add the composite index (`hidden` asc, `createdAt` asc) on the `messages` collection group.
- Error contract: `sendChatMessage` throws `HttpsError("failed-precondition", "chat_closed")` when `chatOpen === false`; `"permission-denied"` with message `"verify_required"` for an anonymous caller on the group room; `"invalid-argument"` with message `"profanity"` when filtered. Staff are exempt from the filter and the verify check. DM concierge threads are exempt from `chatOpen` and the filter.

- [ ] **Step 1: Write failing tests.** `profanity.test.ts`: blocks plain English, `"f u c k"`, `"sh1t"`, `"FUCK"`, a romanised Hindi/Odia/Kannada term and a native-script one from the list; allows `"class"`, `"assassin"`, `"Gopalpur"`, `"Congratulations!"`, `"shubh vivah"`. Callable tests for each error code above, plus: couple token posts a filtered word successfully; hidden message doc created with `hidden: false`; `moderateChatMessage` `hide` by coordinator sets `hidden: true`, `unhide` clears. Rules tests: guest `get` of a hidden group message is denied, of a visible one allowed; a guest query without the `hidden == false` constraint is denied; staff may read both.
- [ ] **Step 2: Run** `npm run test:emulators`. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement.** `isProfane`: lowercase, map leetspeak (`0→o 1→i 3→e 4→a 5→s 7→t @→a $→s`), strip separators between single letters to catch spaced words, then match with word-boundary regexes on whole tokens (and the collapsed form only for the multi-letter-spaced case) so substrings inside innocent words pass; Indic lists matched on NFC-normalised text. Seed lists with the common terms in English plus romanised and native-script Hindi/Odia/Kannada; flag in the file header that the couple/moderator should review it. Wire checks in `sendChatMessage` in this order: auth → `chatOpen` → group-room verify → profanity → existing cooldown/length.
- [ ] **Step 4: Rebuild functions, rerun** all three suites. Expected: PASS, nothing else regresses.
- [ ] **Step 5: Commit** `feat(chat): profanity filter, verified-only posting, hide/unhide, kill switch`

### Task 7: `reportChatMessage` callable

**Files:**
- Modify: `shorelines/functions/src/index.ts`, `shorelines/src/lib/firebase/chat.ts`
- Test: `shorelines/tests/functions/callables.test.ts`

**Interfaces:**
- Produces: callable `reportChatMessage({ roomId: string; messageId: string })`; client wrapper `reportChatMessage(roomId: string, messageId: string): Promise<void>` in `chat.ts`. Requires a verified phone; refuses reporting your own message and DM rooms; a transaction adds the caller to `reportedBy` via `arrayUnion` and sets `hidden: true` when `reportedBy.length >= 2`. Reporting twice by one uid is a no-op (count stays 1).

- [ ] **Step 1: Write failing tests**: first report leaves `hidden: false`; second distinct reporter sets `hidden: true`; same uid twice stays at one report; anonymous caller refused; own message refused; unknown message → `NOT_FOUND`.
- [ ] **Step 2: Run** `npm run test:emulators`. Expected: FAIL.
- [ ] **Step 3: Implement** callable (same options as siblings) and the client wrapper.
- [ ] **Step 4: Rebuild, rerun.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): guest report action`

### Task 8: Chat UI — remote access, hidden filter, report, moderator

**Files:**
- Modify: `shorelines/src/lib/firebase/chat.ts` (`chatMessagesQuery`, `ChatMessage.hidden`), `shorelines/src/components/chat/ChatScreen.tsx`, `shorelines/src/app/chat/page.tsx`, `shorelines/src/components/dashboard/LiveChatPanel.tsx`, `shorelines/src/components/nav/BottomTabBar.tsx` callers, `messages/*.json`
- Test: `shorelines/tests/e2e/chat.spec.ts`

**Interfaces:**
- Consumes: `isVerified(user)`, `isRemoteGuest` (Task 5), `LiveConfig.chatOpen` (Task 1), error codes from Task 6, `reportChatMessage` (Task 7).
- Produces: `chatMessagesQuery(roomId, { staff }: { staff: boolean })` — guests add `where("hidden","==",false)`; staff don't.

- [ ] **Step 1: Write e2e**: anonymous session sees messages read-only and a "Verify your number to join" prompt instead of the composer; a verified guest sends a message; a message containing a blocked word shows the friendly localized refusal; "Report" on another guest's message is offered, and after the message is hidden by staff it disappears from the guest's open page; with `chatOpen=false` the composer is replaced by "Chat is paused".
- [ ] **Step 2: Run** `npm run test:e2e -- chat.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `/chat` remains live-window only; remote guests get the Chat tab and a "You're watching from afar" label. Map error codes to localized strings (never show raw codes). In `LiveChatPanel`, show a "Hidden" badge, Hide/Unhide buttons, and the report count for staff.
- [ ] **Step 4: Run** e2e. Expected: PASS. Run `npm run lint`.
- [ ] **Step 5: Commit** `feat(chat): remote-guest chat UI and moderation controls`

### Task 9: Real-device and rollout checklist (no code)

- [ ] Run `npm run test:emulators` and `npm run test:e2e`; expect all green.
- [ ] Hostile curl cases (`alg: none` token): anonymous uid posting to group chat → refused; coordinator calling `updateWeddingLive` with `stream` → refused; guest `getDoc` on a hidden message → denied.
- [ ] Test on a real Android and a real iPhone: embed plays inline, fullscreen works, Odia/Hindi strings render, chat composer not hidden by the keyboard.
- [ ] Stream rehearsal at the venue (outside this repo): 5+ Mbps upload, backup hotspot, separate from the photo-relay uplink.
- [ ] Ask the user for approval, then: deploy functions + rules + indexes first, merge to `preview`, check, merge `preview` → `production`.

---

## Phase B (after 28 Dec, gated on the 11 Dec gallery decision — outline only, to be expanded into its own plan)

- **B1 Remote highlights gallery:** a read-only gallery of couple-approved highlights for remote guests, built on `feat/face-search` / `feat/single-gallery`; needs a `highlight` flag on approved photos and a guest read path that never exposes unapproved ones.
- **B2 Thank-you:** `config/live.thankYou = { text, videoId? }` (same whitelist/parse/validate path as Task 1, couple rank), shown on `/today` after the wedding to everyone, with the recording embedded using the Task 3 component.
