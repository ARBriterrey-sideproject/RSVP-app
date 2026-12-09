"use client";

/**
 * GALLERY ACTIVITY — the setup doc's §6.1.5, plus the table-card QR (§6.1.2).
 * docs/face-search/Gallery_Extras.md.
 *
 * Counts only, from `getGalleryAnalytics`: how many guests came through the
 * QR, opened the gallery, downloaded; how many hearts; how face search is
 * doing; per-day numbers in India time; the most-hearted photos; and where
 * the photo pipeline stands. Tiles and tables, no charts. Couple rank
 * (`viewGalleryAnalytics`).
 *
 * Loaded on open and on Refresh, not live: it reads whole collections, and
 * nobody needs it to tick.
 */

import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { getGalleryAnalytics, type GalleryAnalytics } from "@/lib/firebase/galleryExtras";
import { composeQrPoster, photosQrCaption, photosQrUrl } from "@/lib/gallery/commonQr";
import { PanelNote } from "./panelKit";

const STATUS_LABELS: Record<string, string> = {
  ready: "Ready",
  processing: "Processing",
  failed: "No preview",
  rejected: "Refused at upload",
};

export function GalleryActivityPanel() {
  const [data, setData] = useState<GalleryAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchActivity = useCallback(
    () =>
      getGalleryAnalytics()
        .then((next) => setData(next))
        .catch((cause: unknown) =>
          setError(
            cause instanceof Error && cause.message
              ? cause.message
              : "Couldn't load gallery activity. Check your connection and try again."
          )
        )
        .finally(() => setLoading(false)),
    []
  );

  // `loading` starts true, so the first load needs no state set up front.
  useEffect(() => {
    void fetchActivity();
  }, [fetchActivity]);

  function load() {
    setLoading(true);
    setError(null);
    void fetchActivity();
  }

  return (
    <div className="mt-3 flex flex-col gap-5">
      <PanelNote>
        Counts of what guests do in the gallery. Every &ldquo;guests&rdquo;
        figure counts each person once, however often they did it. The only names
        here are the photo credits people chose, and selfies are never recorded. Days are India time.
      </PanelNote>

      <div className="flex items-center gap-4 font-sans text-[13px]">
        <button
          type="button"
          disabled={loading}
          onClick={load}
          className="font-medium text-deeptide underline underline-offset-4 disabled:opacity-50"
        >
          {loading ? "Loading…" : "Refresh"}
        </button>
        {data ? (
          <span className="text-driftwood-faint">
            As of{" "}
            {new Intl.DateTimeFormat("en-IN", {
              timeZone: "Asia/Kolkata",
              hour: "numeric",
              minute: "2-digit",
              day: "numeric",
              month: "short",
            }).format(new Date(data.generatedAt))}
          </span>
        ) : null}
      </div>

      {error ? <p className="font-sans text-[13px] text-coral-ink">{error}</p> : null}

      {data ? <Activity data={data} /> : null}

      <CommonQr />
    </div>
  );
}

