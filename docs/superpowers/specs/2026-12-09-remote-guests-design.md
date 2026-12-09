# Remote guests: value for invitees who can't attend

Status: DRAFT for approval, 9 Dec 2026. Nothing here is built. Wedding is 28-30 Dec 2026 (19 days).

## Intent

Some invitees will reply "can't make it". Today they get "We'll miss you" and nothing after. The couple want them to still be part of the wedding, so the invitation reaches them as a gift and not only as an absence. Success: a declining relative feels included (sends a blessing, watches the ceremony, sees photos, hears from the couple), and the couple get a warm inbox rather than a moderation chore.

## Goals / non-goals / anti-goals

Goals: decline-screen blessing and updates opt-in; a ceremony-only live stream inside the app; a safe, open group chat; a partial gallery and a thank-you afterwards.

Non-goals: streaming the whole weekend ("not Big Boss"); polls for remote guests (impromptu, irrelevant to them); sending shagun or postal gifts (not asked for); WhatsApp API; voice/video blessings (text composer only, for now).

Anti-goals: a chat that embarrasses the couple; a stream that isn't clearly "the app's"; anything that breaks the on-site guests' live-day path.

## Decisions already made by the couple/user

1. Add the decline-screen blessing and "ask for updates".
2. Live stream = the **Wedding ceremony only**. Host: **YouTube**, unlisted (chosen on 9 Dec after being told YouTube cannot be restricted to our app: the player shows YouTube branding and anyone who extracts the video ID can open it on youtube.com. Accepted.)
3. Stream is open to **anyone with the invite link**.
4. Remote guests see **part** of the gallery.
5. **No polls** for remote guests.
6. Group chat open to remote guests, with a profanity filter and a basic moderator.
7. After the wedding: gallery and a thank-you from the couple.

## Constraints

- Build on `main` (b7e727d), not `wip/rsvp-flow-updates` (stale). Nothing is deployed or merged without explicit approval; a push to main ships to guests.
- Four languages (en/hi/kn/or) for every guest string. Couple-typed text (the thank-you) is a single language, like other overlay text.
- Runtime values go in `config/live`, written only by `updateWeddingLive` (rules deny direct writes). Gate: `editSchedule` (couple rank).
- Guests identify by verified phone; anonymous sessions must never count as "replied" or "verified" (`isVerified`).
- The gallery lives on the unmerged `feat/face-search` stack; which gallery ships is undecided (decision gate Thu 11 Dec).
- "Remote guest" is derived, not tagged: a reply where every `perEventAttendance` is false.

## Approaches considered (stream host)

| Option | In-app only? | Verdict |
|---|---|---|
| YouTube unlisted embed | No (branding, viewable on youtube.com) | **Chosen by user** |
| Cloudflare Stream | Yes (origin lock, signed URLs; live behaviour unverified) | Offered, declined |
| Mux / Vimeo | Likely | Not evaluated |

Mitigations for YouTube, my calls: store only the video ID (never render the URL); use the `youtube-nocookie.com` embed; minimal player controls; no outbound "open in YouTube" link of ours; unlisted. The ID is still readable from `config/live` by anyone who reads the document, which is accepted.

## Design

### Phase A: before 28 Dec, on main

**A1. Decline screen (`StepDone`, declined branch).**
- Replace the stale "nothing is final until {date}" copy (the deadline is gone) with a warm line.
- "Send them a blessing": opens the existing `/memories` composer (already open pre-wedding, one-way inbox to the couple).
- "Keep me posted": one toggle storing `wantsUpdates: boolean` on the reply via `submitRsvp` (validation added on the callable). The Replies panel shows it and can filter to those guests so the couple can paste them into a WhatsApp broadcast list. Copy states plainly that the verified number will be used. Default off.

**A2. Live stream.**
- `config/live.stream = { videoId: string, event: "wedding" }`, editable in a dashboard panel (couple rank). Validated server-side as an 11-character YouTube ID; the panel accepts a pasted URL and extracts the ID.
- New route `/live`, plus a landing button below RSVP: "Can't make it? We have a surprise" (wording is the Stage 2 plan's). Open to any visitor.
- States: no ID set -> "Details coming soon"; before the Wedding window -> countdown to its start (merged overlay time, so a reschedule follows); during/after -> the embed. The same ID plays the recording afterwards.
- Offline: the page needs a network; show a clear message instead of a blank frame.

**A3. Chat for remote guests.**
- The Chat tab shows for remote guests on the same schedule as everyone else (only while `isWeddingLive`). My call: an open room for 19 days with nobody in it would be a worse first impression than none.
- Posting to the group room requires a verified phone (`!isAnonymous`). Reading needs a signed-in session. Staff exempt, as now.
- Server-side profanity filter in `sendChatMessage`: normalise case/leetspeak/spacing; English plus romanised Hindi/Odia/Kannada slurs and the native-script equivalents; reject with a friendly "please keep it kind" (not silent). Word list kept in one file the couple's coordinator can extend. Known limit: a word list will miss things; the moderator is the real control.
- Moderation: today `flagged` does not hide a message from guests; only delete does. Change so a flagged message is hidden from guests (still visible to staff with an "hidden" badge and Unhide). Add a guest "Report" action that sets a report count; two reports auto-hide pending review (my call). Add a `chatOpen` kill switch in `config/live` so the couple can pause the room instantly.
- Moderator: a named coordinator watches `LiveChatPanel` during the ceremony; needs a phone-sized view of that panel.
- Anonymous posting (on `feat/chat-anon-keywords`, unmerged) is out of scope and must not ship to remote guests.

**A4. Polls.** Hide the Polls tab for remote guests (derived from their reply). No server change; polls stay open to attendees.

### Phase B: after the 11 Dec gallery decision

**B1. Remote gallery.** Remote guests see only starred/"highlights" photos approved by staff: no downloads, no face search. Needs the gallery branch merged and a "highlights" read path.

**B2. Thank-you.** `config/live.thankYou = { text, videoId? }`, shown on `/today` after the wedding ends to everyone who replied. Retention of the gallery follows the 3-month base (~30 Mar 2027).

## Rollout and testing

- Rehearse the stream at the venue with the real connection (5+ Mbps upload, backup hotspot). Venue photo relay and stream must not share one uplink.
- Real-device test on one Android and one iOS phone: decline flow, `/live`, chat post/report/hide.
- Hostile tests: anonymous session posting to chat is refused; a flagged message is not returned to a guest; a coordinator cannot set the stream (couple rank).

## Left to the builder

Exact copy in four languages (en first, translations reviewed by the couple); layout of the `/live` page and the landing button; list contents for the profanity filter; whether `wantsUpdates` is exported as CSV or only filtered.

## Open items for the couple

- Who is the named chat moderator during the ceremony?
- Who runs the stream (videographer vs us with OBS)?
- Is the "Keep me posted" list used for WhatsApp, and who sends?
