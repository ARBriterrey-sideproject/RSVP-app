/**
 * THE SHAPE OF A WEDDING — core, not instance.
 *
 * Nothing in this file is a fact about anybody's wedding. It is the contract
 * that one `WeddingConfig` literal must satisfy, and it is the half of
 * `content/` that survives being extracted into a shared core package: every
 * couple's app compiles against these types and supplies its own literal.
 *
 * The rule that keeps the split honest: if a value would differ between two
 * couples, it belongs in the config literal, not here. If it would be identical
 * for every couple — a Tailwind class lookup, a validation table — it belongs
 * here.
 */

export type Tier = "full" | "wedding_only" | "reception_only";

/**
 * Event ids for THIS instance.
 *
 * A union rather than `string` because it buys real safety today — a typo in a
 * `perEventAttendance` key fails to compile. It is also the one type here that
 * is genuinely instance-shaped, and the first thing that has to generalise when
 * core is extracted: at that point this becomes `string`, and the ids get
 * validated against the config at runtime instead. Left as a union until then
 * rather than weakened early for a refactor that hasn't happened.
 */
export type EventId =
  | "engagement"
  | "mehendi"
  | "haldi"
  | "sangeet"
  | "wedding"
  | "reception";

/**
 * Each event's own colour, as a token name rather than a value.
 *
 * Deliberately an enum and not a hex string: Tailwind v4 scans source for whole
 * class names, so `border-${accent}` can never work. A config supplies the name
 * of a swatch the theme already defines; it cannot invent a colour. When a
 * couple wants a different palette, the *values* behind these names change in
 * the theme's `@theme` block — the names don't.
 */
export type EventAccent =
  | "warmgold"
  | "palm"
  | "coral"
  | "deeptide"
  | "clay";

/**
 * One named ritual inside a ceremony — "Saptapadi", and what a guest is
 * watching when it happens.
 *
 * A list rather than more named fields because the count genuinely varies by
 * ceremony: the wedding has four worth calling out and the Haldi has none.
 * Translated by index (`events.wedding.info.rituals.0.name`), which is safe
 * only because the list is fixed at build time — it is config, not runtime
 * data, so an index can't shift under a catalogue.
 */
export interface EventInfoRitual {
  name: string;
  body: string;
}

/**
 * WHAT THIS CEREMONY IS, for a guest who has never been to one.
 *
 * Optional on every event, and every field but the first four is optional
 * again, because the six ceremonies genuinely differ in how much a stranger
 * needs told: the Reception explains itself in two lines, the wedding needs
 * the muhurat, four rituals and a note about shoes.
 *
 * Fixed named fields rather than a `sections: {heading, body}[]` array, even
 * though an array would be shorter here. The headings are UI chrome that reads
 * identically for all six events ("What to wear" every time), so they belong
 * in the message catalogue where they're translated once — and a catalogue
 * can only key off a stable field name, not an array position whose meaning
 * changes per event.
 *
 * `emoji` is the one per-event glyph (💍 for the engagement, 🕉️ for the
 * wedding); the section glyphs are constants in the component, for the same
 * translate-once reason.
 */
export interface EventInfo {
  /** Leads the "what it is" heading. One glyph, chosen per event. */
  emoji: string;
  /**
   * ONE line for the home screen card. Deliberately drops both the leading
   * emoji and the event's own name — the card already renders both, and a
   * popover that opens to repeat its own trigger reads as a bug.
   */
  summary: string;
  /** The full "what it is" paragraph, for the schedule page. */
  about: string;
  /** What to wear. */
  dress: string;
  /** What to expect on the day. */
  expect: string;
  /** A practical warning — henna and jewellery, turmeric and good clothes. */
  tip?: string;
  /** Why the start time matters. Only the wedding has a muhurat. */
  timing?: string;
  /** Named moments worth watching for. */
  rituals?: EventInfoRitual[];
  /** Shoes, photography — things a guest can get wrong without meaning to. */
  etiquette?: string;
  /**
   * Path under `/public`, e.g. "/images/mehendi.jpg". OPTIONAL and currently
   * unset for every event: no per-event photographs exist yet. Every consumer
   * must render text-only without it — do not invent a path to fill this.
   */
  image?: string;
}

