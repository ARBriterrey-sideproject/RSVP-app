import { ChatScreen } from "@/components/chat/ChatScreen";
import { EventModeLocked } from "@/components/nav/EventModeLocked";
import { chatAnonymousAllowed, emergencyContacts } from "@/content/overlay";
import { isWeddingLive, resolveTier } from "@/content/wedding";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { getLiveWeddingSnapshot } from "@/lib/wedding/live";

/**
 * Thin server wrapper — ChatScreen owns the whole viewport, same as /schedule
 * and /rsvp. Chat is an Event-mode feature (see EventModeLocked): there's
 * nothing to talk about before the wedding starts, so this gates on
 * `isWeddingLive` the same way `/` gates Today vs the invite landing — for
 * remote guests too, who get the same tab on the same schedule.
 *
 * `chatOpen` is the couple's kill switch from `config/live`, read through the
 * same one-minute cache. Absent means open; only an explicit `false` pauses
 * the group room. The server refuses a send either way (`chat_closed`), so a
 * stale cached `true` costs a guest one refused message, not a leak.
 */
export default async function ChatPage({ searchParams }: PageProps<"/chat">) {
  const params = await searchParams;
  const tier = resolveTier(params.tier);
  const { config, overlay } = await getLiveWeddingSnapshot();

  if (!isWeddingLive(config, resolveAsOf(params.asOf))) {
    return <EventModeLocked tier={tier} activeTab="chat" />;
  }

  return (
    <ChatScreen
      tier={tier}
      chatOpen={overlay?.chatOpen !== false}
      anonymousAllowed={chatAnonymousAllowed(overlay)}
      contacts={emergencyContacts(overlay)}
    />
  );
}
