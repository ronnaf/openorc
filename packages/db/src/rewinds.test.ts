import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@openorc/protocol";
import { Db } from "./database.js";
import { forkViews, runView } from "./fork-views.js";
import { lastThreadMessage } from "./last-message.js";
import { LedgerWriter, listEvents } from "./ledger.js";
import { plans } from "./plans.js";
import { projects, runs, threads } from "./repos.js";
import { rewinds } from "./rewinds.js";
import { messages } from "./search.js";
import { subagents } from "./subagents.js";
import { transcriptPage } from "./transcript-page.js";

const say = (runId: string, ts: number, role: "user" | "assistant", text: string): AgentEvent => ({ type: "message.completed", runId, ts, messageId: `${role}-${text}`, role, text });
const turn = (runId: string, ts: number): AgentEvent => ({ type: "turn.completed", runId, ts, turnId: `turn-${ts}`, status: "success", durationMs: 1 });
/** One exchange: the user's message, the reply and the end of the turn. */
const exchange = (runId: string, ts: number, word: string) => [say(runId, ts, "user", `Remember ${word}`), say(runId, ts + 1, "assistant", `Noted ${word}`), turn(runId, ts + 2)];

function conversation() {
  const db = Db.memory();
  const project = projects.insert(db, { name: "demo", rootPath: "/tmp/demo", gitRemote: null, defaultBranch: "main", settings: {} });
  const insertThread = (title: string, forkedFromId?: string) =>
    threads.insert(db, { projectId: project.id, title, agent: "claude", model: null, mode: "act", permissionMode: "trusted", forkedFromId }).id;
  const threadId = insertThread("Code words");
  const otherThreadId = insertThread("Elsewhere");
  const writer = new LedgerWriter(db);
  const run = (id: string, events: AgentEvent[], thread = threadId) => {
    if (!runs.get(db, id)) runs.insert(db, { id, taskId: null, threadId: thread, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    for (const event of events) writer.push(event);
    writer.flush();
  };
  const said = (runId: string, options: { includeRewound?: boolean } = {}) =>
    listEvents(db, runId, { kinds: ["message.completed"], ...options }).flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
  const page = (runId: string) => transcriptPage(db, runId, {}).events.map((event) => (event.type === "message.completed" ? event.text : event.type));
  const found = (query: string) => messages.search(db, query).map((hit) => `${hit.threadTitle}: ${hit.snippet}`);
  const rewindTo = (word: string) => {
    const target = rewinds.userMessage(db, threadId, `user-Remember ${word}`)!;
    return rewinds.rewind(db, { threadId, messageId: `user-Remember ${word}`, eventId: target.eventId, originalSession: "original", forkFromSession: "original", forkAt: "reply" });
  };
  /** A subagent the agent started under `parent` from run `hostRunId`, which was asked `prompt` and answered. */
  const helper = (title: string, parent: string, hostRunId: string, ts: number, prompt: string) => {
    const helperId = threads.insert(db, { projectId: project.id, title, agent: "claude", model: null, mode: "act", permissionMode: "trusted", createdAt: ts }).id;
    threads.update(db, helperId, { parentThreadId: parent, parentRelation: "subagent" });
    run(`${title} run`, [say(`${title} run`, ts, "user", prompt), say(`${title} run`, ts + 1, "assistant", `Done: ${prompt}`)], helperId);
    subagents.insert(db, {
      threadId: helperId,
      runId: `${title} run`,
      hostRunId,
      rootThreadId: threadId,
      nativeId: title,
      toolCallId: null,
      taskId: null,
      agentType: "Explore",
      prompt,
      status: "completed",
      result: null,
      startedAt: ts,
      endedAt: ts + 1,
    });
    return helperId;
  };
  /** The project's conversations as the sidebar's tree and the flat list name them, the conversation's own children, and its agent's helpers. */
  const listed = () => ({
    tree: threads
      .list(db, { projectId: project.id, includeChildren: true })
      .map((thread) => thread.title)
      .sort(),
    flat: threads
      .list(db, { projectId: project.id })
      .map((thread) => thread.title)
      .sort(),
    children: threads.children(db, threadId).map((thread) => thread.title),
    helpers: subagents
      .forRoot(db, threadId)
      .map((row) => row.nativeId)
      .sort(),
  });
  /** A turn in Plan mode on `word`: the user's message, then Claude's plan for it, finished as the turn ends. */
  const planTurn = (runId: string, ts: number, word: string) => {
    run(runId, []);
    const events: AgentEvent[] = [
      say(runId, ts, "user", `Remember ${word}`),
      { type: "plan.updated", runId, ts: ts + 1, documentId: `plan-${word}`, text: `Plan ${word}`, complete: true },
      turn(runId, ts + 1),
    ];
    for (const event of events) plans.capture(db, { ...runs.get(db, runId)!, mode: "plan" }, event);
    run(runId, events);
  };
  return { db, threadId, otherThreadId, insertThread, run, said, page, found, rewindTo, helper, listed, planTurn };
}

describe("a rewind", () => {
  it("leaves the message and everything after it out of the transcript, search, the preview and every reader but those that ask for them", () => {
    const { db, threadId, otherThreadId, run, said, page, found, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA"), ...exchange("first", 30, "CHERRY")]);
    // Another conversation's events written before the rewind fall inside its range by id, and must stay.
    run("other", exchange("other", 35, "BANANA"), otherThreadId);

    const rewind = rewindTo("BANANA");

    expect(rewind).toMatchObject({ branch: "rewound", originalSession: "original", forkFromSession: "original", forkAt: "reply" });
    expect(page("first")).toEqual(["Remember APPLE", "Noted APPLE", "turn.completed"]);
    expect(transcriptPage(db, "first", { turns: 1 })).toMatchObject({ fromTurn: 0 });
    expect(said("first")).toEqual(["Remember APPLE", "Noted APPLE"]);
    expect(said("first", { includeRewound: true })).toHaveLength(6);
    expect(found("Noted").sort()).toEqual(["Code words: Noted APPLE", "Elsewhere: Noted BANANA"]);
    expect(lastThreadMessage(db, threadId, 100)).toMatchObject({ text: "Noted APPLE" });
    expect(rewinds.userMessage(db, threadId, "user-Remember CHERRY")).toBeNull();
    expect(page("other")).toHaveLength(3);
  });

  it("leaves a message out of search when it was said in the same millisecond as the one before it", () => {
    const { run, found, rewindTo } = conversation();
    // A queued message goes out the moment the reply before it ends.
    run("first", [say("first", 10, "user", "Remember APPLE"), say("first", 11, "assistant", "Noted APPLE"), turn("first", 11), say("first", 11, "user", "Remember QUOKKA")]);

    rewindTo("QUOKKA");

    expect(found("QUOKKA")).toEqual([]);
    expect(found("APPLE").sort()).toEqual(["Code words: Noted APPLE", "Code words: Remember APPLE"]);
  });

  it("takes the subagents started in what it left out, and theirs, out of the sidebar, search and the conversation's helpers, and an undo swaps them back", () => {
    const { db, threadId, run, found, rewindTo, helper, listed } = conversation();
    run("first", exchange("first", 10, "APPLE"));
    helper("Early helper", threadId, "first", 13, "Read the APPLE notes");
    run("first", exchange("first", 20, "BANANA"));
    const late = helper("Late helper", threadId, "first", 23, "Look for ZEBRAQUOKKA");
    helper("Nested helper", late, "first", 24, "Dig for ZEBRAQUOKKA");

    const rewind = rewindTo("BANANA");
    run("second", exchange("second", 40, "DATE"));
    helper("Rewound helper", threadId, "second", 43, "Seek PELICAN");

    const early = ["Code words", "Early helper", "Elsewhere"];
    expect(listed()).toEqual({ tree: [...early, "Rewound helper"], flat: [...early, "Rewound helper"], children: ["Early helper", "Rewound helper"], helpers: ["Early helper", "Rewound helper"] });
    expect(found("ZEBRAQUOKKA")).toEqual([]);
    expect(found("APPLE notes")).toEqual(["Early helper: Read the APPLE notes", "Early helper: Done: Read the APPLE notes"]);
    expect(found("PELICAN")).toHaveLength(2);

    rewinds.switch(db, rewind.id, null);
    const original = ["Early helper", "Late helper", "Nested helper"];
    expect(listed()).toEqual({
      tree: ["Code words", "Elsewhere", ...original].sort(),
      flat: ["Code words", "Elsewhere", ...original].sort(),
      children: ["Early helper", "Late helper"],
      helpers: original,
    });
    expect(found("ZEBRAQUOKKA")).toHaveLength(4);
    expect(found("PELICAN")).toEqual([]);
  });

  it("takes the plans made in what it left out off the conversation's plans, and an undo swaps them back", () => {
    const { db, threadId, rewindTo, planTurn } = conversation();
    const shownPlans = () => plans.list(db, threadId).map((plan) => plan.text);
    planTurn("first", 20, "BANANA");
    // A message queued behind the plan goes out the moment the plan's turn ends.
    planTurn("first", 21, "CHERRY");

    const rewind = rewindTo("CHERRY");
    planTurn("second", 40, "DATE");
    expect(shownPlans()).toEqual(["Plan DATE", "Plan BANANA"]);

    rewinds.switch(db, rewind.id, null);
    expect(shownPlans()).toEqual(["Plan CHERRY", "Plan BANANA"]);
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

  it("keeps what Claude said before taking in a message sent while it worked, and leaves out the message and everything from the take-in", () => {
    const { db, threadId, insertThread, run, page, found } = conversation();
    const ask = "user-Reply with just OK.";
    run("first", [
      say("first", 10, "user", "Count to six hundred"),
      { type: "turn.started", runId: "first", ts: 11, turnId: "counting" },
      say("first", 12, "user", "Reply with just OK."),
      say("first", 13, "assistant", "Six hundred. The answer is FORTY-TWO."),
      { type: "message.received", runId: "first", ts: 14, messageId: ask },
      say("first", 15, "assistant", "OK"),
      turn("first", 16),
    ]);
    run("second", exchange("second", 20, "DATE"));
    const kept = ["Count to six hundred", "turn.started", "Six hundred. The answer is FORTY-TWO."];

    const rewind = rewinds.rewind(db, {
      threadId,
      messageId: ask,
      eventId: rewinds.userMessage(db, threadId, ask)!.eventId,
      originalSession: "original",
      forkFromSession: "original",
      forkAt: "reply",
    });

    expect(page("first")).toEqual(kept);
    expect(rewinds.rewoundRuns(db, threadId)).toEqual(new Set(["second"]));
    expect(rewinds.markerRun(db, rewind.id)).toBe("first");
    expect(rewinds.userMessage(db, threadId, ask)).toBeNull();
    expect(found("FORTY")).toEqual(["Code words: Six hundred. The answer is FORTY-TWO."]);
    expect(found("Reply")).toEqual([]);
    expect(lastThreadMessage(db, threadId, 100)).toMatchObject({ text: "Six hundred. The answer is FORTY-TWO." });
    const fork = insertThread("Fork", threadId);
    forkViews.record(db, fork, threadId, null);
    expect(transcriptPage(db, "first", {}, runView(db, fork, "first")).events.map((event) => (event.type === "message.completed" ? event.text : event.type))).toEqual(kept);

    rewinds.switch(db, rewind.id, null);
    expect(page("first")).toEqual(["Count to six hundred", "turn.started", "Reply with just OK.", "Six hundred. The answer is FORTY-TWO.", "message.received", "OK", "turn.completed"]);
    expect(page("second")).toHaveLength(3);
    rewinds.switch(db, rewind.id, null);
    expect(page("first")).toEqual(kept);
  });

  it("keeps the result of a tool that finished before Claude took in a message sent while it ran", () => {
    const { db, threadId, run, page } = conversation();
    const ask = "user-Also run the linter";
    run("first", [
      say("first", 10, "user", "Run the tests"),
      { type: "tool.started", runId: "first", ts: 11, toolCallId: "tests", name: "Bash", input: { command: "pnpm test" }, parentToolCallId: null },
      say("first", 12, "user", "Also run the linter"),
      { type: "tool.completed", runId: "first", ts: 13, toolCallId: "tests", name: "Bash", output: "passed", isError: false },
      { type: "message.received", runId: "first", ts: 14, messageId: ask },
      say("first", 15, "assistant", "The tests pass. Linting now."),
      turn("first", 16),
    ]);

    rewinds.rewind(db, { threadId, messageId: ask, eventId: rewinds.userMessage(db, threadId, ask)!.eventId, originalSession: "original", forkFromSession: "original", forkAt: "passed" });

    expect(page("first")).toEqual(["Run the tests", "tool.started", "tool.completed"]);
  });

  it("leaves out a second message sent while the same tool ran, which Claude took in together with the first", () => {
    const { db, threadId, run, page, found } = conversation();
    const first = "user-Also run the linter";
    const second = "user-And the type check";
    run("first", [
      say("first", 10, "user", "Run the tests"),
      { type: "tool.started", runId: "first", ts: 11, toolCallId: "tests", name: "Bash", input: { command: "pnpm test" }, parentToolCallId: null },
      say("first", 12, "user", "Also run the linter"),
      say("first", 13, "user", "And the type check"),
      { type: "tool.completed", runId: "first", ts: 14, toolCallId: "tests", name: "Bash", output: "passed", isError: false },
      { type: "message.received", runId: "first", ts: 15, messageId: first },
      { type: "message.received", runId: "first", ts: 15, messageId: second },
      say("first", 16, "assistant", "The tests pass. Linting and checking types now."),
      turn("first", 17),
    ]);

    rewinds.rewind(db, { threadId, messageId: first, eventId: rewinds.userMessage(db, threadId, first)!.eventId, originalSession: "original", forkFromSession: "original", forkAt: "passed" });

    expect(page("first")).toEqual(["Run the tests", "tool.started", "tool.completed"]);
    expect(rewinds.userMessage(db, threadId, second)).toBeNull();
    expect(found("type check")).toEqual([]);
  });

  it("keeps the subagents and the plan Claude started before taking in a message sent while it worked, and takes out those from after", () => {
    const { db, threadId, run, helper, listed } = conversation();
    const ask = "user-Also cover the tests";
    const plan = (ts: number, text: string): AgentEvent => ({ type: "plan.updated", runId: "first", ts, documentId: text, text, complete: true });
    const planned = (events: AgentEvent[]) => {
      for (const event of events) plans.capture(db, { ...runs.get(db, "first")!, mode: "plan" }, event);
      run("first", events);
    };
    planned([say("first", 10, "user", "Plan the work"), { type: "turn.started", runId: "first", ts: 11, turnId: "planning" }, say("first", 12, "user", "Also cover the tests")]);
    helper("Kept helper", threadId, "first", 13, "Read the notes");
    planned([plan(15, "Plan without tests"), { type: "message.received", runId: "first", ts: 16, messageId: ask }]);
    helper("Late helper", threadId, "first", 17, "Read the tests");
    planned([plan(19, "Plan with tests"), turn("first", 20)]);

    rewinds.rewind(db, { threadId, messageId: ask, eventId: rewinds.userMessage(db, threadId, ask)!.eventId, originalSession: "original", forkFromSession: "original", forkAt: "plan" });

    expect(listed().helpers).toEqual(["Kept helper"]);
    expect(plans.list(db, threadId).map((shown) => shown.text)).toEqual(["Plan without tests"]);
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

  it("marks a later rewind after what still shows, past the runs an earlier rewind took out", () => {
    const { db, run, rewindTo } = conversation();
    run("first", exchange("first", 10, "APPLE"));
    run("second", exchange("second", 20, "BANANA"));
    rewindTo("BANANA");
    run("third", exchange("third", 40, "DATE"));

    expect(rewinds.markerRun(db, rewindTo("DATE").id)).toBe("first");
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

  it("goes with its conversation when the conversation is deleted, and a fork's view goes with the fork", () => {
    const { db, threadId, insertThread, run, rewindTo } = conversation();
    run("first", [...exchange("first", 10, "APPLE"), ...exchange("first", 20, "BANANA")]);
    rewindTo("BANANA");
    const fork = insertThread("Fork", threadId);
    forkViews.record(db, fork, threadId, null);
    const rows = () => ["thread_rewinds", "thread_rewind_ranges", "thread_fork_views"].map((table) => (db.stmt(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    expect(rows()).toEqual([1, 1, 1]);

    threads.delete(db, fork);
    threads.delete(db, threadId);
    expect(rows()).toEqual([0, 0, 0]);
  });
});
