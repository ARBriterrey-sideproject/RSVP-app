/**
 * The one QR code for every table card, sign and invitation insert (setup doc
 * §6.1.2, docs/face-search/Gallery_Extras.md). It opens the Photos tab with
 * `?src=qr`, which is how a scan is told apart from a tap on the tab bar in
 * the activity counts.
 *
 * Pure string work, so it's unit-tested without a browser; the dashboard
 * feeds it the SVG the `qrcode` package draws.
 */

export function photosQrUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/photos?src=qr`;
}

/**
 * The address printed under the code, for a guest whose camera won't scan.
 * Without the protocol or `?src=qr`: it's for typing, and a typed visit isn't
 * a scan.
 */
export function photosQrCaption(origin: string): string {
  return `${origin.replace(/^https?:\/\//, "").replace(/\/+$/, "")}/photos`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Wraps the code in a print-ready poster: dark on plain white, the code on
 * top with its quiet zone intact, and two lines of text under it. Sized in
 * millimetres so it prints at a size that scans from arm's length (the setup
 * doc's rule of thumb is 3 cm or more a side; this is 6 cm) without anyone
 * having to scale it.
 *
 * `qrSvg` is `QRCode.toString(url, { type: "svg", ... })`: one `<svg>` with a
 * square `viewBox`. It is nested as-is rather than re-drawn.
 */
export function composeQrPoster(
  qrSvg: string,
  lines: { heading: string; address: string },
  widthMm = 60
): string {
  const size = Number(/viewBox="0 0 (\d+(?:\.\d+)?) /.exec(qrSvg)?.[1]);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error("Not a QR code SVG");
  }
  const headingSize = size * 0.07;
  const addressSize = size * 0.055;
  // Baselines sit below the code's own quiet zone, never inside it: the
  // first line's ascent starts where the code's square ends.
  const headingY = size + headingSize;
  const addressY = headingY + addressSize * 1.7;
  const height = addressY + size * 0.05;
  const heightMm = (widthMm * height) / size;

  const inner = qrSvg
    .replace(/<\?xml[^>]*>/, "")
    .replace("<svg ", `<svg x="0" y="0" width="${size}" height="${size}" `);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthMm}mm" height="${heightMm.toFixed(2)}mm" viewBox="0 0 ${size} ${height.toFixed(3)}">`,
    `<rect width="${size}" height="${height.toFixed(3)}" fill="#ffffff"/>`,
    inner,
    `<text x="${size / 2}" y="${headingY.toFixed(3)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="${headingSize.toFixed(3)}" fill="#000000">${escapeXml(lines.heading)}</text>`,
    `<text x="${size / 2}" y="${addressY.toFixed(3)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="${addressSize.toFixed(3)}" fill="#000000">${escapeXml(lines.address)}</text>`,
    `</svg>`,
  ].join("");
}
