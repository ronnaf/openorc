import { decodeNewThreadDraft, type NewThreadDraft } from "@openorc/client";
import { useSyncExternalStore } from "react";
import { readDraft, writeDraft } from "./drafts";

const key = (projectId: string) => `newthread.${projectId}.execution`;
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

const listeners = new Set<() => void>();
// Each project's draft as last read or written, with the stored value it stands for. One storage refused stays shown
// over the value it could not replace, so what was typed is not lost.
const held = new Map<string, { raw: string | null; draft: NewThreadDraft }>();

function stored(projectId: string): string | null {
  try {
    return localStorage.getItem(`openorc.draft.${key(projectId)}`);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A project's New thread draft as it changes, whoever writes it, such as a refused start giving its words back. */
export function useNewThreadDraft(projectId: string): NewThreadDraft {
  return useSyncExternalStore(subscribe, () => readNewThreadDraft(projectId));
}

export function readNewThreadDraft(projectId: string): NewThreadDraft {
  const raw = stored(projectId);
  const last = held.get(projectId);
  if (last?.raw === raw) return last.draft;
  let legacyPrompt = "";
  try {
    const legacy: unknown = JSON.parse(localStorage.getItem("openorc.draft.new") ?? "{}");
    if (object(legacy) && typeof legacy[projectId] === "string") legacyPrompt = legacy[projectId];
  } catch {
    /* A malformed legacy draft must not prevent choosing a target. */
  }
  const draft = decodeNewThreadDraft(projectId, readDraft<unknown>(key(projectId), null), legacyPrompt);
  held.set(projectId, { raw, draft });
  return draft;
}

export function writeNewThreadDraft(draft: NewThreadDraft): boolean {
  const saved = writeDraft(key(draft.projectId), draft);
  held.set(draft.projectId, { raw: stored(draft.projectId), draft });
  listeners.forEach((listener) => listener());
  return saved;
}

export function rememberNewThreadProject(projectId: string): void {
  try {
    localStorage.setItem("openorc.newthread.project", projectId);
  } catch {
    /* The in-memory selection stays usable. */
  }
}

export function readNewThreadProject(): string | null {
  try {
    return localStorage.getItem("openorc.newthread.project");
  } catch {
    return null;
  }
}
