import Image from "next/image";

/**
 * A venue card: an optional photo, the name, and one tap to Google Maps.
 *
 * Lives here rather than inside `InviteLanding` because `/today`'s "Getting
 * there" card renders the same thing — the couple asked for the two to match,
 * and two copies of a card is two places to fix a crop. The image is the
 * couple's own listing photo, not a stock shot.
 *
 * There is no default photo. `public/images/resort.jpg` was deleted when the
 * couple dropped the Gopalpur Resort picture (fb404ac) and every event moved
 * to OTDC Panthanivas, so a default pointing at it renders a broken image. Pass
 * `image` only once a photo of the actual venue is committed under /public.
 *
 * `href` is always built by `mapsUrl()`, never by hand: it prefers the place's
 * CID over its address, which is what stops "Get directions" opening a search
 * results page instead of the resort.
 */
export function LocationCard({
  href,
  name,
  directionsLabel,
  image,
  subtitle,
  priority = false,
}: {
  href: string;
  name: string;
  directionsLabel: string;
  /** Path under /public. Omit for a photo-less card. */
  image?: string;
  /** Optional line under the name — what this venue is to the reader. */
  subtitle?: string;
  /**
   * Opt in only where this card lands *inside* the first viewport. On `/today`
   * it does — the countdown band, two short cards and then the photo — so the
   * browser measures it as the LCP element and Next warns about the lazy load.
   * On the landing the same card sits far down in "Travel & stay", where
   * preloading it would compete with the hero for no gain. Hence a prop rather
   * than a default: the answer differs per caller.
   */
  priority?: boolean;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="group block overflow-hidden rounded-card bg-card"
    >
      {image && (
        <div className="relative w-full" style={{ height: 140 }}>
          <Image
            src={image}
            alt={name}
            fill
            sizes="(min-width: 480px) 420px, 100vw"
            priority={priority}
            className="object-cover"
          />
        </div>
      )}
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div className="min-w-0">
          <p className="font-sans text-[14.5px] font-medium leading-tight text-driftwood">
            {name}
          </p>
          {subtitle && (
            <p className="mt-1 font-sans text-xs leading-[1.5] text-driftwood-soft">
              {subtitle}
            </p>
          )}
        </div>
        <span className="flex-none font-sans text-xs font-medium text-deeptide underline underline-offset-2 group-hover:no-underline">
          {directionsLabel}
        </span>
      </div>
    </a>
  );
}
