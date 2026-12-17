import { newThreadChoice, newThreadStartInput, newThreadWorkspaceMode, projectGitView, targetModel, type ModelChoice, type NewThreadPlace, type TakenBack } from "@openorc/client";
import { START_IDS, WORKSPACE_ID, type RpcParams, type WorkspaceMode } from "@openorc/protocol";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { call, client, link, useRpc, useRpcMutation } from "../client";
import { composerControls } from "../composer/composer-state";
import type { Draft } from "../composer/drafts";
import { useDimReason } from "../composer/dim-reason";
import { useNewThreadClaudeAccount } from "../composer/claude-account";
import type { ComposerSettings } from "../composer/settings-bridge";
import { useEmptiedPrompt } from "../composer/keyboard-leftover";
import { useCloudFiles } from "../cloud/cloud-files";
import { starts } from "../composer/outbox";
import { useShares } from "../connection/use-shares";
import { useImageAttach } from "../composer/use-image-attach";
import { failureMessage } from "../failure";
import { haptic } from "../ui/haptics";
import { returnToSheet, useSheetDraft, useSheetPermission } from "./drafts";
import type { ProjectChoice } from "../projects";
import type { CloudStart } from "./NewThreadStarting";
import { startBlocker, unstarted, type SheetDraft } from "./new-thread-state";
import { projectReach, useMacReach } from "./project-reach";

/**
 * A new thread in one project, with the desktop's defaults: the model for the Mac's default harness or its first
 * signed-in one, mode act, the Mac's default permission and Claude account until one is chosen here, and the Mac's
 * default workspace where the project can branch. The phone never names a folder: Workspace runs where the Mac's
 * Workspace does. A project only OpenOrc Cloud has starts there, from its space, with no word from the Mac. A start
 * refused keeps the draft and says why.
 */