export interface WeddingEvent {
  id: EventId;
  /** Display name. Translated via next-intl; this is the English fallback. */
  name: string;
  /** ISO 8601 with offset. IST = +05:30. */
  startsAt: string;
  /**
   * ISO 8601 end time. The couple gave every ceremony a window ("10 am to 2
   * pm"), and the Today screen needs the close as much as the open — it's what
   * decides whether an event is happening *now* rather than merely today.
   */
  endsAt: string;
  venue: string;
  /**
   * The venue as screen 1b writes it — "Garden lawn", not "Garden lawn, Morjim
   * Sands". The landing lists five events in a row and the hotel name repeated
   * five times is noise; the full string still carries the timeline and maps.
   */
  venueShort: string;
  /** Free-text address used for the Google Maps deep link. */
  mapsQuery: string;
  /**
   * Google Maps CID — the permanent id of a *place listing*, as a decimal
   * string. Optional: without it `mapsUrl` falls back to a `?q=` search on
   * `mapsQuery`, which is what shipped first.
   *
   * The fallback turned out to be the wrong default. A `?q=` search opens a
   * results page, so "Get directions" landed a guest on a list to choose from
   * rather than on the property — exactly the complaint the couple raised.
   * A CID resolves to one listing and nothing else.
   *
   * It is NOT a shortened link and carries none of a shortener's risk: a
   * `maps.app.goo.gl` URL is a redirect someone else owns and can retire,
   * while a CID is the place's own identifier. Read it off a resolved place
   * URL as the second hex value in the `!1s0x<FID>:0x<CID>` pair inside
   * `data=`, converted to decimal.
   */
  mapsCid?: string;
  /**
   * The venue's position, decimal degrees. Feeds the Today screen's weather
   * card, which asks about the venue of the event a guest is heading to rather
   * than the town; without it the card falls back to `destination.coordinates`.
   */
  coordinates?: { lat: number; lng: number };
  dressCode: string;
  /**
   * The dress code as colours: the landing's animated swatch drifts between
   * the `hex` values, and its "See colours" disclosure lists each one as a
   * chip with its `name`. Compiled in, not overlay data — like `dressCode`
   * itself, it changes the look of the invitation, not a time on it. Omit it
   * and the swatch falls back to the event's `accent`.
   *
   * `name` is English, authored here like every other wedding fact; hi/kn/or
   * override it under `wedding.colours.<camelCasedName>`, so a colour shared
   * by two events ("Wine") is translated once.
   */
  dressPalette?: DressColour[];
  /**
   * "Morning", "Sunset", "Night" — the landing's word for when this happens.
   * Editorial, not derived: 5:15pm on the beach is "Sunset", and no amount of
   * hour arithmetic gets you that.
   */
  daypart: string;
  /** Which tiers can see this event at all. */
  tiers: Tier[];
  accent: EventAccent;
  /**
   * A time worth calling out inside the window — the wedding's muhurat. Shown
   * as a highlighted line on the timeline, not as a separate event.
   */
  highlight?: { label: string; at: string };
  /**
   * The cultural briefing behind this event's card. Optional: an event with no
   * `info` simply renders no info affordance, which is the correct behaviour
   * for a couple whose app doesn't need one.
   */
  info?: EventInfo;
}

/**
 * A fixed point in the day that isn't an event to RSVP for — meals, mostly.
 *
 * The couple's schedule interleaves these with the ceremonies ("lunch at 1 pm"
 * lands inside the Haldi window), so the timeline has to merge both lists by
 * time rather than render ceremonies and then meals.
 *
 * They carry no tier of their own — which meals a guest sees is derived from
 * when that guest is actually here. See `mealsForEvents`.
 */
export interface ScheduleItem {
  id: string;
  name: string;
  startsAt: string;
  /** Set where the couple gave one — "Dinner 8 pm during Sangeeth". */
  note?: string;
}

/**
 * Travel facts, split so that no number ever lives inside a sentence.
 *
 * This split is the whole reason the type exists. "About 170 km — roughly 3½
 * hours by road" was a single English string, which meant three translators
 * copied 170 and 3½ into Hindi, Kannada and Odia prose by hand. Changing the
 * venue then required editing four files and hoping nobody missed one. The
 * numbers are config; the sentence around them is a message catalogue with
 * `{km}` and `{hours}` holes in it.
 *
 * `driveHours` is a string, not a number, because "3½" is typography that
 * `Intl.NumberFormat` will not produce and "3.5 hours by road" reads worse.
 */
