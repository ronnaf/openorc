import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { SESSION_ID } from "@openorc/protocol";

/** Where a rewind or a fork cuts the agent's conversation: continue a fork of the session from this line, or start a fresh session. */
export type RewindCut = { at: string } | { fresh: true };

export interface RewindCutInput {
  /** The Claude account's config folder, which keeps each session at `projects/<the folder it ran in>/<id>.jsonl`. */
  folder: string;
  sessionId: string;
  /** OpenOrc's id of the user message to go back to. */
  messageId: string;
  /** The message as the user wrote it, to find one OpenOrc sent before it named its messages to Claude. */
  text: string;
  /** Keep the message and cut right after it, as a fork made while Claude answered it does, rather than above it. */
  keep?: true;
}

/** A message OpenOrc sent into one of a Claude account's sessions. */
export type SessionMessage = Pick<RewindCutInput, "folder" | "sessionId" | "messageId">;

const SESSION_GONE = "Claude's session for this conversation is gone, so it can't go back to this message.";
const COMPACTED = "Claude compacted this conversation after this message, so it can't go back to it.";
export const MESSAGE_NOT_IN_SESSION = "OpenOrc can't find this message in Claude's session.";

/**
 * The uuid OpenOrc sends a message to Claude Code under. Claude records a user turn's line under it, and a message sent
 * while it works as an `attachment` line (type `queued_command`) of its own, which names it in `source_uuid`. It is
 * derived from OpenOrc's own message id, so a rewind can find the message in the session without OpenOrc storing
 * Claude's ids. Formatted as the version 4 uuids Claude writes.
 */
export function claudeMessageUuid(messageId: string): string {
  const hex = createHash("sha256").update(messageId).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

interface SessionLine {
  uuid: string;
  /** The uuid the line's message was sent under. Claude takes a message sent while it works in as an attachment line of its own, which names that uuid as its source. */
  sentAs: string;
  parentUuid: string | null;
  /** A message Claude can resume at: the user's, Claude's, a tool's result, or one the user sent while Claude worked. */
  message: boolean;
  compactBoundary: boolean;
  /** What the user wrote on the line. Empty on Claude's own lines, including those in the user's place such as a compaction's summary. */
  userText: string;
}

/**
 * Where Claude's session must be cut so that it only knows the conversation before the message. Claude's
 * `--resume-session-at` only finds lines on the chain from the session's newest line back, and keeps the line it is
 * given, so the cut is the nearest message above, whoever wrote it. That is the reply before a message, the tool's
 * result before one sent while Claude worked, and the end of a compaction's summary before the first message after it,
 * so Claude never resumes with a tool call that has lost its result. Kept, the message is the cut itself: what follows
 * it is Claude's answer, which it drops. Throws an error the user can read when Claude can't go back to the message.
 */
export async function claudeCutPoint(input: RewindCutInput): Promise<RewindCut> {
  const lines = await sessionLines(input.folder, input.sessionId);
  if (!lines) throw new Error(SESSION_GONE);
  const chain = currentChain(lines);
  const target = targetIndex(lines, chain, input);
  if (target < 0) throw new Error(chain.some((line) => line.compactBoundary) ? COMPACTED : MESSAGE_NOT_IN_SESSION);
  if (input.keep) return { at: chain[target]!.uuid };
  const above = chain.slice(target + 1).find((line) => line.message);
  return above ? { at: above.uuid } : { fresh: true };
}

/**
 * What Claude was sent as the message OpenOrc named `messageId`, read from any line of its session, off the current
 * chain or before a compaction too. Null when the session, or a line sent under that name, is gone.
 */
export async function claudeSentText(input: SessionMessage): Promise<string | null> {
  const uuid = claudeMessageUuid(input.messageId);
  return (await sessionLines(input.folder, input.sessionId))?.find((line) => line.sentAs === uuid)?.userText ?? null;
}

/**
 * The message by the uuid OpenOrc sent it under, else, for one sent before OpenOrc named its messages, the one line on
 * the chain where the user wrote its text. A named message off the chain is gone from it, and a compaction's summary,
 * which quotes the user's messages, never stands in for one.
 */
function targetIndex(lines: SessionLine[], chain: SessionLine[], input: RewindCutInput): number {
  const uuid = claudeMessageUuid(input.messageId);
  const named = chain.findIndex((line) => line.sentAs === uuid);
  if (named >= 0 || !input.text || lines.some((line) => line.sentAs === uuid)) return named;
  const matches = chain.flatMap((line, index) => (line.userText.includes(input.text) ? [index] : []));
  return matches.length === 1 ? matches[0]! : -1;
}

/** The session's current conversation, newest line first, back to its start or its latest compaction. */
function currentChain(lines: SessionLine[]): SessionLine[] {
  const byUuid = new Map(lines.map((line) => [line.uuid, line]));
  const chain: SessionLine[] = [];
  const seen = new Set<string>();
  for (let line = lines.at(-1); line && !seen.has(line.uuid); line = line.parentUuid ? byUuid.get(line.parentUuid) : undefined) {
    seen.add(line.uuid);
    chain.push(line);
  }
  return chain;
}

/** The session's conversation lines in file order, or null when no folder holds the session. */
async function sessionLines(folder: string, sessionId: string): Promise<SessionLine[] | null> {
  return (await sessionText(folder, sessionId))?.split("\n").flatMap(sessionLine) ?? null;
}

/** The session's file, kept under whichever folder it ran in, or null when no folder holds it. */
export async function sessionText(folder: string, sessionId: string): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const projects = path.join(folder, "projects");
  for (const project of await readdir(projects).catch(() => [] as string[])) {
    const text = await readFile(path.join(projects, project, `${sessionId}.jsonl`), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (text !== null) return text;
  }
  return null;
}

/** A line of the conversation. Sidechains, bookkeeping lines and a line the CLI was still writing are left out. */
function sessionLine(raw: string): SessionLine[] {
  let line: Record<string, unknown>;
  try {
    line = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (typeof line["uuid"] !== "string" || line["isSidechain"] === true) return [];
  const queued = queuedMessage(line);
  return [
    {
      uuid: line["uuid"],
      sentAs: typeof queued?.source_uuid === "string" ? queued.source_uuid : line["uuid"],
      parentUuid: typeof line["parentUuid"] === "string" ? line["parentUuid"] : null,
      message: line["type"] === "user" || line["type"] === "assistant" || queued !== null,
      compactBoundary: line["type"] === "system" && line["subtype"] === "compact_boundary",
      userText: queued ? contentText(queued.prompt) : userText(line),
    },
  ];
}

/** A message sent while Claude worked, which Claude records as an attachment rather than a user line. */
function queuedMessage(line: Record<string, unknown>): { source_uuid?: unknown; prompt?: unknown } | null {
  const attachment = line["attachment"] as { type?: unknown; source_uuid?: unknown; prompt?: unknown } | undefined;
  return line["type"] === "attachment" && attachment?.type === "queued_command" ? attachment : null;
}

function userText(line: Record<string, unknown>): string {
  if (line["type"] !== "user" || line["isCompactSummary"] === true || line["isMeta"] === true) return "";
  return contentText((line["message"] as { content?: unknown } | undefined)?.content);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: { type?: unknown; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
}