export function useNewThread(project: ProjectChoice) {
  const projectId = project.id;
  const [draft, setDraft] = useSheetDraft(projectId);
  const permission = useSheetPermission();
  const appSettings = useDefaultChoice(draft, setDraft);
  const start = useRpcMutation("threads.start");
  // From the tap until the Mac answers, which includes reading the project's git first.
  const [starting, setStarting] = useState(false);
  // A cloud start's message, shown where the thread will be until the server holds it.
  const [cloudStart, setCloudStart] = useState<CloudStart | null>(null);
  // A second tap can land before the first start renders, so the start in flight is held here as well.
  const inFlight = useRef(false);
  const field = useEmptiedPrompt();
  // A failure belongs to the project it happened in; switching projects leaves it behind.
  const [failure, setFailure] = useState<{ projectId: string; message: string } | null>(null);
  const setError = (message: string | null) => setFailure(message === null ? null : { projectId, message });
  const change = (patch: Partial<SheetDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const { uploading, chooseImages } = useSheetImages(project, setDraft, setError);

  const claudeAccountId = useNewThreadClaudeAccount(projectId, draft.claudeAccountId);
  const settings: ComposerSettings = {
    choice: targetModel(draft.target),
    mode: draft.mode,
    permission: permission.permission,
    selectModel: (choice) => change({ target: { kind: "model", choice } }),
    selectExecutionMode: (next) => {
      change({ mode: next.mode });
      permission.select(next.permissionMode);
    },
    ...draftAccounts(project, draft, claudeAccountId, change, starting),
    cloud: Boolean(project.cloud),
  };
  // A Mac project waits for the Mac: Start is held with why, rather than sent to fail.
  const macReach = useMacReach();
  const reach = projectReach(project, macReach);
  useRecoveredStarts(macReach);
  const blocker = startBlocker(draft, { permissionReady: permission.ready }) ?? reach;
  const controls = startControls(draft, uploading, starting, blocker);
  const dim = useDimReason(controls.canSend ? null : blocker);
  // A Mac that takes the phone's ids opens the thread the moment it is started; an older one answers first.
  const opensAtOnce = useShares(START_IDS) === true && !project.cloud;

  /** Starts the thread and resolves with its id, or with null when nothing could go or the Mac refused. */
  const submit = async (): Promise<string | null> => {
    if (!controls.canSend || inFlight.current || !settings.choice) return null;
    const sent = { prompt: draft.prompt.trim(), attachments: draft.images.map((image) => image.path) };
    // As the thread's composer does: the prompt empties at once, and comes back if the Mac refuses.
    const taken = { prompt: draft.prompt, images: draft.images };
    setDraft((current) => ({ ...current, prompt: "", images: [] }));
    field.emptied();
    setError(null);
    const preferred = appSettings?.defaultWorkspaceMode;
    if (opensAtOnce) {
      haptic.confirm();
      return startOnMac(project.id, { ...draft, claudeAccountId }, { permissionMode: permission.permission, ...sent }, { choice: settings.choice, taken, preferred });
    }
    inFlight.current = true;
    setStarting(true);
    if (project.cloud) setCloudStart({ text: sent.prompt, attachments: sent.attachments, at: Date.now() });
    try {
      const { thread } = await start.mutateAsync(await startInput(project, { ...draft, claudeAccountId }, { permissionMode: permission.permission, ...sent }, preferred));
      haptic.confirm();
      return thread.id;
    } catch (error) {
      haptic.fail();
      setDraft((current) => unstarted(taken, current));
      setError(failureMessage(error));
      return null;
    } finally {
      inFlight.current = false;
      setStarting(false);
      setCloudStart(null);
    }
  };

  return {
    draft,
    setText: (text: string) => {
      if (!field.leftover(text)) change({ prompt: text });
    },
    removeImage: (path: string) => setDraft((current) => ({ ...current, images: current.images.filter((image) => image.path !== path) })),
    uploading,
    chooseImages,
    settings,
    controls,
    starting,
    cloudStart,
    error: failure?.projectId === projectId ? failure.message : null,
    /** Why Start is dim, once a tap on it asked. */
    dimReason: dim.shown,
    /** A tap on the dim Start: says why it is dim. */
    explainDim: dim.ask,
    submit,
  };
}

/** The draft's images, and the way to add one. A cloud project's go to OpenOrc Cloud through the phone's own session, where the server takes files. */
function useSheetImages(project: ProjectChoice, setDraft: ReturnType<typeof useSheetDraft>[1], setError: (message: string | null) => void) {
  const files = useCloudFiles(project.cloud ? { projectKey: project.id, spaceId: project.cloud.spaceId } : null);
  const attach = useImageAttach({ onImage: (image) => setDraft((current) => ({ ...current, images: [...current.images, image] })), onError: setError, cloud: files.scope });
  const chooseImages = project.cloud && !files.scope ? () => void (files.refusal && setError(files.refusal)) : attach.chooseImages;
  return { uploading: attach.uploading, chooseImages };
}

/** The words of starts a kill cut off come back to the sheet once the Mac, reached, says it holds no such thread, or one it never started. */
function useRecoveredStarts(macReach: string | null) {
  useEffect(() => {
    if (!macReach) starts.recover(macHolds, giveBackToSheet);
  }, [macReach]);
}

/** Start's state, as a thread's composer works out its send: what is written, the uploads, a start under way, what holds it. */
function startControls(draft: SheetDraft, uploading: number, starting: boolean, blocker: string | null) {
  return composerControls({
    text: draft.prompt,
    attachments: draft.images.length,
    uploading,
    sending: starting,
    disabledReason: blocker,
    working: false,
    steerable: false,
    stoppable: false,
    stopping: false,
  });
}

/**
 * The accounts a new thread offers: on OpenOrc Cloud the person's cloud accounts, which take the place of the Mac's
 * Claude accounts; else the Mac's, as its project uses them. Held while the thread starts.
 */
function draftAccounts(
  project: ProjectChoice,
  draft: SheetDraft,
  claudeAccountId: string | undefined,
  change: (patch: Partial<SheetDraft>) => void,
  starting: boolean,
): Pick<ComposerSettings, "claudeAccount" | "cloudAccount"> {
  if (project.cloud) return { cloudAccount: { accountId: draft.cloudAccountId, select: (cloudAccountId) => change({ cloudAccountId }), held: starting ? "Starting the thread…" : null } };
  return { claudeAccount: { chosen: claudeAccountId, select: (id) => change({ claudeAccountId: id }), projectId: project.id } };
}

/** The desktop's first choice, made from the same reads once they are in and kept with the draft. Returns the Mac's settings. */
export function useDefaultChoice(draft: SheetDraft, setDraft: ReturnType<typeof useSheetDraft>[1]) {
  const models = useRpc("agents.models", {}, { staleTime: 5 * 60_000 });
  const harnesses = useRpc("agents.availability", {});
  const appSettings = useRpc("app.settings.get", {});
  useEffect(() => {
    if (draft.target.kind !== "model" || draft.target.choice || !models.data || !harnesses.data || !appSettings.data) return;
    const choice = newThreadChoice(models.data, { preferred: appSettings.data.defaultHarness, harnesses: harnesses.data });
    if (choice) setDraft((current) => ({ ...current, target: { kind: "model", choice } }));
  }, [draft.target, models.data, harnesses.data, appSettings.data, setDraft]);
  return appSettings.data;
}

type Sent = Pick<RpcParams<"threads.start">, "permissionMode" | "prompt" | "attachments">;

/**
 * What a start sends: in a cloud project, OpenOrc Cloud in its space, with no Claude account of the Mac's; else the
 * Mac's place for it, as the desktop's New thread chooses one.
 */
async function startInput(project: ProjectChoice, draft: SheetDraft, sent: Sent, preferred: WorkspaceMode | undefined): Promise<RpcParams<"threads.start">> {
  const { claudeAccountId: _account, ...rest } = draft;
  if (project.cloud) return { ...newThreadStartInput(rest, { ...sent, workspaceMode: "hosted" }), spaceId: project.cloud.spaceId };
  return macStart(draft, sent, await macPlace(project.id, preferred));
}

function macStart(draft: SheetDraft, sent: Sent, workspaceMode: NewThreadPlace): RpcParams<"threads.start"> {
  const { claudeAccountId, ...rest } = draft;
  return newThreadStartInput({ ...rest, ...(claudeAccountId ? { claudeAccountId } : {}) }, { ...sent, workspaceMode });
}

/** Where a start on the Mac works, as the desktop's New thread decides it: its own worktree where preferred and possible. */
async function macPlace(projectId: string, preferred: WorkspaceMode | undefined): Promise<NewThreadPlace> {
  return newThreadWorkspaceMode({ canBranch: await canBranch(projectId), chosen: null, preferred });
}

/**
 * A start on the Mac that opens at once: the thread shows from what was sent, under ids made here, while the Mac's git
 * is read for its place and the Mac starts it. Until then it shows the place preferred. It lands once the phone has
 * drawn the thread as the Mac holds it then. A start the Mac refuses keeps its message, with Retry and Edit, while the
 * thread's screen is open; refused with it closed, what it took goes back into the sheet.
 */
function startOnMac(projectId: string, draft: SheetDraft, sent: Sent, held: { choice: ModelChoice; taken: Pick<SheetDraft, "prompt" | "images">; preferred: WorkspaceMode | undefined }): string {
  const { choice, taken, preferred } = held;
  return starts.start({
    params: macStart(draft, sent, newThreadWorkspaceMode({ canBranch: projectId !== WORKSPACE_ID, chosen: null, preferred })),
    choice,
    draft: { text: taken.prompt, images: taken.images },
    line: {
      launch: async ({ id, messageId }) => client.mutate("threads.start", { ...macStart(draft, sent, await macPlace(projectId, preferred)), id, messageId }),
      started: macHolds,
      forget: client.forgetThread,
    },
    giveBack: giveBackToSheet,
    reopen: reopenSheet,
  });
}

const macHolds = async (id: string) => Boolean((await call("threads.get", { id }))?.hasStarted);

const giveBackToSheet = (back: TakenBack<Draft>) => returnToSheet(back.projectId, { prompt: back.draft.text, images: back.draft.images });

/** Edit on a start the Mac refused: New thread opens on its project, holding what was given back. */
function reopenSheet({ projectId }: TakenBack<Draft>): void {
  router.replace({ pathname: "/new", params: { projectId } });
}

/**
 * Whether a worktree can branch here, as the desktop's New thread decides it. The phone shows no workspace, so it asks
 * the Mac's git at every Start: a first commit made since the last read, or a repository removed since, counts.
 */
async function canBranch(projectId: string): Promise<boolean> {
  return projectId !== WORKSPACE_ID && !projectGitView(await link.connection.call("projects.git", { id: projectId })).cannotBranch;
}
