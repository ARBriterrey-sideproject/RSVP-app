import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { COUPLE, resolveTier, tierCode } from "@/content/wedding";
import { resolveTermsFrom } from "@/lib/terms";
import { getLiveWeddingConfig } from "@/lib/wedding/live";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";

/**
 * The terms a guest accepts on /photos. A plain scrolling document, not an
 * AppShell screen: it's long-form reading, and it is reached from a link
 * rather than a tab, so there is no tab bar to keep room for.
 *
 * The terms catalogue supplies the copy. COUPLE supplies the names and
 * the live wedding config supplies both retention dates and the contact.
 *
 * Bullet counts per section are fixed here, matching the catalogue keys.
 */
const SECTIONS = [
  { id: "uploading", bullets: 5 },
  { id: "gallery", bullets: 5 },
  { id: "children", bullets: 2 },
  { id: "reply", bullets: 3 },
  { id: "phone", bullets: 2 },
  { id: "conduct", bullets: 2 },
] as const;

export default async function TermsPage({ searchParams }: PageProps<"/terms">) {
  const params = await searchParams;
  const from = resolveTermsFrom(params.from);
  const tier = resolveTier(params.tier);
  const code = tierCode(tier);
  const t = await getTranslations("terms");
  const locale = await getLocale();

  const { photos } = await getLiveWeddingConfig();
  const contact = photos?.faceSearch?.contact;
  const formatter = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const formatDate = (date?: string) =>
    date ? formatter.format(new Date(`${date}T00:00:00Z`)) : "";
  const galleryDate = formatDate(photos?.keepUntil);
  const faceDate = formatDate(photos?.faceSearch?.retainUntil);
  const couple = `${COUPLE.partnerB} & ${COUPLE.partnerA}`;

  return (
    <main className="min-h-dvh w-full bg-sand">
      <div className="mx-auto w-full max-w-content px-6 pt-8 pb-16">
        <div className="flex items-center justify-between">
          <Link
            href={`/${from}?tier=${code}`}
            className="font-sans text-[13px] font-medium text-deeptide"
          >
            {t("back")}
          </Link>
          <LanguageSwitcher tone="float" />
        </div>

        <h1 className="mt-5 font-serif text-3xl text-deeptide">{t("title")}</h1>
        <p className="mt-2 font-sans text-[13.5px] leading-relaxed text-driftwood-soft">
          {t("intro", { couple })}
        </p>

        {SECTIONS.map(({ id, bullets }) => (
          <section key={id} className="mt-8">
            <h2 className="font-serif text-xl text-deeptide">{t(`${id}.title`)}</h2>
            <ul className="mt-3 list-disc space-y-2 pl-5 font-sans text-[13.5px] leading-relaxed text-driftwood marker:text-deeptide/40">
              {Array.from({ length: bullets }, (_, i) => (
                <li key={i}>{t(`${id}.b${i + 1}`, { galleryDate, faceDate })}</li>
              ))}
            </ul>
          </section>
        ))}

        <section className="mt-8">
          <h2 className="font-serif text-xl text-deeptide">{t("contact.title")}</h2>
          <p className="mt-3 font-sans text-[13.5px] leading-relaxed text-driftwood">
            {t("contact.body")}
          </p>
          {contact ? (
            <a
              href={`mailto:${contact}`}
              className="mt-3 inline-block font-sans text-[13px] font-medium text-deeptide underline underline-offset-4"
            >
              {contact}
            </a>
          ) : null}
        </section>
      </div>
    </main>
  );
}
