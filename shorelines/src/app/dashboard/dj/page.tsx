import { DashboardGate } from "@/components/dashboard/DashboardGate";
import { DjDisplay } from "@/components/dashboard/DjDisplay";
import { StaffAuthProvider } from "@/components/dashboard/StaffAuthProvider";
import { getLiveWeddingSnapshot } from "@/lib/wedding/live";

/**
 * The DJ display: the song queue full-screen, for the booth. Same sign-in and
 * gate as /dashboard (it sits under its layout, so it's noindex too); the
 * display itself checks `viewSongRequests`.
 *
 * Read fresh, like the dashboard, so an admin switching a queue off or lifting
 * the cutoff shows here on the next load rather than up to a minute later.
 */
export const dynamic = "force-dynamic";

export default async function DjPage() {
  const { config, overlay } = await getLiveWeddingSnapshot({ fresh: true });

  return (
    <StaffAuthProvider>
      <DashboardGate>
        <DjDisplay config={config} overlay={overlay} />
      </DashboardGate>
    </StaffAuthProvider>
  );
}
