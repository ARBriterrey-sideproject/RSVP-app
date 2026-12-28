import type { EmergencyContact } from "@/content/wedding";

/**
 * One emergency contact as a tap-to-call row, shared by the Today screen's
 * "Need a hand?" list and the coordinators tab in Chat. The name and role are
 * typed into the dashboard in English, so they show as typed in every locale;
 * the phone keeps its spaces on screen and loses them in the `tel:` link.
 */
export function ContactRow({ contact, cta }: { contact: EmergencyContact; cta: string }) {
  return (
    <a
      href={`tel:${contact.phone.replace(/[^\d+]/g, "")}`}
      className="flex items-center justify-between gap-3 py-3.5"
    >
      <div className="min-w-0">
        <p className="font-sans text-[14px] leading-[1.3] text-driftwood">{contact.name}</p>
        <p className="mt-0.5 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
          {contact.role} · {contact.phone}
        </p>
      </div>
      <span className="flex-none font-sans text-[11.5px] font-medium text-coral-ink">{cta}</span>
    </a>
  );
}
