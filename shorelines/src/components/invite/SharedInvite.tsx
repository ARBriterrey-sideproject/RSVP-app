"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { doc, getDoc } from "firebase/firestore";
import {
  DESTINATION,
  LOGISTICS,
  formatEventWhen,
  isTier,
  mapsUrl,
  weddingDateRangeLabel,
  type Tier,
  type WeddingConfig,
} from "@/content/wedding";
import { getFirebase } from "@/lib/firebase/client";
import { eventCopy, override } from "@/i18n/weddingCopy";
import { useLocaleTag } from "@/i18n/useLocaleTag";
import {
  isShareCode,
  rememberFamilyCode,
  settleFamilyCode,
} from "@/lib/guest/familyVisit";
import { inferTier } from "@/lib/wedding/inferTier";
import { inviteDays } from "@/lib/wedding/inviteDays";
import { AppShell } from "@/components/layout/AppShell";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { Card, GROUP_GAP, PlainList, SectionHeading } from "@/components/levels";
import { DayList } from "@/components/schedule/ScheduleDays";
import { FamilyInviteOnboarding } from "@/components/invite/FamilyInviteOnboarding";

/**
 * The read-only invitation behind a family QR.
 *
 * Deliberately has no RSVP anywhere on it. That is the whole design: the
 * duplicate-reply problem isn't solved by warning people off a second form,
 * it's solved by handing them a page that has no form to fill. Everything a
 * guest travelling with the family actually needs — the days, the times, the
 * dress codes, where to go — is here; the reply itself is shown as settled
 * fact, in someone else's name.
 *
 * It sits inside the same `AppShell` as Schedule and Today, so a relative who
 * arrived by QR can reach the rest of the app from the tab bar ("one app, one
 * link"). No tab is highlighted: this page isn't one of them, and the RSVP tab
 * is left out (`hideRsvp`) — a bar that links to the form would undo the point
 * of a page that has none.
 *
 * Read client-side rather than on the server because there is no Admin SDK in
 * the Next app; the open `get` rule on `invites/{code}` is what makes it work,
 * and the code being unguessable is what makes that safe.
 */
