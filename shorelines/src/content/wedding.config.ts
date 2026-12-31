/**
 * THE FACTS FOR ONE WEDDING — Shubham & Amruta, Gopalpur-on-Sea.
 *
 * This is the only file in `src/` that knows whose wedding this is. Everything
 * else compiles against `schema.ts` and reads its values through `wedding.ts`.
 * Swap this literal and the same code builds a different couple's app — that is
 * the entire point of the split, and the reason it must stay pure data: no
 * imports beyond the schema, no functions, no derived values.
 *
 * Every value marked PLACEHOLDER was invented by the design tool that produced
 * the identity file — it is NOT confirmed by the couple.
 *
 * Event dates/times move to Firestore before launch (admins need to edit them
 * without a redeploy). This file stays the seed + the local-dev fallback.
 */

import type { WeddingConfig } from "./schema";

/**
 * The one property, written the way Google Maps itself resolves it.
 *
 * Every event is at OTDC Panthanivas — the couple moved the Engagement,
 * Mehendi, Haldi, Sangeet and Reception off Gopalpur Resort to join the
 * wedding there. Naming the address once here is the one concession to "no
 * derived values" in this file — six events share it, and six copies of a
 * 60-character address is six chances to fix five of them.
 *
 * The CID comes from the couple's resolved short link and is what "Get
 * directions" actually uses; the address is the fallback. See `mapsCid` in
 * schema.ts for why, and `mapsUrl` in wedding.ts for the order.
 */
const OTDC_PANTHANIVAS =
  "OTDC Panthanivas, Gopalpur, Gopalpur, Boxipalli, Odisha 761002, India";
const OTDC_PANTHANIVAS_CID = "2910290587342671172";
/*
 * The venue's position for the weather card: the Panthanivas sits on the
 * Gopalpur beachfront, in the old cantonment. APPROXIMATE (no geocoder could be
 * reached when this was added) — replace it with the pin from the
 * `OTDC_PANTHANIVAS_CID` listing. Open-Meteo's grid is coarser than the error,
 * so the forecast it gives is the same either way.
 */
const OTDC_PANTHANIVAS_COORDINATES = { lat: 19.259, lng: 84.907 };

