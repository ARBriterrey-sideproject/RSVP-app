import { redirect } from "next/navigation";

/**
 * Temporary: the printed venue QR points here, and the real sign-in page is
 * still on integration/all-features. Until that ships, a scan opens Today
 * instead of a 404. Replace this file with that branch's version when merging.
 */
export default function JoinPage() {
  redirect("/today?tier=f");
}
