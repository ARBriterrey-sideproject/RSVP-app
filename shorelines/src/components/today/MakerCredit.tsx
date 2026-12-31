"use client";

/**
 * Who made the app, and how to ask them for one. Last on Today, and only after
 * the wedding, so it never competes with anything a guest needs on the day.
 *
 * In ARBriterrey's own green and gold, cut like the hexagon in its mark, so
 * that the "we" here reads as the maker and not the couple.
 */

import Image from "next/image";
import { useTranslations } from "next-intl";
import { COUPLE, type MakerConfig } from "@/content/wedding";

/** The mark's hexagon, stretched: a panel with its four corners cut. */
const CUT_CORNERS =
  "polygon(28px 0, calc(100% - 28px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 28px) 100%, 28px 100%, 0 calc(100% - 16px), 0 16px)";

export function MakerCredit({ maker }: { maker: MakerConfig }) {
  const t = useTranslations("today.maker");
  const couple = `${COUPLE.partnerB} & ${COUPLE.partnerA}`;
  const mailto = `mailto:${maker.contactEmail}?subject=${encodeURIComponent(t("subject"))}`;
  const focus =
    "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-arb-gold";

  return (
    <section className="px-6 pb-6 pt-4">
      <div
        className="bg-arb-green px-7 pb-8 pt-7 text-foam"
        style={{ clipPath: CUT_CORNERS }}
      >
        <div className="flex items-center gap-3">
          <Image
            src="/images/arbriterrey-mark.svg"
            alt=""
            width={38}
            height={42}
            unoptimized
          />
          <p className="font-arb text-[21px] leading-none text-arb-gold">
            ARBriterrey
          </p>
        </div>
        <h2 className="mt-6 font-sans text-[20px] font-medium leading-snug">
          {t("title")}
        </h2>
        <p className="mt-2 max-w-[46ch] font-sans text-[14.5px] leading-[1.6] text-foam/80">
          {t("body", { couple })}
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-3">
          <a
            href={mailto}
            className={`inline-flex min-h-11 items-center bg-arb-gold px-6 font-sans text-[15px] font-medium text-arb-green transition-opacity active:opacity-80 ${focus}`}
          >
            {t("cta")}
          </a>
          {/* Spelled out too: a phone with no mail app does nothing on tap. */}
          <span className="select-all font-sans text-[14.5px] text-arb-gold">
            {maker.contactEmail}
          </span>
        </div>
      </div>
    </section>
  );
}
