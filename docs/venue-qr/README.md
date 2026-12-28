# Shubham & Amruta · Venue QR

**Permanent print address** — `https://amrutashubham.com/join`

Use this exact URL on both faces of every venue sign. Keep it working through the gallery period. Change the destination in the app if needed. The family invitation remains household-specific and separate.

**Open release issue, 22 December 2026** — The live address redirected to `https://www.amrutashubham.com/join` and returned HTTP 404. Both faces decoded correctly from all three PDF exports. The live flow and physical proof still need testing.

## Printer handoff

Choose one format. Print at actual size on matte stock. Each finished portrait face measures 105 × 148 mm (about 4.1 × 5.8 in). Keep the white space around the QR intact.

| File | Use |
| --- | --- |
| [Tent.pdf](Tent.pdf) | One freestanding tent. Print one side on larger stock, trim 3 mm from each edge to 105 × 296 mm, then score across the centre at 148 mm and fold with artwork outside. The inverted back is intentional. |
| [A5.pdf](A5.pdf) | Two A5 portrait pages. Print separately and trim to the crop marks for a two-sided holder. |
| [Panels.pdf](Panels.pdf) | Front and back for a print shop template. Each page has 3 mm bleed beyond trim. |
| [Preview.png](Preview.png) | Side-by-side proof for visual approval. |
| [join.svg](join.svg) | Standalone vector QR for other signs. |

## Required app behaviour

The integration branch at `fc56c1a` defaults to Today in `shorelines/src/app/join/page.tsx`. The gallery dashboard separately generates `/photos?src=qr`. Neither is a complete substitute for the printed flow. Use the supplied artwork for print.

1. Serve bare `/join` on the canonical host. Reuse the existing JoinScreen for Google or phone OTP. Restore existing verified sessions and retain the configured poll check-in and household matching. Scanning must never submit an RSVP.
2. For bare visits, send guests to `/photos?src=qr` after sign-in when uploads or gallery viewing are open. Use the same live configuration and time checks as `shorelines/src/app/photos/page.tsx`. If both are closed, show Today with the schedule. Keep the existing safe explicit `next` destinations for in-app links.
3. Keep navigation to Today and polls available. Respect upload, gallery, consent and download settings. The sign-in step means the printed route requires an account even though direct Photos allows anonymous sessions.
4. Preserve the PhotosScreen once-per-tab QR event. It measures arrivals at Photos via this route, including typed visits. It cannot distinguish a camera scan from typing the printed URL. Do not count a closed-gallery fallback as a gallery open.
5. Point both dashboard print downloads at the permanent address before regenerating signs. Check InviteLinksPanel and GalleryActivityPanel. Keep staging URLs out of printed assets.

## Before placing cards on tables

- [ ] Scan both sides of a full-size proof on iPhone and Android in venue lighting. Confirm the printed URL and the final page load over mobile data without a 404 or redirect loop.
- [ ] Test Google and phone OTP from signed-out browsers. Re-scan while signed in and confirm the session survives and no duplicate walk-in or RSVP is created.
- [ ] Test uploads only, gallery only and both closed. Confirm guests can reach the schedule and polls from the landing screen. Test an explicit return link from polls too.
- [ ] Confirm gallery QR activity after arrival and check a refresh does not double-count in the same tab.
- [ ] Repeat the bare URL scan on production after deployment. If gallery launch slips, keep /join working with Today as the fallback.