export interface TravelPoint {
  /** "Brahmapur (BAM)" — as a guest reads it off a ticket. Stays Latin. */
  name: string;
  distanceKm: number;
}

export interface AirportPoint extends TravelPoint {
  /** IATA code, shown on its own in tight rows — "Fly into BBI". */
  code: string;
  /** Display fraction, not a float. See the note above. */
  driveHours: string;
}

export interface LogisticsConfig {
  airport: AirportPoint;
  station: TravelPoint;
  /**
   * Prose the couple writes; no facts embedded. Translatable.
   *
   * `available` is the one field here that is a fact, not prose — it decides
   * whether the shuttle exists at all, so it stays a plain compiled boolean
   * rather than a message-catalogue key. Every guest-facing mention of a
   * pickup vehicle (the landing's Travel & Stay row, the RSVP travel step's
   * toggle, the confirmation summary, the Today screen's "Shuttle times"
   * link, and the two prose mentions in `invite.blurb` / `done.bodyAccepted`)
   * reads this flag, so flipping it off removes the promise everywhere, in
   * all four languages, in one edit.
   */
  shuttle: { available: boolean; title: string; description: string };
  /**
   * `available` mirrors the shuttle flag above, and for the same reason: the
   * room block was a single unconditional row on the landing, so switching it
   * off meant deleting markup rather than changing a fact. Nothing in the app
   * books a room or models inventory, so this is a promise the app cannot
   * keep on its own — off is a legitimate steady state, not a temporary one.
   */
  stay: { available: boolean; description: string };
}

/**
 * Everything that makes one wedding different from another.
 *
 * One object rather than a module of named exports, because a module cannot be
 * passed, swapped, validated or generated. This is the artifact the studio's
 * intake form produces: fill the form, emit one of these, build an app around
 * it.
 */
export interface WeddingConfig {
  /**
   * Bumped when this interface changes in a way existing literals don't satisfy.
   * Instances built against an older core are migrated forward by version, so a
   * literal that predates a field can be told apart from one that omits it.
   */
  configVersion: 1;
  /** URL-safe instance id — the studio's key for this couple. */
  slug: string;
  /** The app's own name, shown in the tab title and share previews. */
  appName: string;
  couple: { partnerA: string; partnerB: string };
  dates: {
    firstDay: string;
    lastDay: string;
    /** IANA zone. Every formatter in `wedding.ts` reads this, never a literal. */
    timeZone: string;
    /**
     * Keeps Today, Chat, Polls and Songs open after the last event instead of
     * going back to the invitation. See `isWeddingLive`.
     */
    staysLive?: boolean;
  };
  /** Omit to show no maker's credit on Today after the wedding. */
  maker?: MakerConfig;
  destination: {
    label: string;
    shortLabel: string;
    /** Used bare in copy — "See you in Gopalpur". */
    region: string;
    /** Decimal degrees. Feeds the Today screen's weather card — nothing else. */
    coordinates: { lat: number; lng: number };
  };
  logistics: LogisticsConfig;
  /**
   * Any order. Sorted by `startsAt` on read (`inChronologicalOrder` in
   * overlay.ts), so the landing, timeline and day-picker are always in time
   * order — including after a time is changed from the dashboard.
   */
  events: WeddingEvent[];
  /** Meals and other fixed points, merged into the timeline by time. */
  schedule: ScheduleItem[];
  party: { softCap: number };
  /**
   * Event ids hidden from guests unless the runtime overlay says otherwise.
   * The overlay's own `hiddenEventIds`, when present, replaces this whole.
   */
  hiddenEventIds?: string[];
  /**
   * The single guest gallery (docs/Single_Gallery_Plan.md). Optional so a
   * literal that predates the gallery still satisfies the contract; without it
   * uploads close when the wedding window does.
   */
  photos?: PhotosConfig;
}

