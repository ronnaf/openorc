import { createOutbox, createThreadStarts, type Outgoing, type StartStore, type TakenBack } from "@openorc/client";
import { createContext, useContext } from "react";
import { cloud, link, queryClient, shownMacId, storage } from "../client";
import { DROPPED, neverSent } from "../connection/link-connection";
import type { Draft } from "./drafts";

import type { SpacesStatus, ThreadSummary } from "@openorc/protocol";
import { originFingerprint } from "@openorc/hosted";
import { departed, localPhoneKey, phoneScope } from "./phone-scope";

export { localPhoneKey as phoneConversationKey } from "./phone-scope";

export function currentPhoneScope(threadId: string) {
  const thread = queryClient.getQueryData<ThreadSummary>(["threads.get", { id: threadId }]);
  const status = queryClient.getQueryData<SpacesStatus>(["spaces.status", {}]);
  const hosted = cloud.hosted;
  if (hosted?.threads.holds({ thread: threadId })) {
    const now = hosted.spaces.status();
    const row = hosted.threads.row?.(threadId);
    if (!row || now.state !== "ready" || status?.state !== "ready" || status.userId !== now.userId || status.originId !== originFingerprint(now.apiOrigin)) return null;
    return phoneScope(
      shownMacId(),
      threadId,
      { brain: "hosted", reach: now.reach, heardAt: now.heardAt, member: { accountId: now.userId, spaceId: row.space } },
      { ...now, originId: status.originId },
    );
  }
  if (cloud.holds && thread?.owner?.brain === "hosted") return null;
  if (thread?.owner?.brain !== "hosted") return localPhoneKey(shownMacId(), threadId);
  return phoneScope(shownMacId(), threadId, thread.owner, status, link.getState().kind === "connected");
}

export const reconcilePhoneOutbox = (status: SpacesStatus, mac: string | null) => purge((scope) => Boolean(departed(scope, status, mac)));

// PhoneCloud forgets its session's cache even when the server signs it out before the first spaces read.
const memberKey = "cloud.outbox.member";
export function rememberPhoneMember(status: SpacesStatus) {
  if (status.state === "ready" && status.originId) storage.set(memberKey, JSON.stringify([status.originId, status.userId]));
}

export function forgetPhoneMember() {
  const member = storage.getString(memberKey);
  if (!member) return;
  const prefix = "online:" + member.slice(0, -1) + ",";
  purge((scope) => scope.startsWith(prefix));
  storage.remove(memberKey);
}

export function forgetUnownedPhoneDraft(macId: string | null, threadId: string) {
  const legacy = localPhoneKey(macId, threadId);
  storage.remove("draft." + legacy);
  storage.remove("unsent." + legacy);
  outbox.forget((scope) => scope === legacy);
}

function purge(matches: (scope: string) => boolean) {
  for (const key of [...storage.getAllKeys(), ...sessionValues.keys()]) {
    const scope = key.slice(key.indexOf(".") + 1);
    if ((key.startsWith("draft.") || key.startsWith("unsent.")) && matches(scope)) composerStorage(scope).remove(key);
  }
  outbox.forget(matches);
}

// Drafts and unsent messages for older Macs stay in memory across reconnects.
const sessionValues = new Map<string, string>();
const sessionStorage = { getString: (key: string) => sessionValues.get(key), set: (key: string, value: string) => sessionValues.set(key, value), remove: (key: string) => sessionValues.delete(key) };
export const composerStorage = (scope: string) => (scope.startsWith("session:") ? sessionStorage : storage);

function kept(scope: string): Outgoing<Draft>[] {
  try {
    const saved: unknown = JSON.parse(composerStorage(scope).getString("unsent." + scope) ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function save(scope: string, messages: Outgoing<Draft>[]) {
  if (messages.length) composerStorage(scope).set("unsent." + scope, JSON.stringify(messages));
  else composerStorage(scope).remove("unsent." + scope);
}

/**
 * MMKV has one synchronous writer on the phone. Each operation updates one ID in the current stored value. A call the
 * link lost or never sent got no answer from the Mac.
 */
export const outbox = createOutbox<Draft>(
  {
    read: kept,
    put: (scope, message) => save(scope, [...kept(scope).filter((each) => each.id !== message.id), message]),
    remove: (scope, id) =>
      save(
        scope,
        kept(scope).filter((each) => each.id !== id),
      ),
  },
  (error) => error instanceof Error && (error.message === DROPPED || neverSent(error)),
);

const startsKey = () => `starts.${shownMacId() ?? "none"}`;

function savedStarts(): TakenBack<Draft>[] {
  try {
    const saved: unknown = JSON.parse(storage.getString(startsKey()) ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveStarts(saved: TakenBack<Draft>[]) {
  if (saved.length) storage.set(startsKey(), JSON.stringify(saved));
  else storage.remove(startsKey());
}

/** The starts this phone has on their way to its Mac, kept until the Mac answers each. */
const startStore: StartStore<Draft> = {
  read: savedStarts,
  put: (start) => saveStarts([...savedStarts().filter((each) => each.threadId !== start.threadId), start]),
  remove: (threadId) => saveStarts(savedStarts().filter((each) => each.threadId !== threadId)),
};

/** The threads this phone is starting on its Mac, each shown from what it sent until the Mac holds it. */
export const starts = createThreadStarts(
  outbox,
  () => crypto.randomUUID(),
  (threadId) => localPhoneKey(shownMacId(), threadId),
  startStore,
);

export const OutboxKey = createContext<string | null>(null);

export function usePhoneConversationKey(threadId: string) {
  return useContext(OutboxKey) ?? currentPhoneScope(threadId) ?? `unavailable:${threadId}`;
}
