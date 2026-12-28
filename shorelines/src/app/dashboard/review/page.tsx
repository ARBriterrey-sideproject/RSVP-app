import { DashboardGate } from "@/components/dashboard/DashboardGate";
import { PhotographerReview } from "@/components/dashboard/PhotographerReview";
import { StaffAuthProvider } from "@/components/dashboard/StaffAuthProvider";

/**
 * Approving the official photographers' shots before their originals are
 * uploaded (docs/face-search/Camera_Relay.md). A standalone page because it
 * wants a whole laptop or tablet screen and keyboard shortcuts, not a panel.
 * Reviewer rank (`reviewOfficialShots`): the `photographer` role at the venue
 * laptop and everyone above it; the rules and the callable enforce it.
 */
export default function ReviewPage() {
  return (
    <StaffAuthProvider>
      <DashboardGate>
        <PhotographerReview />
      </DashboardGate>
    </StaffAuthProvider>
  );
}
