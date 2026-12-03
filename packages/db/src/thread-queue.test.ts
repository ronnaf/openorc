import { expect, it } from "vitest";
import { Db } from "./database.js";
import { projects, threads } from "./repos.js";
import { threadQueue } from "./thread-queue.js";

it("hands back every waiting message in order and empties", () => {
  const db = Db.memory();
  const project = projects.insert(db, { name: "demo", rootPath: "/tmp/demo", gitRemote: null, defaultBranch: "main", settings: {} });
  const threadId = threads.insert(db, { projectId: project.id, title: "Queue", agent: "claude", model: null, mode: "act", permissionMode: "trusted" }).id;
  threadQueue.enqueue(db, { threadId, text: "First", attachments: ["/tmp/a.png"], requestKey: "a" });
  threadQueue.enqueue(db, { threadId, text: "Second", attachments: [], requestKey: "b" });

  expect(threadQueue.drain(db, threadId).map((message) => [message.text, message.attachments])).toEqual([
    ["First", ["/tmp/a.png"]],
    ["Second", []],
  ]);
  expect(threadQueue.list(db, threadId)).toEqual([]);
});
