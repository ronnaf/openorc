import { newThreadStartInput, type ModelChoice, type NewThreadDraft, type NewThreadPlace, type StartLine, type TakenBack } from "@openorc/client";
import type { Project, RpcParams, RpcResults } from "@openorc/protocol";
import { draftAttachments, removeAcceptedAttachments, restoreDraftAttachments, returnedAttachment } from "../lib/composer-attachments";
import { queryClient } from "../lib/client";
import { readNewThreadDraft, writeNewThreadDraft } from "../lib/new-thread-draft";
import { starts, type SentDraft } from "../lib/outbox";

/** What New thread sends: its draft, the place it chose, and the words and files written. */
interface NewThreadSent {
  draft: NewThreadDraft;
  project: Project;
  isWorkspace: boolean;
  workspaceMode: NewThreadPlace;
  permissionMode: RpcParams<"threads.start">["permissionMode"];
  text: string;
  attachments: string[];
}

interface CloudStartInput extends NewThreadSent {
  /** A cloud start's files: its request id while unchanged, forgotten once the thread exists. */
  files?: { requestId(intent: { text: string; attachments: string[]; settings: unknown }): Promise<string | undefined>; started(): void };
  launch: (params: RpcParams<"threads.start">) => Promise<RpcResults["threads.start"]>;
}

const attachmentKey = (projectId: string) => `newthread.${projectId}.attachments`;

function startParams(input: NewThreadSent, requestId?: string): RpcParams<"threads.start"> {
  const { draft, project } = input;
  const payload = newThreadStartInput(draft, { workspaceMode: input.workspaceMode, permissionMode: input.permissionMode, prompt: input.text, attachments: input.attachments });
  return {
    ...payload,
    ...(input.isWorkspace ? { workingDirectory: draft.workingDirectory ?? project.rootPath } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

/** New thread's draft gives up the prompt and files a start took, keeping anything written since, back to `rest`. */
function clearSent(draft: NewThreadDraft, attachments: string[], rest = ""): void {
  const latest = readNewThreadDraft(draft.projectId);
  if (latest.prompt === draft.prompt) writeNewThreadDraft({ ...latest, prompt: rest });
  removeAcceptedAttachments(attachmentKey(draft.projectId), attachments);
}

/** A start on OpenOrc Cloud, whose server makes the thread: it resolves with the thread's id once there is one. */
export async function startNewThread(input: CloudStartInput): Promise<string> {
  const settings = { target: input.draft.target, mode: input.draft.mode, permission: input.permissionMode };
  const requestId = input.files ? await input.files.requestId({ text: input.text, attachments: input.attachments, settings }) : undefined;
  const { thread } = await input.launch(startParams(input, requestId));
  input.files?.started();
  clearSent(input.draft, input.attachments);
  return thread.id;
}

/**
 * A start on this Mac: the thread opens at once under the id made here, showing its first message, while the Mac
 * starts it, with its project as New thread holds it. What was sent leaves New thread's draft now. A start the Mac
 * refuses gives it back at once, which Retry takes again; Edit is where `reopen` opens New thread on it.
 */
export function startHere(input: NewThreadSent & { choice: ModelChoice; line: StartLine; reopen: (taken: TakenBack<SentDraft>) => void }): string {
  queryClient.setQueryData<Project>(["projects.get", { id: input.project.id }], (held) => held ?? input.project);
  const draft = { text: input.text, attachments: input.attachments };
  const threadId = starts.start({ params: startParams(input), choice: input.choice, draft, line: input.line, giveBack, reopen: input.reopen });
  clearSent(input.draft, input.attachments);
  return threadId;
}

/** The words of starts a quit or reload cut off come back to New thread once the Mac says it holds no such thread, or one it never started. */
export function recoverStarts(line: StartLine): void {
  starts.recover(line.started, giveBack);
}

const giveBack = (taken: TakenBack<SentDraft>) => returnToNewThread(taken.projectId, taken.draft);

/**
 * What a refused start took goes back into New thread's draft for its project, after what is written there now. Returns
 * how Retry takes it again: the prompt as it was, while New thread holds just what came back, and the files it added.
 */
function returnToNewThread(projectId: string, sent: SentDraft): () => void {
  const latest = readNewThreadDraft(projectId);
  const returned = { ...latest, prompt: [latest.prompt, sent.text].filter(Boolean).join("\n\n") };
  writeNewThreadDraft(returned);
  const kept = draftAttachments(attachmentKey(projectId), sent.attachments);
  const added = sent.attachments.filter((path) => !kept.some((each) => each.path === path));
  restoreDraftAttachments(attachmentKey(projectId), added.map(returnedAttachment));
  return () => clearSent(returned, added, latest.prompt);
}
