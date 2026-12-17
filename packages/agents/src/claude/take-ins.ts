import type { AgentEvent } from "@openorc/protocol";
import { claudeMessageUuid } from "./rewind.js";

/**
 * Messages written to Claude while it works, until it takes each in. Claude reports each input line's progress under the
 * uuid it was written with, and starts a line when it takes it in: a message written while it works once a tool
 * finishes or the reply ends. Lines OpenOrc didn't name, such as a coordinator's, say nothing.
 */
export class ClaudeTakeIns {
  /** OpenOrc's id for each message still waiting, by the uuid it was written under. */
  private readonly waiting = new Map<string, string>();

  constructor(
    private readonly runId: string,
    private readonly emit: (event: Extract<AgentEvent, { type: "message.received" }>) => void,
  ) {}

  /** Message `messageId` was written while a turn was running. */
  wrote(messageId: string): void {
    this.waiting.set(claudeMessageUuid(messageId), messageId);
  }

  /** Reports a waiting message as received when this native line says Claude took it in. */
  observe(payload: Record<string, unknown>, ts: number): void {
    const uuid = payload["type"] === "command_lifecycle" && payload["state"] === "started" ? payload["command_uuid"] : undefined;
    const messageId = typeof uuid === "string" ? this.waiting.get(uuid) : undefined;
    if (!messageId) return;
    this.waiting.delete(uuid as string);
    this.emit({ type: "message.received", runId: this.runId, ts, messageId });
  }
}
