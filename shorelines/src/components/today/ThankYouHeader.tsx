"use client";

/**
 * Today's header once the last event has ended: the couple's thank-you, over
 * the morning after. Gopalpur faces east, so the sun really does come up out
 * of the sea there.
 *
 * The words sit on the dark sky and the drawing starts below them in the
 * colour the sky ends on, so a long name or a longer language pushes the scene
 * down instead of running text across the bright part.
 */

import { useTranslations } from "next-intl";
import { ScallopEdge } from "@/components/rsvp/ui";
import { COUPLE } from "@/content/wedding";

/** One palm leaf, from the crown outwards, arching up and then hanging. */
const FROND = "M0 0 C10 -17 36 -20 54 3 C37 -9 15 -8 0 0Z";
/** Each leaf's tilt; the left side is mirrored so both sides hang down. */
const FRONDS = [
  ...[-58, -24, 8, 40].map((angle) => `rotate(${angle})`),
  ...[-44, -12, 20, 50].map((angle) => `scale(-1 1) rotate(${angle})`),
];

/** The sun's track on the water: [y, half-width], shorter towards the shore. */
const GLINTS = [
  [6, 46],
  [13, 34],
  [21, 40],
  [30, 24],
  [40, 28],
  [51, 14],
] as const;

export function ThankYouHeader({
  guestName,
  remote,
  region,
}: {
  guestName: string | null | undefined;
  /** They replied but couldn't come, so they aren't thanked for coming. */
  remote: boolean;
  region: string;
}) {
  const t = useTranslations("today.thanks");
  const title = remote ? "remoteTitle" : "title";

  return (
    <header className="relative left-1/2 w-screen -translate-x-1/2 overflow-hidden bg-deeptide">
      <div className="bg-linear-to-b from-tideline to-deeptide pb-2 pt-[max(56px,env(safe-area-inset-top))]">
        <div className="mx-auto w-full max-w-content px-6">
          <h1 className="max-w-[330px] text-balance font-display text-[44px] leading-[1.08] text-foam md:max-w-none">
            {guestName
              ? t(`${title}WithName`, { name: guestName })
              : t(title)}
          </h1>
          <p className="mt-3.5 max-w-[310px] font-sans text-[15px] leading-[1.6] text-foam/90 md:max-w-[440px]">
            {remote ? t("remoteBody", { region }) : t("body")}
          </p>
          <p className="mt-3 font-display text-[27px] leading-tight text-horizon">
            {COUPLE.partnerB} & {COUPLE.partnerA}
          </p>
        </div>
      </div>

      <div
        aria-hidden
        className="relative h-[210px] overflow-hidden bg-[linear-gradient(to_bottom,var(--color-deeptide)_0%,var(--color-shallows)_34%,var(--color-horizon)_56%,var(--color-warmgold)_66%)]"
      >
        <div className="animate-sunrise absolute bottom-[26px] left-1/2 size-[92px] -translate-x-1/2">
          <div className="absolute -inset-[86px] rounded-full bg-[radial-gradient(circle,rgba(255,236,200,0.75)_0%,rgba(255,236,200,0.28)_38%,transparent_68%)]" />
          <div className="absolute inset-0 rounded-full bg-[#fff1d2]" />
        </div>

        <div className="absolute inset-x-0 bottom-0 h-[72px] bg-linear-to-b from-shallows-bright to-deeptide">
          <svg
            viewBox="-60 0 120 60"
            className="absolute left-1/2 top-0 h-[60px] w-[120px] -translate-x-1/2"
          >
            {GLINTS.map(([y, half]) => (
              <path
                key={y}
                d={`M${-half} ${y} H${half}`}
                stroke="#fff1d2"
                strokeWidth="2"
                strokeLinecap="round"
                opacity={0.85 - y * 0.009}
              />
            ))}
          </svg>
        </div>

        <div className="absolute inset-x-0 bottom-0 mx-auto h-full w-full max-w-content">
          <svg
            viewBox="0 0 130 190"
            className="absolute -bottom-1 right-0 h-[190px] w-[130px] fill-tideline"
          >
            <path d="M104 190 C99 142 90 100 71 57 L75 55 C97 98 108 142 115 190Z" />
            <g transform="translate(73 56)">
              {FRONDS.map((transform) => (
                <path key={transform} d={FROND} transform={transform} />
              ))}
            </g>
          </svg>
        </div>
      </div>

      <ScallopEdge className="text-sand" />
    </header>
  );
}