export interface PhotosConfig {
  /**
   * The last moment guests can upload, ISO 8601 with offset. Uploads open at
   * the first event's start. The overlay's `photoUploadsCloseAt` wins, and
   * functions/src/index.ts carries a copy for its own server-side check.
   */
  uploadsCloseAt: string;
  /**
   * Runtime-only — merged in from the overlay, never set in a literal.
   * Whether guests can see the gallery; uploading doesn't depend on it.
   */
  galleryOpen?: boolean;
  /** Runtime-only. The professional photographer's gallery, linked from ours. */
  photographerGalleryUrl?: string;
  /**
   * Runtime-only. "Find my photos with a selfie" (docs/Face_Search_Build.md).
   * The couple's kill switch; off until flipped, and only ever offered while
   * the gallery itself is open.
   */
  faceSearchEnabled?: boolean;
  /**
   * Runtime-only. Whether guests are offered a download button at all — the
   * couple's kill switch (docs/face-search/Gallery_Extras.md). Absent means on.
   */
  downloadsEnabled?: boolean;
  /** Runtime-only. Whether that button also offers a full-size copy. Absent means off. */
  originalDownloads?: boolean;
  /**
   * The last day (YYYY-MM-DD, India time) the gallery stays online. After it
   * guests lose the gallery, search and downloads; the photos are deleted by
   * a script run by hand. The overlay's `galleryKeepUntil` (admin) wins.
   */
  keepUntil?: string;
  /** The face-search consent's facts. Compiled, because guests agree to them. */
  faceSearch?: FaceSearchConfig;
}

/** Who built the app. Shown to guests as a credit once the wedding is over. */
export interface MakerConfig {
  /** Where guests write about an app for their own event. */
  contactEmail: string;
}

export interface FaceSearchConfig {
  /**
   * Bump when the consent text or these facts change: guests who agreed to an
   * older version are asked again. Mirrored as FACE_CONSENT_VERSION in
   * functions/src/faceSearch.ts.
   */
  consentVersion: string;
  /** ISO date. The face data is deleted by then; the consent says so. */
  retainUntil: string;
  /** Who guests contact to have their data removed. Empty: "the couple". */
  contact: string;
  /**
   * How parents reach Andhan to have their children recognised — children's
   * faces are left out of face search, so this is the only way in. A phone
   * number (tel:), an email (mailto:) or a link. Empty: the notice names
   * Andhan without a link.
   */
  childrenContact?: string;
}

/* -------------------------------------------------------------------------
 * The runtime overlay — the half of a wedding that changes without a rebuild.
 * ---------------------------------------------------------------------- */

/**
 * WHAT THE COUPLE CAN CHANGE AFTER THE APP IS BUILT.
 *
 * The config literal above is compiled in, so changing it means a rebuild and a
 * redeploy — which is the correct answer for anything structural, and the wrong
 * answer for a time. Weddings move times in the last fortnight, from a phone, at
 * a venue, by someone who does not have repo access. That is what this is for.
 *
 * The split follows one test: **does the change alter the shape of the app?**
 *
 *   Rebuild (stays in `WeddingConfig`)   Overlay (lives in Firestore)
 *   ──────────────────────────────────   ────────────────────────────
 *   which events exist, and their ids    when each event starts and ends
 *   which tiers can see them             when each meal is served
 *   how many days                        who to call in an emergency
 *   locales, theme, RSVP steps
 *   party cap
 *
 * Everything here is optional at every level. An absent overlay — no document,
 * a failed read, a field nobody has touched — leaves the literal showing, which
 * is what makes this safe to ship before the dashboard that writes it exists.
 *
 * Deliberately NOT here yet: venue names and dress codes. They are translated
 * through the catalogue-override path in `i18n/weddingCopy.ts`, and a string a
 * couple types into a dashboard is a string no catalogue knows — hi/kn/or would
 * silently fall back to English with nothing in the console to say so. Times
 * don't have that problem because `Intl` formats them and no translator ever
 * sees them. Text needs a per-locale editor first; see Core_and_Studio.md.
 */