export const weddingConfig: WeddingConfig = {
  configVersion: 1,
  slug: "shubham-amruta",

  /** The instance's own name. Untranslated — it's a proper noun in all four. */
  appName: "Shorelines",

  /** CONFIRMED by the couple: groom Shubham, bride Amruta. */
  couple: {
    partnerA: "Shubham",
    partnerB: "Amruta",
  },

  /**
   * CONFIRMED by the couple: 28–30 December 2026, three days.
   * There is no RSVP deadline: the last one (15 October) passed and the couple
   * asked for every mention of it to go. Replies stay open until the wedding.
   */
  dates: {
    firstDay: "2026-12-28",
    lastDay: "2026-12-30",
    timeZone: "Asia/Kolkata",
    // The couple want guests to keep Today after the wedding, until they say
    // otherwise. Remove this line to bring the invitation back.
    staysLive: true,
  },

  /** Guests see this on Today once the last event has ended. */
  maker: { contactEmail: "andhan@arbriterrey.com" },

  /**
   * Guests post most of their photos in the days after, so uploads stay open
   * for a fortnight past the Reception. Movable from the dashboard. Mirrored
   * as DEFAULT_PHOTO_UPLOADS_CLOSE_AT in functions/src/index.ts.
   */
  photos: {
    uploadsCloseAt: "2027-01-15T23:59:59+05:30",
    // The gallery stays online for a 3-month base after the wedding, then is
    // extended for a fee (the user's call, 9 Dec 2026). Admins move it from
    // the dashboard. Mirrored as DEFAULT_GALLERY_KEEP_UNTIL in
    // functions/src/shared.ts.
    keepUntil: "2027-03-30",
    // Confirmed 23 Dec 2026. The face-search retention date and contact
    // also appear on /terms alongside the gallery date. v3 (26 Dec 2026, the
    // lawyer's advice): opt-in, face data only for adults who switch it on.
    faceSearch: {
      consentVersion: "v3",
      retainUntil: "2027-01-29",
      contact: "vedha@arbriterrey.com",
      // Who a parent writes to about a child's photos. Owner-confirmed
      // 29 Dec 2026.
      childrenContact: "vedhavalli@arbriterrey.com",
    },
  },

  /** CONFIRMED by the couple. Gopalpur-on-Sea, in Ganjam district. */
  destination: {
    label: "Gopalpur, Odisha, India",
    shortLabel: "Gopalpur · Odisha",
    region: "Gopalpur",
    coordinates: { lat: 19.264, lng: 84.902 },
  },

  /**
   * The airport and station are real geography — Bhubaneswar (BBI) is the
   * nearest airport at roughly 170km, and Brahmapur is the nearest railhead at
   * roughly 16km, which is why the transport picker offers train as a
   * first-class option rather than an afterthought. Distances are approximate.
   *
   * The shuttle and the room block are both OFF at the couple's request: they
   * don't want to promise a car or a held room to everyone who opens the link,
   * and neither was ever arranged. The rows, the RSVP pickup toggle and the
   * two prose mentions all read these flags, so this is the whole change — the
   * copy below stays as the wording to restore if either is ever laid on.
   */
  logistics: {
    airport: {
      code: "BBI",
      name: "Bhubaneswar",
      distanceKm: 170,
      driveHours: "3½",
    },
    station: {
      name: "Brahmapur (BAM)",
      distanceKm: 16,
    },
    shuttle: {
      available: false,
      title: "Pickup from airport or station",
      description: "Tell us your arrival and we'll send a car",
    },
    stay: {
      available: false,
      description:
        "Held under your name until 15 December. Sea-facing on request.",
    },
  },

  /**
   * The couple's own schedule, 28–30 December 2026. Times are CONFIRMED.
   *
   * Every event is at OTDC Panthanivas, Gopalpur — **CONFIRMED** by the couple.
   * (The Engagement, Mehendi, Haldi, Sangeet and Reception were at Gopalpur
   * Resort until the couple moved them; nothing references the resort now.)
   *
   * `mapsCid` is the Google Maps place id "Get directions" links to, and
   * `mapsQuery` — the place string Google's own short link resolves to — is the
   * fallback. Neither is the short link itself: a shortener is a redirect
   * someone else can retire, while both of these are the place's own facts.
   *
   * Revised by the couple on 25 Nov 2026: "28 - evening - engagement, 29 -
   * 8 AM - haldi, 1 pm - mehendi, 6.30 pm - sangeet". So the Engagement and
   * Ring Exchange is now the 28th's only event; its 5 pm start is still our
   * reading of "evening", not a time they named. The Mehendi moved off the 28th
   * to the 29th afternoon, between the Haldi and the Sangeet. End times are
   * ours too — the message gave starts only. Times are overlay data (see
   * WeddingOverlay in schema.ts), so later moves needn't be a rebuild.
   *
   * There are five accent names and six events, so one is shared: the
   * Engagement takes `clay` with the Reception, first and last in the list and
   * never adjacent. (It used to share `warmgold` with the Haldi, which stopped
   * working once the Haldi became the very next event.)
   *
   * `venueShort` is the property name too, so it repeats across all six events
   * on the landing — the thing its own doc comment warns about. That's the
   * honest reading until the venue names the actual lawn/hall for each one; when
   * it does, the room name belongs in `venueShort` and the property in `venue`.
   *
   * Dress codes are still PLACEHOLDERS (acceptable as written, per the couple).
   *
   * `dressPalette` drives the landing's swatch. Engagement, Haldi, Sangeet,
   * Wedding and Reception are CONFIRMED: colours sampled from the couple's own
   * reference boards (the Engagement's are the hex values printed on theirs).
   * The Mehendi's is still a PLACEHOLDER, as they sent no board for it. The
   * colour names are ours, read off the boards; the hi/kn/or renderings live
   * in the catalogues under `wedding.colours` (the Mehendi's are left out,
   * like every other placeholder).
   *
   * Tier visibility is the real logic here:
   *   full            → all six ceremonies
   *   wedding_only    → the wedding
   *   reception_only  → the reception
   *
   * Written in time order for the reader's sake only — nothing depends on it.
   * Every screen sorts by `startsAt` (`inChronologicalOrder` in overlay.ts),
   * so moving a time, here or from the dashboard, reorders the app with it.
   */
  events: [
    {
      id: "engagement",
      name: "Engagement and Ring Exchange",
      startsAt: "2026-12-28T17:00:00+05:30",
      endsAt: "2026-12-28T18:30:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      // PLACEHOLDER, like every other dress code here.
      dressCode: "Champagne & bronze",
      dressPalette: [
        { hex: "#f9f0d6", name: "Champagne" },
        { hex: "#d4a569", name: "Gilded gold" },
        { hex: "#9a5b2e", name: "Caramel" },
        { hex: "#946e4b", name: "Bronze" },
        { hex: "#523828", name: "Espresso" },
      ],
      daypart: "Sunset",
      tiers: ["full"],
      accent: "clay",
      info: {
        emoji: "💍",
        summary:
          "A ring exchange marking the start of the celebrations. Smart, festive attire.",
        about:
          "A ring exchange ceremony marking the formal start of the wedding celebrations — more Western in format than the other events, with the couple exchanging rings in front of family and friends.",
        dress:
          "Smart and festive rather than playful — think elegant Indian wear or cocktail-style outfits.",
        expect:
          "A short formal moment (the ring exchange), followed by mingling and dinner.",
      },
    },
    {
      id: "haldi",
      name: "Haldi",
      startsAt: "2026-12-29T08:00:00+05:30",
      endsAt: "2026-12-29T10:00:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      dressCode: "Wear yellow · barefoot",
      dressPalette: [
        { hex: "#f2b632", name: "Marigold" },
        { hex: "#e0a21b", name: "Turmeric" },
        { hex: "#f7e27a", name: "Lemon" },
        { hex: "#fbf1d6", name: "Cream" },
      ],
      daypart: "Morning",
      tiers: ["full"],
      accent: "warmgold",
      info: {
        emoji: "🌼",
        summary:
          "Turmeric, music & laughter. Wear yellow, and something you don't mind staining.",
        about:
          "Turmeric paste is applied to the bride and groom by family and friends — said to bless them with a glow and ward off bad luck before the wedding. It's playful, hands-on, and gets messy.",
        dress:
          "Yellow tones are traditional. Wear something you don't mind staining — this is not the day for your best outfit.",
        expect: "Laughter, turmeric everywhere, and a relaxed, informal mood.",
      },
    },
    {
      id: "mehendi",
      name: "Mehendi",
      startsAt: "2026-12-29T13:00:00+05:30",
      endsAt: "2026-12-29T15:00:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      dressCode: "Linen & green",
      dressPalette: [
        { hex: "#f1eadb", name: "Linen" },
        { hex: "#a9bf9a", name: "Sage" },
        { hex: "#6f9a5b", name: "Leaf green" },
        { hex: "#3f6b45", name: "Forest green" },
      ],
      daypart: "Afternoon",
      tiers: ["full"],
      accent: "palm",
      info: {
        emoji: "🌼",
        summary:
          "An evening of henna, music & dance. Wear bright, comfortable colors.",
        about:
          "A joyful, music-filled evening held a day or two before the wedding, traditionally hosted by the bride's family. She sits for intricate henna patterns on her hands and feet — a tradition believed to bring good luck, with the saying that the darker the stain, the stronger the marriage. Henna itself has been used for body art for thousands of years across South Asia, the Middle East, and Africa. Guests are welcome to get a small design done too.",
        dress:
          "This is the most colorful, playful event of the wedding — bright festive colors like mustard, coral, turquoise, and fuchsia all work well. A kurta set, Indo-western separates, or a lighter lehenga are all good options; anything you can sit on the floor and dance in comfortably. Lightweight fabrics (cotton, georgette, chanderi) hold up best if it's warm.",
        tip: "Wear sleeves you can roll up easily, and skip rings, bangles, and bracelets until the henna's dried — wet henna can stain jewelry and clothes.",
        expect:
          "Music, choreographed dances, festive food, and a relaxed, social atmosphere — guests come and go throughout, so there's no strict schedule to follow.",
      },
    },
    {
      id: "sangeet",
      name: "Sangeet",
      startsAt: "2026-12-29T18:30:00+05:30",
      endsAt: "2026-12-29T21:30:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      dressCode: "Wine, blues & blush",
      dressPalette: [
        { hex: "#7b2335", name: "Wine" },
        { hex: "#a9bfd0", name: "Dusty blue" },
        { hex: "#e8b4b8", name: "Powder pink" },
        { hex: "#2c3a63", name: "Navy" },
        { hex: "#d8cfc4", name: "Greige" },
      ],
      daypart: "Evening",
      tiers: ["full"],
      accent: "coral",
      info: {
        emoji: "🎶",
        summary:
          "A night of performances and dancing. Dress glamorous and dance-ready.",
        about:
          'A night of music and dance — family and friends perform choreographed numbers for the couple, followed by open dancing. Sangeet literally means "sung together."',
        dress:
          "Glamorous and dance-friendly — sequins, sharara sets, gowns, or Indo-western all work.",
        expect: "Performances, a DJ, and dancing late into the night.",
      },
    },
    {
      id: "wedding",
      name: "Wedding",
      startsAt: "2026-12-30T10:00:00+05:30",
      endsAt: "2026-12-30T14:00:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      dressCode: "Soft pastels",
      dressPalette: [
        { hex: "#f2c4b0", name: "Peach" },
        { hex: "#a9d3e0", name: "Powder blue" },
        { hex: "#f0a8c8", name: "Blush pink" },
        { hex: "#f2dc8a", name: "Butter yellow" },
        { hex: "#c8b4e3", name: "Lavender" },
        { hex: "#f3ece0", name: "Ivory" },
      ],
      daypart: "Morning",
      tiers: ["full", "wedding_only"],
      accent: "deeptide",
      // No `highlight`: the 11:28 am muhurat used to be shown on the landing
      // and /schedule, and was withdrawn because the couple can't guarantee
      // it. Restoring it is this one line:
      //   highlight: { label: "Muhurat", at: "2026-12-30T11:28:00+05:30" },
      /**
       * The longest briefing of the six, deliberately: it's the ceremony an
       * outside guest is least able to follow, and the only one with a timing
       * that means something.
       *
       * UNVERIFIED: the four rituals below are written from general Hindu
       * wedding convention, not from Odia custom specifically. Odia practice
       * may differ or add steps, and this is the part of the app a guest has no
       * way to check. The couple or their priest must sanity-check it before
       * launch.
       */
      info: {
        emoji: "🕉️",
        summary:
          "A traditional Hindu ceremony around a sacred fire. Traditional Indian formalwear; avoid solid black or all-white.",
        about:
          "The main event — Shubham and Amruta will be married in a traditional Hindu ceremony conducted by a priest around a sacred fire (the agni), which stands as witness to the marriage. Hindu weddings are ritual-rich and can run several hours; seating is comfortable and guests are welcome to come and go.",
        timing:
          "The ceremony begins at the muhurat — an astrologically chosen auspicious moment — believed to bless the marriage with good fortune. Several of the most significant rituals happen right around this time, so it's worth being seated a little early.",
        rituals: [
          {
            name: "Baraat",
            body: "The groom's arrival, often with music and dancing, welcomed by the bride's family.",
          },
          {
            name: "Kanyadaan",
            body: "The bride's father formally giving her hand in marriage.",
          },
          {
            name: "Saptapadi",
            body: "The couple takes seven steps together around the sacred fire, each step a shared vow for married life; traditionally, this is the moment the marriage becomes complete.",
          },
          {
            name: "Sindoor & Mangalsutra",
            body: "The groom marks the bride's hairline with vermilion and ties a sacred necklace around her neck, both traditional signs of a married Hindu woman.",
          },
        ],
        dress:
          "Traditional Indian formalwear — sarees, lehengas, suits, or sherwanis in festive colors. Solid black or all-white are usually avoided at Hindu weddings, but otherwise there's no strict dress code.",
        etiquette:
          "You may be asked to remove your shoes near the mandap (ceremony stage). Photography is welcome, but try not to block the professional photographer during key rituals near the fire.",
        expect:
          "A long, ritual-filled, and meaningful ceremony, followed by celebration, food, and photos with the couple.",
      },
    },
    {
      id: "reception",
      name: "Reception",
      startsAt: "2026-12-30T18:30:00+05:30",
      endsAt: "2026-12-30T21:00:00+05:30",
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      coordinates: OTDC_PANTHANIVAS_COORDINATES,
      dressCode: "Jewel tones",
      dressPalette: [
        { hex: "#1f5e46", name: "Emerald" },
        { hex: "#6e1f33", name: "Wine" },
        { hex: "#2a4d9b", name: "Royal blue" },
        { hex: "#c0562a", name: "Rust" },
        { hex: "#c99a2e", name: "Mustard" },
        { hex: "#c8336f", name: "Magenta" },
      ],
      daypart: "Evening",
      tiers: ["full", "reception_only"],
      accent: "clay",
      info: {
        emoji: "🥂",
        summary: "A formal celebration dinner. Formal eveningwear.",
        about:
          "A formal dinner celebrating the newly married couple, introducing them to a wider circle of family, friends, and colleagues.",
        dress:
          "Formal eveningwear — elegant Indian formal or Western black-tie-adjacent.",
        expect: "Dinner, speeches, photos with the couple, and dancing.",
      },
    },
  ],

  /**
   * Meals and other fixed points. Merged with events by time on the timeline.
   *
   * The 28th's dinner has no slot. It used to be part of the Mehendi ("7 to 9
   * pm - Mehandi, and Dinner"); the Mehendi has since moved to the 29th
   * afternoon, and the couple haven't said where the 28th's dinner now sits.
   */
  schedule: [
    { id: "breakfast-29", name: "Breakfast", startsAt: "2026-12-29T08:00:00+05:30" },
    { id: "lunch-29", name: "Lunch", startsAt: "2026-12-29T13:00:00+05:30" },
    {
      id: "dinner-29",
      name: "Dinner",
      startsAt: "2026-12-29T20:00:00+05:30",
      note: "Served during the Sangeet",
    },
    { id: "breakfast-30", name: "Breakfast", startsAt: "2026-12-30T07:00:00+05:30" },
    { id: "lunch-30", name: "Lunch", startsAt: "2026-12-30T13:00:00+05:30" },
  ],

  /**
   * Soft cap on party size per submission. CONFIRMED by the couple at 15.
   * Enforced server-side in the callable Function — this value is only for
   * inline validation feedback.
   */
  party: { softCap: 15 },

  /**
   * Ceremonies hidden from guests by default. The couple aren't sure the
   * Mehendi will happen, so it ships hidden. A `hiddenEventIds` saved from the
   * dashboard's Schedule panel replaces this list whole, so un-hiding it there
   * brings it back without a redeploy. Mirrored as DEFAULT_HIDDEN_EVENT_IDS in
   * functions/src/index.ts; change both together.
   */
  hiddenEventIds: ["mehendi"],
};
