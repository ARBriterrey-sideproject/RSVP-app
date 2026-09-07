"use client";

import Image from "next/image";
import { useTranslations } from "next-intl";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { eventInfoCopy } from "@/i18n/weddingCopy";
import type { WeddingEvent } from "@/content/wedding";

/**
 * The one-line version, for the landing's day cards.
 *
 * A popover rather than the schedule's in-place expander: the landing's day
 * list is a tight block of rows with staggered scroll reveals, and pushing rows
 * apart mid-animation looks broken. It also keeps this a leaf client island —
 * the landing itself stays a server component.
 *
 * The image is optional and currently unset for every event. When photographs
 * arrive, set `info.image` in the config and it appears here with no code
 * change.
 */
export function EventInfoPopover({
  event,
  label,
}: {
  event: WeddingEvent;
  label: string;
}) {
  const t = useTranslations("wedding");
  const info = eventInfoCopy(t, event);
  if (!info) return null;

  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        className="flex-none rounded-pill px-2 py-1 font-sans text-[11px] font-medium text-deeptide underline underline-offset-2"
      >
        {label}
      </PopoverTrigger>
      <PopoverContent className="w-[19rem]">
        {info.image ? (
          <div className="relative -m-2.5 mb-0 h-[116px] w-[calc(100%+1.25rem)] overflow-hidden rounded-t-card">
            <Image
              src={info.image}
              alt=""
              fill
              sizes="304px"
              className="object-cover"
            />
          </div>
        ) : null}
        <p className="font-sans text-[13px] leading-[1.6] text-driftwood-soft">
          <span aria-hidden className="mr-1.5">
            {info.emoji}
          </span>
          {info.summary}
        </p>
      </PopoverContent>
    </Popover>
  );
}
