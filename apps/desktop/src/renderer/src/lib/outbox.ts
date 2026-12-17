import { createOutbox, createThreadStarts, type Outgoing, type OutboxStore, type StartStore, type TakenBack } from "@openorc/client";
import type { OnlineTaskThreadDraft, SpacesStatus } from "@openorc/protocol";
import { createContext } from "react";
import { gateIdentity } from "./organization-access-store";
import { conversationDraftKey, readDraft, removeDraft } from "./drafts";

/**
 * What the composer held for a message on its way: its words, the paths of its files and the task prepared with it,
 * which Edit puts back.
 */
export interface SentDraft {
  text: string;
  attachments: string[];
  task?: OnlineTaskThreadDraft;
}

const prefix = "openorc.outbox.";
const recordPrefix = (scope: string) => prefix + encodeURIComponent(scope) + "/";
const recordKey = (scope: string, id: string) => recordPrefix(scope) + encodeURIComponent(id);

/** The old desktop store has no cloud author. Only local composers can import their old rows. */
function migrateLocal(scope: string) {
  if (!scope.startsWith("conversation.") || scope.startsWith("conversation.online:")) return;
  const old = "unsent." + scope.slice("conversation.".length);
  const legacy = readDraft<{ messages?: Outgoing<SentDraft>[] }>(old, {});
  if (!Array.isArray(legacy.messages)) return;
  for (const message of legacy.messages) {
    const key = recordKey(scope, message.id);
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(message));
  }
  removeDraft(old);
}

export const recoveryStore: OutboxStore<SentDraft> = {
  read(scope) {
    try {
      migrateLocal(scope);
    } catch {
      // A full store can still read the old rows. Leave the original intact until migration succeeds.
      return readDraft<{ messages: Outgoing<SentDraft>[] }>("unsent." + scope.slice("conversation.".length), { messages: [] }).messages;
    }
    const records: Outgoing<SentDraft>[] = [];
    const start = recordPrefix(scope);
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(start)) continue;
      const raw = localStorage.getItem(key);
      try {
        const row: Outgoing<SentDraft> | null = raw ? JSON.parse(raw) : null;
        if (row && typeof row.id === "string" && row.message && row.draft && key === recordKey(scope, row.id)) records.push(row);
      } catch {
        // A damaged record must not hide other messages in this conversation.
      }
    }
    return records.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  },
  put: (scope, message) => localStorage.setItem(recordKey(scope, message.id), JSON.stringify(message)),
  remove: (scope, id) => localStorage.removeItem(recordKey(scope, id)),
  subscribe(scope, change) {
    const start = recordPrefix(scope);
    const sync = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(start)) change();
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  },
  exclusive(scope, id, action, wait) {
    if (navigator.locks) void navigator.locks.request(recordKey(scope, id), { ifAvailable: !wait }, (lock) => (lock ? action() : undefined));
    else void action();
  },
};

export const outbox = createOutbox(recoveryStore);

const startPrefix = "openorc.starts.";

/** The starts this Mac's windows have on their way, a record each, which the window sending one holds until it settles. */
const startStore: StartStore<SentDraft> = {
  read() {
    const saved: TakenBack<SentDraft>[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(startPrefix)) continue;
      try {
        const start: TakenBack<SentDraft> | null = JSON.parse(localStorage.getItem(key) ?? "null");
        if (start && key === startPrefix + start.threadId && typeof start.draft?.text === "string") saved.push(start);
      } catch {
        // A damaged record must not hide the others.
      }
    }
    return saved;
  },
  put: (start) => localStorage.setItem(startPrefix + start.threadId, JSON.stringify(start)),
  remove: (threadId) => localStorage.removeItem(startPrefix + threadId),
  exclusive(threadId, action, wait) {
    if (navigator.locks) void navigator.locks.request(startPrefix + threadId, { ifAvailable: !wait }, (lock) => (lock ? action() : undefined));
    else void action();
  },
};

/** The threads this window is starting, each shown from what it sent until the Mac holds it. */
export const starts = createThreadStarts(outbox, () => crypto.randomUUID(), conversationDraftKey, startStore);

type StorageKeys = { keys(): string[]; removeItem(key: string): void };

export function reconcileHostedOutbox(storage: StorageKeys, status: SpacesStatus, previous: string | null = null) {
  if (status.state !== "signed-out" && (status.state !== "ready" || status.reach !== "live")) return;
  const current = status.state === "ready" ? gateIdentity(status) : null;
  const spaces = new Set(status.state === "ready" ? [status.personalSpaceId, ...status.spaces.map((space) => space.id)] : []);
  purge(storage, (account, space, origin) => {
    const owner = gateIdentity({ apiOrigin: origin, userId: account });
    return (owner === current && !spaces.has(space)) || (owner === previous && previous !== current) || (!current && !previous);
  });
}

function purge(storage: StorageKeys, departed: (account: string, space: string, origin: string) => boolean) {
  const hosted = "conversation.online:";
  const matches = (scope: string) => {
    if (!scope.startsWith(hosted)) return false;
    const [account, space, , origin] = JSON.parse(scope.slice(hosted.length)) as string[];
    return Boolean(account && space && origin && departed(account, space, origin));
  };
  for (const key of storage.keys()) {
    if (key.startsWith(prefix) && matches(decodeURIComponent(key.slice(prefix.length, key.indexOf("/", prefix.length))))) storage.removeItem(key);
  }
  outbox.forget(matches);
}

/** The conversation a transcript shows, whose messages that did not go take Retry and Edit there. */
export const OutboxKey = createContext<string | null>(null);
