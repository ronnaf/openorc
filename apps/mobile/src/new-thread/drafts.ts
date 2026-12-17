import { PermissionPreset, type ThreadSummary } from "@openorc/protocol";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { shownMacId, storage, client } from "../client";
import { decodeSheetDraft, unstarted, type SheetDraft } from "./new-thread-state";
import { threadModelChoice } from "@openorc/client";

const draftKey = (projectId: string) => `newthread.${shownMacId() ?? "none"}.${projectId}`;
const projectKey = () => `newthread.${shownMacId() ?? "none"}.project`;
const permissionKey = () => `newthread.${shownMacId() ?? "none"}.permission`;
const subthreadKey = (parentId: string) => `newsubthread.${shownMacId() ?? "none"}.${parentId}`;

const draftListeners = new Set<() => void>();
function subscribeDraft(listener: () => void) {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

function readDraft(projectId: string, raw: string | undefined): SheetDraft {
  try {
    return decodeSheetDraft(projectId, JSON.parse(raw ?? "null"));
  } catch {
    return decodeSheetDraft(projectId, null);
  }
}

/** Home and a project’s new thread screen share its draft, including a late upload or a failed start. */
export function useSheetDraft(projectId: string): [SheetDraft, (update: (draft: SheetDraft) => SheetDraft) => void] {
  const key = draftKey(projectId);
  const held = useRef<{ key: string; raw: string | undefined; draft: SheetDraft } | null>(null);
  const draft = useSyncExternalStore(subscribeDraft, () => {
    const raw = storage.getString(key);
    if (held.current?.key !== key || held.current.raw !== raw) held.current = { key, raw, draft: readDraft(projectId, raw) };
    return held.current.draft;
  });
  const update = useCallback(
    (change: (draft: SheetDraft) => SheetDraft) => {
      const saved = storage.getString(key);
      const before = held.current?.key === key && held.current.raw === saved ? held.current.draft : readDraft(projectId, saved);
      const next = change(before);
      const raw = JSON.stringify(next);
      held.current = { key, raw, draft: next };
      storage.set(key, raw);
      draftListeners.forEach((listener) => listener());
    },
    [projectId, key],
  );
  return [draft, update];
}

/**
 * What a start the Mac refused took goes back into its project's draft, after anything written there since. Returns
 * how Retry takes it again: the draft as it was, while the sheet holds just what came back.
 */
export function returnToSheet(projectId: string, taken: Pick<SheetDraft, "prompt" | "images">): () => void {
  const key = draftKey(projectId);
  const before = storage.getString(key);
  const returned = JSON.stringify(unstarted(taken, readDraft(projectId, before)));
  storage.set(key, returned);
  draftListeners.forEach((listener) => listener());
  return () => {
    if (storage.getString(key) !== returned) return;
    if (before === undefined) storage.remove(key);
    else storage.set(key, before);
    draftListeners.forEach((listener) => listener());
  };
}

/**
 * The permission new threads start with. A phone may not change the Mac's default, so the one chosen in the sheet is
 * kept here per Mac and holds in every project, as the desktop's default does. Until one is chosen, the Mac's applies.
 */
export function useSheetPermission() {
  const [chosen, setChosen] = useState(() => PermissionPreset.safeParse(storage.getString(permissionKey())).data);
  const selection = client.usePermissionSelection(chosen);
  return {
    ...selection,
    select: (permission: PermissionPreset) => {
      storage.set(permissionKey(), permission);
      setChosen(permission);
    },
  };
}

/** The project last shown in the sheet, so the Home pill opens there again. */
export function rememberedProject(): string | null {
  return storage.getString(projectKey()) ?? null;
}

export function rememberProject(projectId: string): void {
  storage.set(projectKey(), projectId);
}

type Parent = Pick<ThreadSummary, "id" | "projectId" | "agent" | "model" | "effort" | "fastMode" | "mode" | "claudeAccountId" | "owner">;

/** A subthread's draft before anything is chosen: its parent's model, mode and account, as the desktop starts one. */
function parentDraft(parent: Parent): SheetDraft {
  const choice = threadModelChoice(parent);
  return { ...decodeSheetDraft(parent.projectId, null), target: { kind: "model", choice }, mode: parent.mode, ...(parent.claudeAccountId ? { claudeAccountId: parent.claudeAccountId } : {}) };
}

function readSubthread(parent: Parent): SheetDraft {
  try {
    const saved: unknown = JSON.parse(storage.getString(subthreadKey(parent.id)) ?? "null");
    return saved === null ? parentDraft(parent) : decodeSheetDraft(parent.projectId, saved);
  } catch {
    return parentDraft(parent);
  }
}

/** A thread's next subthread, kept on the phone per Mac and parent as the person writes and chooses, as a new thread's is. */
export function useSubthreadDraft(parent: Parent): [SheetDraft, (update: (draft: SheetDraft) => SheetDraft) => void] {
  const [draft, setDraft] = useState(() => readSubthread(parent));
  const update = useCallback(
    (change: (draft: SheetDraft) => SheetDraft) => {
      // The saved draft is the one to change: a start or an image can land after the screen has closed.
      const next = change(readSubthread(parent));
      storage.set(subthreadKey(parent.id), JSON.stringify(next));
      setDraft(next);
    },
    [parent],
  );
  return [draft, update];
}
