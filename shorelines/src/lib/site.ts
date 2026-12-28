/** The guests' site. Everything printed or indexed names this address. */
export const SITE_URL = "https://amrutashubham.com";

/**
 * What every printed venue QR encodes. It's the live address rather than the
 * page's own origin, so a code downloaded from staging or a preview can't end
 * up on a table card. Permanent once printed: change where a scan lands in
 * `joinDestination`, never this.
 */
export const VENUE_JOIN_URL = `${SITE_URL}/join`;
