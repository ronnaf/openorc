import { useContext } from "react";
import { ConversationVoice } from "../lib/turn-authors";

/**
 * The Orcling working here, at the tail of the conversation: it rests between turns and stirs while one runs. A
 * conversation without one ends in its last turn's state instead, which says the same.
 */
export function AgentPresence({ working }: { working: boolean }) {
  const { face, chat } = useContext(ConversationVoice);
  // A chat with an Orcling shows it typing instead.
  if (chat || !face) return null;
  return (
    <div className="transcript-block agent-presence" data-state={working ? "running" : "idle"} role="status">
      {face(working)}
    </div>
  );
}
