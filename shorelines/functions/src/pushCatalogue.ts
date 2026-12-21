/**
 * The words a push notification carries, in the four guest languages.
 *
 * Cloud Functions can't use next-intl or import messages/*.json from the app,
 * so this is a small catalogue of its own: two notifications and the ceremony
 * names they mention. Event names mirror `wedding.events.*.name` in
 * messages/{hi,kn,or}.json and the English names in
 * src/content/wedding.config.ts. Change them together.
 *
 * MACHINE DRAFTS: the hi, kn and or strings below were drafted by machine and
 * have not been read by a native speaker. The event names are copied from the
 * app's own catalogues; the sentences around them are new.
 *
 * Each notification the brief gave as one line ("Poll results are in:
 * {question}") is split at the colon into a title and a body, so it reads well
 * in a notification tray: the title is the news, the body the detail.
 */

export const PUSH_LOCALES = ["en", "hi", "kn", "or"] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];

export function isPushLocale(value: unknown): value is PushLocale {
  return typeof value === "string" && (PUSH_LOCALES as readonly string[]).includes(value);
}

/** BCP-47 tags for the cutoff time, matching src/i18n/locales.ts LOCALE_TAGS. */
const LOCALE_TAGS: Record<PushLocale, string> = {
  en: "en-IN",
  hi: "hi-IN",
  kn: "kn-IN",
  or: "or-IN",
};

/** The wedding's own zone (wedding.config.ts `timeZone`). Times are shown as the venue reads them. */
const WEDDING_TIME_ZONE = "Asia/Kolkata";

const EVENT_NAMES: Record<PushLocale, Record<string, string>> = {
  en: {
    engagement: "Engagement and Ring Exchange",
    mehendi: "Mehendi",
    haldi: "Haldi",
    sangeet: "Sangeet",
    wedding: "Wedding",
    reception: "Reception",
  },
  hi: {
    engagement: "सगाई और अंगूठी की रस्म",
    mehendi: "मेहंदी",
    haldi: "हल्दी",
    sangeet: "संगीत",
    wedding: "विवाह",
    reception: "रिसेप्शन",
  },
  kn: {
    engagement: "ನಿಶ್ಚಿತಾರ್ಥ ಮತ್ತು ಉಂಗುರ ವಿನಿಮಯ",
    mehendi: "ಮೆಹೆಂದಿ",
    haldi: "ಅರಿಶಿನ",
    sangeet: "ಸಂಗೀತ",
    wedding: "ವಿವಾಹ",
    reception: "ಆರತಕ್ಷತೆ",
  },
  or: {
    engagement: "ନିଶ୍ଚିତାର୍ଥ ଓ ଅଙ୍ଗୁଠି ବଦଳ",
    mehendi: "ମେହେନ୍ଦି",
    haldi: "ହଳଦୀ",
    sangeet: "ସଙ୍ଗୀତ",
    wedding: "ବିବାହ",
    reception: "ଅଭ୍ୟର୍ଥନା",
  },
};

interface Strings {
  pollTitle: string;
  songTitle: string;
  songBody: string;
}

const STRINGS: Record<PushLocale, Strings> = {
  en: {
    pollTitle: "Poll results are in",
    songTitle: "Song requests are open for {event}",
    songBody: "Add yours before {time}",
  },
  // Machine draft.
  hi: {
    pollTitle: "पोल के नतीजे आ गए हैं",
    songTitle: "{event} के लिए गाने के अनुरोध शुरू हो गए हैं",
    songBody: "{time} से पहले अपना गाना जोड़ें",
  },
  // Machine draft.
  kn: {
    pollTitle: "ಪೋಲ್ ಫಲಿತಾಂಶಗಳು ಬಂದಿವೆ",
    songTitle: "{event} ಗಾಗಿ ಹಾಡಿನ ವಿನಂತಿಗಳು ತೆರೆದಿವೆ",
    songBody: "{time} ಒಳಗೆ ನಿಮ್ಮ ಹಾಡನ್ನು ಸೇರಿಸಿ",
  },
  // Machine draft.
  or: {
    pollTitle: "ପୋଲ୍ ଫଳାଫଳ ଆସିଗଲା",
    songTitle: "{event} ପାଇଁ ଗୀତ ଅନୁରୋଧ ଖୋଲିଛି",
    songBody: "{time} ପୂର୍ବରୁ ଆପଣଙ୍କ ଗୀତ ଯୋଡନ୍ତୁ",
  },
};

function fill(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => params[key] ?? match);
}

export function eventName(locale: PushLocale, eventId: string): string {
  return EVENT_NAMES[locale][eventId] ?? EVENT_NAMES.en[eventId] ?? eventId;
}

/** A clock time at the venue, in the reader's language: "6:00 pm", "शाम 6:00". */
export function venueClock(locale: PushLocale, atMs: number): string {
  return new Intl.DateTimeFormat(LOCALE_TAGS[locale], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: WEDDING_TIME_ZONE,
  }).format(new Date(atMs));
}

/** A poll question is typed by staff; keep the notification to two lines. */
export const MAX_QUESTION_CHARS = 120;

/** A virama at the end: Devanagari, Odia or Kannada, waiting to join the next letter. */
const ENDS_IN_VIRAMA = /[\u094D\u0B4D\u0CCD]$/;
const STARTS_WITH_LETTER = /^\p{L}/u;

/**
 * The pieces of a text that must never be split. Graphemes keep an emoji (or a
 * letter and its vowel sign) whole. Unicode's grapheme rules join Devanagari
 * and Odia conjuncts but not Kannada ones ("ಕ್ಷ" comes back as "ಕ್" + "ಷ"), so
 * a piece ending in a virama takes the next letter with it.
 */
function textClusters(text: string): string[] {
  const clusters: string[] = [];
  for (const { segment } of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text)) {
    const last = clusters.length - 1;
    if (last >= 0 && ENDS_IN_VIRAMA.test(clusters[last]) && STARTS_WITH_LETTER.test(segment)) {
      clusters[last] += segment;
    } else {
      clusters.push(segment);
    }
  }
  return clusters;
}

/** At most `max` UTF-16 units, "…" included, cut only between clusters. */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const cluster of textClusters(text)) {
    if (kept.length + cluster.length > max - 1) break;
    kept += cluster;
  }
  return `${kept.trimEnd()}…`;
}

export function pollResultsText(
  locale: PushLocale,
  question: string
): { title: string; body: string } {
  return {
    title: STRINGS[locale].pollTitle,
    body: truncateText(question.trim(), MAX_QUESTION_CHARS),
  };
}

export function songsOpenText(
  locale: PushLocale,
  eventId: string,
  cutoffMs: number
): { title: string; body: string } {
  const strings = STRINGS[locale];
  return {
    title: fill(strings.songTitle, { event: eventName(locale, eventId) }),
    body: fill(strings.songBody, { time: venueClock(locale, cutoffMs) }),
  };
}
