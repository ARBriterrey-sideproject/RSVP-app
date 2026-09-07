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
 * The two properties, written the way Google Maps itself resolves them.
 *
 * The couple sent `maps.app.goo.gl` short links; these are what those expand
 * to. Naming them once here is the one concession to "no derived values" in
 * this file — five events share the resort, and five copies of a 60-character
 * address is five chances to fix four of them.
 *
 * The CIDs come from the same two resolved links and are what "Get directions"
 * actually uses; the address is now the fallback. See `mapsCid` in schema.ts
 * for why, and `mapsUrl` in wedding.ts for the order.
 */
const GOPALPUR_RESORT =
  "Gopalpur Resort, near Gopalpur Light House, Gopalpur, Brahmapur, Odisha 761002, India";
const GOPALPUR_RESORT_CID = "3510606475280429491";
const OTDC_PANTHANIVAS =
  "OTDC Panthanivas, Gopalpur, Gopalpur, Boxipalli, Odisha 761002, India";
const OTDC_PANTHANIVAS_CID = "2910290587342671172";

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
   * rsvpDeadline moved from 1 December to 1 OCTOBER at the couple's request —
   * their printed invitation says "inform us by October 1st" and the app was
   * contradicting it. Nearly three months of chasing time rather than four
   * weeks, which is their call to make, not ours.
   */
  dates: {
    firstDay: "2026-12-28",
    lastDay: "2026-12-30",
    rsvpDeadline: "2026-10-01",
    timeZone: "Asia/Kolkata",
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
   * Venues are now real properties, given by the couple: Gopalpur Resort for
   * Mehendi, Haldi, Sangeet and the Reception, and OTDC Panthanivas for the
   * wedding on the 30th. **OTDC Panthanivas is CONFIRMED** as the wedding venue.
   *
   * `mapsCid` is the Google Maps place id "Get directions" links to, and
   * `mapsQuery` — the place string Google's own short link resolves to — is the
   * fallback. Neither is the short link itself: a shortener is a redirect
   * someone else can retire, while both of these are the place's own facts.
   *
   * The Engagement and Ring Exchange is the couple's addition, on the 28th
   * before the Mehendi. **Its time is a working figure, not a confirmed one** —
   * the couple said "say 28th Dec"; 5 pm sets the ring exchange at sunset and
   * leaves half an hour before the Mehendi opens at 7. They can move it, and
   * the Mehendi they're still unsure about, from the dashboard without a
   * rebuild — times are overlay data (see WeddingOverlay in schema.ts).
   *
   * It reuses `warmgold` because there are five accent names and six events;
   * the Haldi is on a different day, so the two never sit adjacent except in
   * the landing's full list.
   *
   * `venueShort` is the property name too, so it repeats across four events on
   * the landing — the thing its own doc comment warns about. That's the honest
   * reading until the resort names the actual lawn/hall for each ceremony; when
   * it does, the room name belongs in `venueShort` and the property in `venue`.
   *
   * Dress codes are still PLACEHOLDERS (acceptable as written, per the couple).
   *
   * Tier visibility is the real logic here:
   *   full            → all six ceremonies
   *   wedding_only    → the wedding
   *   reception_only  → the reception
   *
   * Order is chronological and load-bearing.
   */
  events: [
    {
      id: "engagement",
      name: "Engagement and Ring Exchange",
      startsAt: "2026-12-28T17:00:00+05:30",
      endsAt: "2026-12-28T18:30:00+05:30",
      venue: "Gopalpur Resort",
      venueShort: "Gopalpur Resort",
      mapsQuery: GOPALPUR_RESORT,
      mapsCid: GOPALPUR_RESORT_CID,
      // PLACEHOLDER, like every other dress code here.
      dressCode: "Soft pastels",
      daypart: "Sunset",
      tiers: ["full"],
      accent: "warmgold",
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
      id: "mehendi",
      name: "Mehendi",
      startsAt: "2026-12-28T19:00:00+05:30",
      endsAt: "2026-12-28T21:00:00+05:30",
      venue: "Gopalpur Resort",
      venueShort: "Gopalpur Resort",
      mapsQuery: GOPALPUR_RESORT,
      mapsCid: GOPALPUR_RESORT_CID,
      dressCode: "Linen & green",
      daypart: "Evening",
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
      id: "haldi",
      name: "Haldi",
      startsAt: "2026-12-29T10:00:00+05:30",
      endsAt: "2026-12-29T14:00:00+05:30",
      venue: "Gopalpur Resort",
      venueShort: "Gopalpur Resort",
      mapsQuery: GOPALPUR_RESORT,
      mapsCid: GOPALPUR_RESORT_CID,
      dressCode: "Wear yellow · barefoot",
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
      id: "sangeet",
      name: "Sangeet",
      startsAt: "2026-12-29T18:00:00+05:30",
      endsAt: "2026-12-29T21:00:00+05:30",
      venue: "Gopalpur Resort",
      venueShort: "Gopalpur Resort",
      mapsQuery: GOPALPUR_RESORT,
      mapsCid: GOPALPUR_RESORT_CID,
      dressCode: "Dance-ready",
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
      // NOT FINALISED — the couple's current choice, to be confirmed.
      venue: "OTDC Panthanivas",
      venueShort: "OTDC Panthanivas",
      mapsQuery: OTDC_PANTHANIVAS,
      mapsCid: OTDC_PANTHANIVAS_CID,
      dressCode: "Formal ivory",
      daypart: "Morning",
      tiers: ["full", "wedding_only"],
      accent: "deeptide",
      highlight: { label: "Muhurat", at: "2026-12-30T11:28:00+05:30" },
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
      venue: "Gopalpur Resort",
      venueShort: "Gopalpur Resort",
      mapsQuery: GOPALPUR_RESORT,
      mapsCid: GOPALPUR_RESORT_CID,
      dressCode: "Formal",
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
   * The 28th's dinner has no separate slot in the couple's schedule — it reads
   * "7 to 9 pm - Mehandi, and Dinner", one thing, so it stays a note on the
   * Mehendi rather than a second line at the same hour.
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
};
