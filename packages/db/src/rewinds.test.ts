import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@openorc/protocol";
import { Db } from "./database.js";
import { lastThreadMessage } from "./last-message.js";
import { LedgerWriter, listEvents } from "./ledger.js";
import { projects, runs, threads } from "./repos.js";
import { rewinds } from "./rewinds.js";
import { messages } from "./search.js";
import { threadQueue } from "./thread-queue.js";
import { transcriptPage } from "./transcript-page.js";

const say = (runId: string, ts: number, role: "user" | "assistant", text: string): AgentEvent => ({ type: "message.completed", runId, ts, messageId: `${role}-${text}`, role, text });
const turn = (runId: string, ts: number): AgentEvent => ({ type: "turn.completed", runId, ts, turnId: `turn-${ts}`, status: "success", durationMs: 1 });
/** One exchange: the user's message, the reply and the end of the turn. */
const exchange = (runId: string, ts: number, word: string) => [say(runId, ts, "user", `Remember ${word}`), say(runId, ts + 1, "assistant", `Noted ${word}`), turn(runId, ts + 2)];

function conversation() {
  const db = Db.memory();
  const project = projects.insert(db, { name: "demo", rootPath: "/tmp/demo", gitRemote: null, defaultBranch: "main", settings: {} });
  const insertThread = (title: string) => threads.insert(db, { projectId: project.id, title, agent: "claude", model: null, mode: "act", permissionMode: "trusted" }).id;
  const threadId = insertThread("Code words");
  const otherThreadId = insertThread("Elsewhere");
  const writer = new LedgerWriter(db);
  const run = (id: string, events: AgentEvent[], thread = threadId) => {
    if (!runs.get(db, id)) runs.insert(db, { id, taskId: null, threadId: thread, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    for (const event of events) writer.push(event);
    writer.flush();
  };
  const said = (runId: string, options: { shown?: boolean } = {}) =>
    listEvents(db, runId, { kinds: ["message.completed"], ...options }).flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
  const page = (runId: string) => transcriptPage(db, runId, {}).events.map((event) => (event.type === "message.completed" ? event.text : event.type));
  const found = (query: string) => messages.search(db, query).map((hit) => `${hit.threadTitle}: ${hit.snippet}`);
  const rewindTo = (word: string) => {
    const target = rewinds.userMessage(db, threadId, `user-Remember ${word}`)!;
    return rewinds.rewind(db, { threadId, messageId: `user-Remember ${word}`, eventId: target.eventId, originalSession: "original", forkFromSession: "original", forkAt: "reply" });
  };
  return { db, threadId, otherThreadId, run, said, page, found, rewindTo };
}

describe("a rewind", () => {
  it("leaves the message and everything after it out of the transcript, search, the preview and readers that ask", () => {
    const { db, threadId, otherThreadId, run, said, page, found, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA"), ...exchange("first", 30, "CHERRY")]);
    // Another conversation's events written before the rewind fall inside its range by id, and must stay.
    run("other", exchange("other", 35, "BANANA"), otherThreadId);

    const rewind = rewindTo("BANANA");

    expect(rewind).toMatchObject({ branch: "rewound", originalSession: "original", forkFromSession: "original", forkAt: "reply" });
    expect(page("first")).toEqual(["Remember APPLE", "Noted APPLE", "turn.completed"]);
    expect(transcriptPage(db, "first", { turns: 1 })).toMatchObject({ fromTurn: 0 });
    expect(said("first", { shown: true })).toEqual(["Remember APPLE", "Noted APPLE"]);
    expect(said("first")).toHaveLength(6);
    expect(found("Noted").sort()).toEqual(["Code words: Noted APPLE", "Elsewhere: Noted BANANA"]);
    expect(lastThreadMessage(db, threadId, 100)).toMatchObject({ text: "Noted APPLE" });
    expect(rewinds.userMessage(db, threadId, "user-Remember CHERRY")).toBeNull();
    expect(page("other")).toHaveLength(3);
  });

  it("shows what was said after it, and nothing it left out", () => {
    const { db, threadId, run, page, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA")]);
    rewindTo("BANANA");
    run("second", exchange("second", 40, "DATE"));

    expect(page("second")).toEqual(["Remember DATE", "Noted DATE", "turn.completed"]);
    expect(lastThreadMessage(db, threadId, 100)).toMatchObject({ text: "Noted DATE" });
    expect(rewinds.rewoundRuns(db, threadId)).toEqual(new Set());
  });

  it("swaps the two branches on undo and redo, keeping what each gained, and never touches another conversation", () => {
    const { db, threadId, run, page, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA")]);
    const rewind = rewindTo("BANANA");
    run("rewound", exchange("rewound", 40, "hi"));

    const undone = rewinds.switch(db, rewind.id, "fork");
    expect(undone).toMatchObject({ branch: "original", rewoundSession: "fork", originalSession: "original" });
    expect(page("first")).toHaveLength(6);
    expect(page("rewound")).toEqual([]);
    expect(rewinds.rewoundRuns(db, threadId)).toEqual(new Set(["rewound"]));
    expect(rewinds.markerRun(db, rewind.id)).toBe("first");

    run("original", exchange("original", 50, "EGG"));
    const redone = rewinds.switch(db, rewind.id, "original-2");
    expect(redone).toMatchObject({ branch: "rewound", rewoundSession: "fork", originalSession: "original-2" });
    expect(page("first")).toEqual(["Remember APPLE", "Noted APPLE", "turn.completed"]);
    expect(page("rewound")).toHaveLength(3);
    expect(page("original")).toEqual([]);
    expect(rewinds.rewoundRuns(db, threadId)).toEqual(new Set(["original"]));
  });

  it("keeps a branch's session when the branch ran nothing of its own", () => {
    const { db, run, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA")]);
    const rewind = rewindTo("BANANA");
    rewinds.switch(db, rewind.id, "fork");

    expect(rewinds.switch(db, rewind.id, null)).toMatchObject({ branch: "rewound", rewoundSession: "fork", originalSession: "original" });
  });

  it("marks an undo made before anything was said after the rewind at the end of what came back, not at the top", () => {
    const { db, run, rewindTo } = conversation();
    run("first", exchange("first", 10, "APPLE"));
    run("second", exchange("second", 20, "BANANA"));
    const rewind = rewindTo("BANANA");
    rewinds.switch(db, rewind.id, null);

    expect(rewinds.markerRun(db, rewind.id)).toBe("second");
  });

  it("marks where the conversation was rewound: after the run that still shows, or at the top", () => {
    const { db, run, rewindTo } = conversation();
    run("first", exchange("first", 10, "APPLE"));
    run("second", exchange("second", 20, "BANANA"));

    expect(rewinds.markerRun(db, rewindTo("BANANA").id)).toBe("first");
    expect(rewinds.markerRun(db, rewindTo("APPLE").id)).toBeNull();
  });

  it("lets only the conversation's latest rewind be undone, and older ones keep hiding what they hid", () => {
    const { db, threadId, run, page, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA")]);
    const older = rewindTo("BANANA");
    run("second", [...exchange("second", 40, "DATE"), ...exchange("second", 50, "EGG")]);
    const newer = rewindTo("EGG");

    expect(rewinds.latest(db, threadId)?.id).toBe(newer.id);
    expect(() => rewinds.switch(db, older.id, null)).toThrow("Only the latest rewind can be undone or redone.");
    expect(page("first")).toEqual(["Remember APPLE", "Noted APPLE", "turn.completed"]);
    expect(page("second")).toEqual(["Remember DATE", "Noted DATE", "turn.completed"]);
  });
});

describe("the message queue", () => {
  it("hands back every waiting message in order and empties", () => {
    const { db, threadId } = conversation();
    threadQueue.enqueue(db, { threadId, text: "First", attachments: ["/tmp/a.png"], requestKey: "a" });
    threadQueue.enqueue(db, { threadId, text: "Second", attachments: [], requestKey: "b" });

    expect(threadQueue.drain(db, threadId).map((message) => [message.text, message.attachments])).toEqual([
      ["First", ["/tmp/a.png"]],
      ["Second", []],
    ]);
    expect(threadQueue.list(db, threadId)).toEqual([]);
  });
});