export function SharedInvite({
  shareCode,
  config,
  live,
  photosTab,
}: {
  shareCode: string;
  /**
   * Live config from the server page. The invite document itself is still read
   * client-side — only the reply is per-guest and it needs the browser's open
   * `get` on `invites/{code}` — but the *times* around it are the couple's
   * current ones, merged before this component ever renders.
   */
  config: WeddingConfig;
  /** Tab-bar phase flags, resolved on the server like every other screen's. */
  live: boolean;
  photosTab: boolean;
}) {
  const t = useTranslations("shared");
  const invite = useInvite(shareCode, config);

  // This device has now been handed a family's reply: remember which, so the
  // rest of the app stops offering it a form of its own. Only once the invite
  // really resolved — a mistyped code must not plant one. See familyVisit.ts.
  const resolved = invite !== "loading" && invite !== "missing";
  useEffect(() => {
    if (resolved && isShareCode(shareCode)) rememberFamilyCode(shareCode);
  }, [resolved, shareCode]);

  // No tier yet (loading, or nothing found) means no tab bar: AppShell only
  // draws it once it has a tier to build the links from.
  if (invite === "loading") {
    return (
      <AppShell tab="none" live={live} photosTab={photosTab}>
        <p className="px-6 py-20 text-center font-sans text-sm text-driftwood-soft">
          {t("loading")}
        </p>
      </AppShell>
    );
  }

  if (invite === "missing") {
    return (
      <AppShell tab="none" live={live} photosTab={photosTab}>
        <div className="mx-auto w-full max-w-content px-6 py-20 text-center">
          <h1 className="font-display text-[38px] leading-none text-deeptide">
            {t("missingTitle")}
          </h1>
          <p className="mt-3 font-sans text-sm leading-[1.7] text-driftwood-soft">
            {t("missingBody")}
          </p>
          <Link
            href="/"
            className="mt-6 inline-block rounded-pill border border-deeptide/50 px-6 py-3 font-sans text-[14.5px] font-medium leading-none text-deeptide"
          >
            {t("goToInvitation")}
          </Link>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      tab="none"
      tier={invite.tier}
      live={live}
      photosTab={photosTab}
      hideRsvp
    >
      <InviteBody invite={invite} config={config} />
    </AppShell>
  );
}

function InviteBody({ invite, config }: { invite: Invite; config: WeddingConfig }) {
  const t = useTranslations("shared");
  const tWedding = useTranslations("wedding");
  const tSchedule = useTranslations("schedule");
  const tCommon = useTranslations("common");
  const tag = useLocaleTag();

  const { events, attending, notOnReply, days } = useMemo(
    () => inviteDays(invite.tier, invite.perEventAttendance, config),
    [invite.tier, invite.perEventAttendance, config]
  );

  const named = invite.party.filter((m) => m.name.trim().length > 0);
  const host = named[0]?.name.trim();

  return (
    <>
      {/* Same header treatment as Schedule / Today / Upcoming. */}
      <header className="flex-none px-6 pb-4 pt-[max(28px,env(safe-area-inset-top))]">
        <h1 className="font-display text-[36px] leading-none text-deeptide">
          {t("title")}
        </h1>
        <p className="mt-1.5 font-sans text-[13px] text-driftwood-soft">
          {weddingDateRangeLabel(tag)} ·{" "}
          {override(tWedding, "destination.label", DESTINATION.label)}
        </p>
      </header>

      <div
        className="flex-1 scroll-smooth overflow-y-auto px-6 pt-1.5"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        <Card>
          <SectionHeading className="mb-2">{t("eyebrow")}</SectionHeading>
          <p className="font-sans text-[14px] leading-[1.6] text-driftwood">
            {host
              ? /* Keyed off the party size, not how many names were typed —
                   unnamed seats are still people this reply covers. The name
                   is emphasised through rich text so the translator keeps
                   control of where in the sentence it lands. */
                t.rich("repliedByHost", {
                  name: host,
                  count: invite.partySize,
                  strong: (chunks) => <span className="font-medium">{chunks}</span>,
                })
              : t("repliedAnonymous")}{" "}
            <span className="text-driftwood-soft">{t("nothingToFill")}</span>
          </p>

          {named.length > 0 && (
            <p className="mt-2.5 font-sans text-xs leading-[1.6] text-driftwood-soft">
              {t("replyingFor", {
                names: listNames(
                  named.map((m) => m.name.trim()),
                  tag
                ),
                extra: invite.partySize - named.length,
              })}
            </p>
          )}
        </Card>

        <section className={GROUP_GAP}>
          <SectionHeading>
            {attending.length === events.length ? t("theDays") : t("yourDays")}
          </SectionHeading>
          <DayList
            days={days}
            timeZone={config.dates.timeZone}
            mainEventLabel={tSchedule("mainEvent")}
          />
        </section>

        {attending.length > 0 && notOnReply.length > 0 && (
          <section className={GROUP_GAP}>
            <SectionHeading>{t("notOnReply")}</SectionHeading>
            <PlainList>
              {notOnReply.map((event) => (
                <div
                  key={event.id}
                  className="flex items-baseline gap-3 py-2.5 font-sans"
                >
                  <span className="flex-1 text-[14px] leading-tight text-driftwood-soft">
                    {eventCopy(tWedding, event).name}
                  </span>
                  <span className="flex-none text-xs tabular-nums text-driftwood-faint">
                    {formatEventWhen(event.startsAt, tag)}
                  </span>
                </div>
              ))}
            </PlainList>
          </section>
        )}

        <section className={GROUP_GAP}>
          <SectionHeading>{t("gettingThere")}</SectionHeading>

          {/* Station and airport names stay Latin, same as the landing: a guest
              matches them against a ticket or a signboard. */}
          <div className="flex flex-col gap-3">
            <InfoCard
              title={t("trainTo", { station: LOGISTICS.station.name })}
              description={override(
                tWedding,
                "logistics.station.note",
                LOGISTICS.station.note
              )}
            />
            <InfoCard
              title={t("flyInto", {
                code: LOGISTICS.airport.code,
                city: LOGISTICS.airport.name,
              })}
              description={override(
                tWedding,
                "logistics.airport.note",
                LOGISTICS.airport.note
              )}
            />
          </div>

          {events[0] && (
            <a
              href={mapsUrl(events[0])}
              target="_blank"
              rel="noreferrer"
              className="mt-3 block rounded-pill border border-deeptide/50 py-[15px] text-center font-sans text-[14.5px] font-medium leading-none text-deeptide transition-colors hover:bg-deeptide/7"
            >
              {t("openInMaps")}
            </a>
          )}

          <p className="mt-6 text-center font-sans text-[11.5px] leading-[1.6] text-driftwood-faint">
            {host ? t("askHost", { name: host }) : t("askWhoeverShared")}
          </p>
        </section>

        <p className="pt-6 text-center font-sans text-[11px] tracking-wide text-driftwood-faint">
          {tCommon("madeBy")}
        </p>
      </div>

      <FamilyInviteOnboarding host={host} />
    </>
  );
}

function InfoCard({ title, description }: { title: string; description: string }) {
  return (
    <Card>
      <p className="font-sans text-[14.5px] font-medium leading-tight text-driftwood">
        {title}
      </p>
      <p className="mt-1 font-sans text-xs leading-[1.5] text-driftwood-soft">
        {description}
      </p>
    </Card>
  );
}

interface SharedParty {
  name: string;
  ageGroup: string;
}

interface Invite {
  tier: Tier;
  party: SharedParty[];
  partySize: number;
  perEventAttendance: Record<string, boolean>;
}

/**
 * Re-validates everything on the way in. The document is written by the
 * callable, but this route is reachable with any string in the URL, so a miss
 * and a malformed document have to land in the same honest "we can't find that"
 * rather than throwing.
 *
 * `tier` is the one field that may legitimately be absent or unrecognised — it
 * only picks which tab links the shell draws — so a mirror without a usable one
 * is still shown, with the tier worked out from the events it attends.
 */
function useInvite(
  shareCode: string,
  config: WeddingConfig
): Invite | "loading" | "missing" {
  const [state, setState] = useState<Invite | "loading" | "missing">("loading");

  useEffect(() => {
    let live = true;

    (async () => {
      try {
        const { db } = getFirebase();
        const snap = await getDoc(doc(db, "invites", shareCode));
        if (!live) return;

        const data = snap.data();
        if (!snap.exists() || !data) {
          // A read that *succeeded* and found nothing: the invite is gone, so
          // a device that remembered it must stop being sent here. (The catch
          // below shows the same page but never forgets — that is only a bad
          // connection.)
          settleFamilyCode(shareCode, "missing");
          setState("missing");
          return;
        }

        const party = Array.isArray(data.party)
          ? (data.party as Record<string, unknown>[]).map((m) => ({
              name: typeof m?.name === "string" ? m.name : "",
              ageGroup: m?.ageGroup === "child" ? "child" : "adult",
            }))
          : [];

        const stored = (data.perEventAttendance ?? {}) as Record<string, unknown>;
        const perEventAttendance = Object.fromEntries(
          Object.entries(stored).map(([id, v]) => [id, v === true])
        );
        const attendedIds = Object.entries(perEventAttendance)
          .filter(([, going]) => going)
          .map(([id]) => id);

        setState({
          tier: isTier(data.tier)
            ? data.tier
            : inferTier(config.events, attendedIds),
          party,
          partySize:
            typeof data.partySize === "number" ? data.partySize : party.length,
          perEventAttendance,
        });
      } catch {
        if (live) setState("missing");
      }
    })();

    return () => {
      live = false;
    };
  }, [shareCode, config]);

  return state;
}

/**
 * "Asha", "Asha and Ravi", "Asha, Ravi and Meera".
 *
 * `Intl.ListFormat` rather than a hand-joined string: the conjunction and the
 * separators differ by language (Hindi puts "और" where Odia puts "ଏବଂ"), and
 * this is the one place a translated catalogue can't reach — the words sit
 * between values, not around them.
 */
function listNames(names: string[], locale: string): string {
  if (names.length <= 1) return names[0] ?? "";
  return new Intl.ListFormat(locale, {
    style: "long",
    type: "conjunction",
  }).format(names);
}