function Activity({ data }: { data: GalleryAnalytics }) {
  const { tiles, days, topFavourites, leaderboard, pipeline } = data;
  const rate =
    tiles.faceSearchSuccessRate === null
      ? "–"
      : `${Math.round(tiles.faceSearchSuccessRate * 100)}%`;

  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
        <Tile label="Guests via the QR" value={tiles.guestsViaQr} />
        <Tile label="Guests who opened the gallery" value={tiles.guestsOpenedGallery} />
        <Tile label="Guests who downloaded" value={tiles.guestsDownloaded} />
        <Tile
          label="Downloads"
          value={tiles.downloads}
          note={`${tiles.downloadsWeb} standard · ${tiles.downloadsOriginal} full size`}
        />
        <Tile
          label="Favourites"
          value={tiles.favourites}
          note={`from ${tiles.guestsFavouriting} ${tiles.guestsFavouriting === 1 ? "guest" : "guests"}`}
        />
        <Tile
          label="Face searches"
          value={tiles.faceSearches}
          note={`by ${tiles.faceSearchGuests} ${tiles.faceSearchGuests === 1 ? "guest" : "guests"}`}
        />
        <Tile
          label="Searches that found photos"
          value={rate}
          note="Found at least one, not necessarily the right ones"
        />
      </div>

      <section>
        <h3 className="font-sans text-[12px] font-medium uppercase tracking-[0.16em] text-driftwood-faint">
          By day
        </h3>
        {days.length === 0 ? (
          <Empty>Nothing yet.</Empty>
        ) : (
          <Table
            head={["Day", "Uploads", "Downloads", "Searches", "Found photos"]}
            rows={days.map((row) => [
              formatDay(row.day),
              row.uploads,
              row.downloads,
              row.searches,
              row.searches ? `${Math.round((row.searchSuccesses / row.searches) * 100)}%` : "–",
            ])}
          />
        )}
      </section>

      <section>
        <h3 className="font-sans text-[12px] font-medium uppercase tracking-[0.16em] text-driftwood-faint">
          Most-loved photographers
        </h3>
        <p className="mt-1 font-sans text-[12px] leading-snug text-driftwood-soft">
          Only staff see this; guests are never shown a ranking. Hearts on
          photos in the gallery, not counting anyone hearting their own.
        </p>
        {leaderboard.length === 0 ? (
          <Empty>No hearts on a named photo yet.</Empty>
        ) : (
          <Table
            head={["Photographer", "Hearts", "From guests", "Photos"]}
            rows={leaderboard.map((row, i) => [
              `${i + 1}. ${row.name ?? "No name given"}${row.official ? " (official)" : ""}`,
              row.hearts,
              row.fans,
              row.photos,
            ])}
          />
        )}
      </section>

      <section>
        <h3 className="font-sans text-[12px] font-medium uppercase tracking-[0.16em] text-driftwood-faint">
          Most favourited
        </h3>
        {topFavourites.length === 0 ? (
          <Empty>No hearts yet.</Empty>
        ) : (
          <ol className="mt-2 grid grid-cols-4 gap-1.5 sm:grid-cols-5 md:grid-cols-8">
            {topFavourites.map((photo) => (
              <li
                key={photo.photoId}
                title={photo.credit ? `by ${photo.credit}` : undefined}
                className="relative aspect-square overflow-hidden rounded-[6px] bg-shell"
              >
                {photo.thumbUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
                  <img
                    src={photo.thumbUrl}
                    alt=""
                    loading="lazy"
                    className={`h-full w-full object-cover ${photo.visible ? "" : "opacity-40"}`}
                  />
                ) : null}
                <span className="absolute inset-x-0 bottom-0 bg-driftwood/70 px-1 py-0.5 text-center font-sans text-[10.5px] text-foam">
                  {photo.hearts} ♥{photo.visible ? "" : " · hidden"}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section>
        <h3 className="font-sans text-[12px] font-medium uppercase tracking-[0.16em] text-driftwood-faint">
          Photo pipeline
        </h3>
        <Table
          head={["", "Photos"]}
          rows={[
            ["Uploaded, all told", pipeline.total],
            ...Object.entries(pipeline.status)
              .sort((a, b) => b[1] - a[1])
              .map(([status, count]) => [STATUS_LABELS[status] ?? status, count]),
            ["In the gallery (approved)", pipeline.approved],
            ["Waiting for approval", pipeline.awaitingApproval],
            ["Hidden", pipeline.hidden],
          ]}
        />
        {pipeline.faceStatus ? (
          <Table
            head={["Face indexing", "Photos"]}
            rows={Object.entries(pipeline.faceStatus)
              .sort((a, b) => b[1] - a[1])
              .map(([status, count]) => [status, count])}
          />
        ) : null}
      </section>
    </>
  );
}

function formatDay(day: string): string {
  // Noon, so the India-time day can't slip a date either way when formatted.
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(new Date(`${day}T12:00:00+05:30`));
}

function Tile({ label, value, note }: { label: string; value: number | string; note?: string }) {
  return (
    <div className="rounded-card bg-white p-3 ring-1 ring-hairline/50">
      <p className="font-sans text-[12px] font-medium leading-snug text-driftwood">{label}</p>
      <p className="mt-1 font-serif text-[22px] leading-none text-driftwood">{value}</p>
      {note ? (
        <p className="mt-1 font-sans text-[11px] leading-snug text-driftwood-soft">{note}</p>
      ) : null}
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="mt-2 overflow-x-auto rounded-card bg-white ring-1 ring-hairline/50">
      <table className="w-full font-sans text-[12.5px] text-driftwood">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-[0.08em] text-driftwood-faint">
            {head.map((cell, i) => (
              <th key={i} className={`px-3 py-2 font-medium ${i ? "text-right" : ""}`}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r} className="border-t border-hairline/40">
              {row.map((cell, i) => (
                <td key={i} className={`px-3 py-1.5 ${i ? "text-right tabular-nums" : ""}`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-2 rounded-card border border-dashed border-hairline-dashed px-3.5 py-3 font-sans text-[13px] text-driftwood-faint">
      {children}
    </p>
  );
}

/**
 * The one QR for every table card and sign. Built from this page's own
 * origin, so it points at whichever site the couple are signed in to — check
 * that's the live address before printing a batch.
 */
function CommonQr() {
  const [poster, setPoster] = useState<{ svg: string; url: string } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const origin = window.location.origin;
    const url = photosQrUrl(origin);
    QRCode.toString(url, { type: "svg", errorCorrectionLevel: "H", margin: 4 })
      .then((qr) =>
        setPoster({
          url,
          svg: composeQrPoster(qr, {
            heading: "Scan to find your photos",
            address: photosQrCaption(origin),
          }),
        })
      )
      .catch(() => setError(true));
  }, []);

  function download() {
    if (!poster) return;
    const blob = new Blob([poster.svg], { type: "image/svg+xml" });
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = "photos-qr.svg";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
  }

  return (
    <section className="rounded-card bg-card px-4 py-4">
      <h3 className="font-sans text-[14px] font-medium text-driftwood">The table-card QR</h3>
      <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">
        One code for every table card, sign and insert. It opens the Photos tab,
        and each scan counts toward &ldquo;Guests via the QR&rdquo; above. Print
        it dark on a plain light background, at least 3 cm a side. Test it on an
        iPhone, an Android phone and inside WhatsApp before printing a batch.
      </p>
      {error ? (
        <p className="mt-3 font-sans text-[12px] text-coral-ink">Couldn&apos;t draw the code.</p>
      ) : poster ? (
        <div className="mt-3 flex items-center gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element -- a local data URI */}
          <img
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(poster.svg)}`}
            alt={`QR code for ${poster.url}`}
            className="h-32 w-auto rounded-[6px] bg-white"
          />
          <div className="min-w-0">
            <p className="break-all font-sans text-[12px] text-driftwood-soft">{poster.url}</p>
            <button
              type="button"
              onClick={download}
              className="mt-2 rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam"
            >
              Download SVG for print
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
