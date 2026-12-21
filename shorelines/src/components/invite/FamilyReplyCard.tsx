"use client";

/**
 * "You're on your family's reply" — the card a remembered family device sees
 * where everyone else is offered a way into /rsvp. One component so the Today
 * screen and the landing say the same thing in the same words; each caller
 * wraps it in its own surface (a `Card` there, the landing's foam panel here).
 *
 * Strings live under `upcoming.reply.family` — see `familyVisit.ts` for why a
 * device is shown this at all.
 */

import Link from "next/link";
import { useTranslations } from "next-intl";

export function FamilyReplyCard({ code }: { code: string }) {
  const t = useTranslations("upcoming");
  return (
    <>
      <p className="font-sans text-[14px] font-medium leading-[1.4] text-deeptide">
        {t("reply.family.heading")}
      </p>
      <p className="mt-1.5 font-sans text-[13px] leading-[1.55] text-driftwood-soft">
        {t("reply.family.body")}
      </p>
      <Link
        href={`/i/${code}`}
        className="mt-3.5 block rounded-pill bg-deeptide px-3 py-3 text-center font-sans text-[13px] font-medium text-foam"
      >
        {t("reply.family.cta")}
      </Link>
    </>
  );
}
