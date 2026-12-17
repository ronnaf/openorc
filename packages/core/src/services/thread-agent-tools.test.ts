import { Db, LedgerWriter, projects, rewinds, runs, threads } from "@openorc/db";
import { git } from "@openorc/git";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { RunService } from "./runs.js";
import { ThreadAgentTools } from "./thread-agent-tools.js";

/**
 * A conversation that said APPLE and BANANA, went back to BANANA, said six more things on the rewound branch, then
 * undid the rewind: APPLE and BANANA show again and the six runs after them show nothing.
 */
function undoneConversation() {
  const db = Db.memory();
  const project = projects.insert(db, { name: "demo", rootPath: "/tmp/demo", gitRemote: null, defaultBranch: "main", settings: {} });
  const conversation = (title: string) => threads.insert(db, { projectId: project.id, title, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
  const notes = conversation("Notes");
  const ledger = new LedgerWriter(db);
  let ts = 0;
  const exchange = (runId: string, threadId: string, word: string) => {
    runs.insert(db, { id: runId, taskId: null, threadId, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    ledger.push({ type: "message.completed", runId, ts: ++ts, messageId: `user-${word}`, role: "user", text: `Remember ${word}` });
    ledger.push({ type: "message.completed", runId, ts: ++ts, messageId: `reply-${word}`, role: "assistant", text: `Noted ${word}` });
    ledger.flush();
  };
  exchange("apple", notes.id, "APPLE");
  exchange("banana", notes.id, "BANANA");
  const banana = rewinds.userMessage(db, notes.id, "user-BANANA")!;
  const rewind = rewinds.rewind(db, { threadId: notes.id, messageId: "user-BANANA", eventId: banana.eventId, originalSession: null, forkFromSession: null, forkAt: null });
  for (const word of ["C1", "C2", "C3", "C4", "C5", "C6"]) exchange(word, notes.id, word);
  rewinds.switch(db, rewind.id, null);
  exchange("reader", conversation("Reader").id, "READER");
  const context = { messages: () => [], withCheckoutBranches: async <T>(rows: T[]) => rows };
  const tools = new ThreadAgentTools(db, { threadActivity: () => "idle" } as unknown as RunService, () => {}, context as unknown as ConstructorParameters<typeof ThreadAgentTools>[3]);
  return { tools, notes, own: runs.listForThread(db, notes.id) };
}

it("thread_read reads the newest runs the conversation still shows, past those an Undo emptied", async () => {
  const { tools, notes } = undoneConversation();

  expect((await tools.toolThreadRead("reader", notes.id))?.messages).toEqual([
    { role: "user", text: "Remember APPLE" },
    { role: "assistant", text: "Noted APPLE" },
    { role: "user", text: "Remember BANANA" },
    { role: "assistant", text: "Noted BANANA" },
  ]);
});

it("a joining agent's handoff carries what the conversation still shows, past the runs an Undo emptied", () => {
  const { tools, notes, own } = undoneConversation();

  const brief = tools.handoffBrief(notes, own);

  expect(brief).toContain("What the user asked, most recent last:\n- Remember APPLE\n- Remember BANANA");
  expect(brief).toContain("The previous agent's last reply:\nNoted BANANA");
});

it("shows a checkout's branch for a repository, and none for a plain folder inside one", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "openorc-branches-")));
  try {
    await git(root, ["init", "-q", "-b", "feature"]);
    const plain = path.join(root, "plain");
    await mkdir(plain);
    const db = Db.memory();
    const conversation = (rootPath: string) => {
      const project = projects.insert(db, { name: path.basename(rootPath), rootPath, gitRemote: null, defaultBranch: null, settings: {} });
      return threads.insert(db, { projectId: project.id, title: "Here", agent: "claude", model: null, mode: "act", permissionMode: "trusted", workspaceMode: "current" });
    };
    const tools = new ThreadAgentTools(db, {} as RunService, () => {}, {} as ConstructorParameters<typeof ThreadAgentTools>[3]);
    const rows = await tools.withCheckoutBranches([conversation(root), conversation(plain)]);
    expect(rows.map((row) => row.branch)).toEqual(["feature", null]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
