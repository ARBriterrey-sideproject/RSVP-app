import { DashboardGate } from "@/components/dashboard/DashboardGate";
import { GallerySlideshow } from "@/components/dashboard/GallerySlideshow";
import { StaffAuthProvider } from "@/components/dashboard/StaffAuthProvider";

/**
 * Full-screen slideshow of starred gallery photos, for a laptop on a projector
 * or TV (docs/Single_Gallery_Plan.md §7). Any staff account can run it: the
 * rules let staff read starred photos only, and a photo is starred by the
 * couple, so nothing unvetted reaches the screen.
 */
export default function SlideshowPage() {
  return (
    <StaffAuthProvider>
      <DashboardGate>
        <GallerySlideshow />
      </DashboardGate>
    </StaffAuthProvider>
  );
}
