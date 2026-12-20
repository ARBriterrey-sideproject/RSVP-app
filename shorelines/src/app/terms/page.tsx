import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { COUPLE, resolveTier, tierCode } from "@/content/wedding";
import { TERMS_CONTACT, TERMS_RETENTION_DATE } from "@/lib/terms";

/**
 * The terms a guest accepts on /photos. A plain scrolling document, not an
 * AppShell screen: it's long-form reading, and it is reached from a link
 * rather than a tab, so there is no tab bar to keep room for.
 *
 * The copy is all in the `terms` catalogue namespace. Two facts are composed
 * into it rather than written out — the couple's names (from COUPLE) and the
 * retention date (TERMS_RETENTION_DATE, a PLACEHOLDER pending counsel; see
 * src/lib/terms.ts). The contact route is TERMS_CONTACT, also a placeholder.
 *
 * Bullet counts per section are fixed here, matching the catalogue keys.
 */
const SECTIONS = [
  { id: "uploading", bullets: 5 },
  { id: "gallery", bullets: 3 },
  { id: "children", bullets: 2 },
  { id: "phone", bullets: 2 },
  { id: "conduct", bullets: 2 },
] as const;

export default async function TermsPage({ searchParams }: PageProps<"/terms">) {
  const params = await searchParams;
  const tier = resolveTier(params.tier);
  const code = tierCode(tier);
  const t = await getTranslations("terms");
  const locale = await getLocale();

  const date = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${TERMS_RETENTION_DATE}T00:00:00Z`));
  const couple = `${COUPLE.partnerB} & ${COUPLE.partnerA}`;

  return (
    <main className="min-h-dvh w-full bg-sand">
      <div className="mx-auto w-full max-w-content px-6 pt-8 pb-16">
        <Link
          href={`/photos?tier=${code}`}
          className="font-sans text-[13px] font-medium text-deeptide"
        >
          {t("back")}
        </Link>

        <h1 className="mt-5 font-serif text-3xl text-deeptide">{t("title")}</h1>
        <p className="mt-2 font-sans text-[13.5px] leading-relaxed text-driftwood-soft">
          {t("intro", { couple })}
        </p>

        {SECTIONS.map(({ id, bullets }) => (
          <section key={id} className="mt-8">
            <h2 className="font-serif text-xl text-deeptide">{t(`${id}.title`)}</h2>
            <ul className="mt-3 list-disc space-y-2 pl-5 font-sans text-[13.5px] leading-relaxed text-driftwood marker:text-deeptide/40">
              {Array.from({ length: bullets }, (_, i) => (
                <li key={i}>{t(`${id}.b${i + 1}`, { date })}</li>
              ))}
            </ul>
          </section>
        ))}

        <section className="mt-8">
          <h2 className="font-serif text-xl text-deeptide">{t("contact.title")}</h2>
          <p className="mt-3 font-sans text-[13.5px] leading-relaxed text-driftwood">
            {t("contact.body")}
          </p>
          <Link
            href={`${TERMS_CONTACT.href}?tier=${code}`}
            className="mt-3 inline-block font-sans text-[13px] font-medium text-deeptide underline underline-offset-4"
          >
            {t("contact.link")}
          </Link>
        </section>
      </div>
    </main>
  );
}
