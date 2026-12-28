import { CameraGate } from "@/components/dashboard/CameraGate";
import { StaffAuthProvider } from "@/components/dashboard/StaffAuthProvider";

export default function CameraPage() {
  return (
    <StaffAuthProvider>
      <CameraGate />
    </StaffAuthProvider>
  );
}