export interface WeddingOverlay {
  /** Keyed by `WeddingEvent.id`. An unknown id is ignored, not an error. */
  events?: Record<string, { startsAt?: string; endsAt?: string }>;
  /** Keyed by `ScheduleItem.id`. */
  schedule?: Record<string, { startsAt?: string }>;
  /**
   * Runtime-native: these have no counterpart in the literal and never should.
   * A phone number that can only be corrected by a developer is worse than no
   * phone number, because the whole point of the list is the day it's needed.
   */
  emergencyContacts?: EmergencyContact[];
  /**
   * Runtime-native, like the contacts above: lets an admin keep the DJ queue
   * open past the normal 1-hour-before-the-event cutoff for every event, from
   * the dashboard, without a rebuild. Absent or `false` is the normal cutoff.
   */
  songRequestsOverride?: boolean;
  /**
   * Events whose song queue the couple have switched off on the dashboard.
   * Absent or empty means every event has one. Enforced server-side in
   * submitSongRequest / setSongVote; guests' screens just hide the banner.
   */
  songQueueOffEventIds?: string[];
  /**
   * Whether a DJ account also gets guest features (RSVP, chat, polls, song
   * requests) — for a DJ who is also on the guest list. Absent means on.
   * Couple rank. Enforced in the rules and in each guest callable.
   */
  djGuestFeatures?: boolean;
  /**
   * Ceremonies the couple have hidden from guests — for one they aren't sure
   * will happen. `applyOverlay` drops them below every derivation, so every
   * guest screen loses them at once; the dashboard reads with `includeHidden`.
   * Replies are untouched: a guest's attendance for a hidden event is kept,
   * and un-hiding it restores the event exactly as it was.
   */
  /**
   * The couple have taken the meals off every guest screen (schedule, Today,
   * the shared invite). The ceremonies are untouched, and staff still see the
   * meals on the dashboard. Absent or `false` means shown. Couple rank.
   */
  mealsHidden?: boolean;
  hiddenEventIds?: string[];
  /** The ceremony's live stream, if the couple have set one. */
  stream?: { videoId: string; event: "wedding" } | null;
  /** Whether guests may post in chat. Absent means open (`true`). */
  chatOpen?: boolean;
  /**
   * The gallery's three runtime settings — see `PhotosConfig`. Flat rather
   * than nested so each is a plain scalar write with no merge mask to get
   * wrong (see the dotted-key note in `updateWeddingLive`).
   */
  galleryOpen?: boolean;
  photoUploadsCloseAt?: string;
  photographerGalleryUrl?: string;
  /** Face search's kill switch. Couple rank. */
  faceSearchEnabled?: boolean;
  /** Gallery downloads' kill switch; absent means on. Couple rank. */
  downloadsEnabled?: boolean;
  /** Full-size gallery downloads; absent means off. Couple rank. */
  originalDownloads?: boolean;
  /** YYYY-MM-DD; how long the gallery stays online. Admin rank (an extension). */
  galleryKeepUntil?: string;
  /**
   * Coordinators have switched anonymous posting off in the group chat.
   * Absent or `false` means guests may post as "Anonymous". Enforced in
   * sendChatMessage; the chat screen just hides the switch.
   */
  chatAnonymousOff?: boolean;
  /**
   * Admin: count a poll walk-in only once they open the polls page, not as
   * soon as they sign in at the venue QR. Absent or `false` = at the QR.
   */
  pollWalkInsAtJoinOff?: boolean;
  /**
   * Admin: stop asking Google sign-ins at the venue whether they already
   * RSVP'd by phone. Absent or `false` = ask, so nobody is counted twice.
   */
  venueRsvpCheckOff?: boolean;
  /** ISO 8601. Written server-side; shown in the dashboard as "last edited". */
  updatedAt?: string;
  /** The staff uid that last wrote this. Audit only, never rendered to guests. */
  updatedBy?: string;
}

export interface EmergencyContact {
  id: string;
  name: string;
  /** "Groom's brother", "Hotel front desk" — who this person is to a guest. */
  role: string;
  /** Stored as the couple types it; rendered into a `tel:` link. */
  phone: string;
}

/**
 * A gathering the couple adds after the app is built, shown only to the guests
 * they name one by one.
 *
 * Runtime data, not config: which private events exist is the couple's to
 * decide on the day, and nothing about them changes the shape of the app. They
 * live in `privateEvents/{id}` and reach a guest only through the
 * `getMyPrivateEvents` callable, which reads the invite list off that guest's
 * own RSVP document server-side.
 *
 * There is nothing to RSVP for. A private event is a reveal — the couple has
 * already decided who's coming, so the app's job is to tell those guests where
 * and when, not to ask them again. That is why this shares no fields with
 * `WeddingEvent` beyond the obvious ones and carries no `tiers`: a tier filter
 * that could reach one would defeat the entire point.
 */
export interface PrivateEvent {
  id: string;
  name: string;
  /** ISO 8601 with offset, same as `WeddingEvent`. */
  startsAt: string;
  endsAt: string;
  venue: string;
  /** Free-text address for the Google Maps deep link. May be empty. */
  mapsQuery: string;
  dressCode: string;
  /** Anything else the guest should know. May be empty. */
  note: string;
}

/** One colour in an event's dress code. See `dressPalette`. */
export interface DressColour {
  hex: string;
  name: string;
}
