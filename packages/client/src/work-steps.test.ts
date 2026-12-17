import { expect, it } from "vitest";
import type { Block } from "./transcript.js";
import { liveHeadline, narrationTitle, reasoningSections, workEntries, type WorkEntry } from "./work-steps.js";
import { callParts, chipCalls } from "./work-chips.js";
import { turnReceipt } from "./work-receipt.js";
import { workObjects, type ReadObject } from "./work-objects.js";
import { actLines, failedRows, lineEnd, lineOpens, lineWords, rolledLines, stepRows, stepSentence } from "./work-lines.js";
import { noticeWords } from "./work-notices.js";

const tool = (id: string, name: string, input: unknown, done = true, extra: Partial<Extract<Block, { kind: "tool" }>> = {}): Block => ({ id, kind: "tool", name, input, done, at: 1000, ...extra });
const thinking = (id: string, text: string, live = false): Block => ({ id, kind: "thinking", text, startedAt: 500, endedAt: live ? null : 900 });
const activity = (id: string, label: string, status: "running" | "success" = "success", text = ""): Block => ({ id, kind: "activity", label, status, text, at: 1000 });
const narration = (id: string, text: string, streaming = false): Block => ({ id, kind: "message", role: "assistant", text, streaming, at: 800 });
const shell = (id: string, command: string, actions: object[], done = true) => tool(id, "shell", { command, commandActions: actions }, done);

/** Each entry as readable lines: "#" a phase the agent named, "~" one named after its calls, then its groups. */
function outline(entries: WorkEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "plan") return [`plan ${entry.items.map((item) => `${item.status}:${item.text}`).join(", ")}`];
    if (entry.kind === "blocks") return [`blocks ${entry.blocks.map((block) => block.id).join(",")}`];
    const { phase } = entry;
    const chip = (c: { label: string; added?: number; removed?: number }) => `[${c.label}${c.added ? ` +${c.added}` : ""}${c.removed ? ` -${c.removed}` : ""}]`;
    return [
      `${phase.origin === "summary" ? "~" : "#"} ${phase.title}`,
      ...phase.sections.map((section) => `  ${section.label}: ${section.chips.map(chip).join(" ")}`.trimEnd()),
      ...(phase.extras.length ? [`  + ${phase.extras.map((block) => block.id).join(",")}`] : []),
    ];
  });
}

it("splits Codex reasoning into titled sections and keeps each body", () => {
  expect(reasoningSections("**Inspecting the row**\n\nI need the status code.\n\n**Planning the edit**\n\nSmall change.\n\nStill planning.")).toEqual([
    { title: "Inspecting the row", body: "I need the status code." },
    { title: "Planning the edit", body: "Small change.\n\nStill planning." },
  ]);
  expect(reasoningSections("Plain reasoning without a heading")).toEqual([]);
});

it("titles a phase with the sentence of the narration that says what comes next", () => {
  expect(narrationTitle("Reading the task editor code to find the bug.")).toBe("Reading the task editor code to find the bug");
  expect(narrationTitle("Fonts installed. Briefing the asset thread on the new files.")).toBe("Briefing the asset thread on the new files");
  expect(narrationTitle("I've read the full 34-page guide. Now mapping the components.")).toBe("Mapping the components");
  expect(narrationTitle("Committing only my files, split by topic. The rest stays.")).toBe("Committing only my files, split by topic");
  expect(narrationTitle("Checking **`agentQuiet`** in [the row](src/row.tsx).")).toBe("Checking agentQuiet in the row");
  expect(narrationTitle("The core keeps the thread running while a command lives. Checking the ledger to confirm.")).toBe("Checking the ledger to confirm");
  expect(narrationTitle("The tests ran clean against the new parser. Nothing else changed.")).toBe("The tests ran clean against the new parser");
  expect(narrationTitle("Let me look at the comp carefully.")).toBe("Look at the comp carefully");
  expect(narrationTitle("The row only shows an icon today. I'll put the quiet time beside it.")).toBe("Put the quiet time beside it");
  expect(narrationTitle("I’ll start by exploring the project structure.")).toBe("Exploring the project structure");
  expect(narrationTitle("Immaculate is available. I'm using it with the design guide.")).toBe("Using it with the design guide");
});

it("heads Codex work with its reasoning titles and groups what each phase touched", () => {
  const blocks = [
    thinking("r1", "**Inspecting the status row**\n\nFind where the row renders."),
    shell("c1", "rg --files src && rg 'ThreadStatus'", [
      { type: "listFiles", command: "rg --files src", path: "src" },
      { type: "search", command: "rg 'ThreadStatus'", query: "ThreadStatus" },
    ]),
    shell("c2", "sed -n 1,40p src/status.tsx", [{ type: "read", command: "sed -n 1,40p src/status.tsx", name: "status.tsx", path: "src/status.tsx" }]),
    shell("c3", "rg agentQuiet", [{ type: "search", command: "rg agentQuiet", query: "agentQuiet" }]),
    thinking("r2", "**Updating the row**"),
    tool("p1", "apply_patch", [{ path: "src/ThreadStatusIndicator.tsx", kind: "update", diff: "@@ -1,2 +1,3 @@\n-a\n+b\n+c" }]),
    shell("c4", "pnpm test", [{ type: "unknown", command: "pnpm test" }]),
  ];
  expect(outline(workEntries(blocks))).toEqual([
    "# Inspecting the status row",
    "  Listed: [src]",
    "  Searched: [“ThreadStatus”] [“agentQuiet”]",
    "  Read: [status.tsx]",
    "# Updating the row",
    "  Edited: [ThreadStatusIndicator.tsx +2 -1]",
    "  Ran: [Run the tests]",
  ]);
  const [first] = workEntries(blocks);
  expect(first?.kind === "phase" && first.phase.detail).toBe("Find where the row renders.");
});

it("keeps Codex's reasoning titles from splitting the work into a phase per call", () => {
  // Titles with no call between them fold into the next title, as the steps that led there.
  const folded = workEntries([thinking("r1", "**Reading the comp**\n\n**Checking the guide**"), thinking("r2", "**Capturing references**"), tool("c1", "shell", { command: "ls" })]);
  expect(outline(folded)).toEqual(["# Capturing references", "  Listed: [this folder]"]);
  expect(folded[0]?.kind === "phase" && folded[0].phase.thoughts.map((thought) => thought.title)).toEqual(["Reading the comp", "Checking the guide"]);
  // Inside a narrated phase, titles are its steps rather than phases of their own.
  const narrated = workEntries([
    narration("n1", "I'll study the opening sequence."),
    thinking("r1", "**Scrolling 680 pixels**"),
    tool("b1", "openorc.browser", { action: "scroll" }),
    thinking("r2", "**Capturing the hero**"),
    tool("b2", "openorc.browser", { action: "screenshot" }),
  ]);
  // The browser's calls read as what each did, in the order they happened.
  expect(outline(narrated)).toEqual(["# Study the opening sequence", "  Scrolled the page:", "  Took a screenshot:"]);
  expect(narrated[0]?.kind === "phase" && narrated[0].phase.thoughts.map((thought) => thought.title)).toEqual(["Scrolling 680 pixels", "Capturing the hero"]);
  expect(liveHeadline(narrated, [narration("n1", "I'll study the opening sequence."), thinking("r3", "**Comparing the frames**", true)])).toMatchObject({ entryId: "phase-n1" });
});

it("opens Claude's phases at its narration and names earlier calls after what they did", () => {
  const blocks = [
    tool("t1", "Read", { file_path: "/repo/src/a.ts" }),
    tool("t2", "Read", { file_path: "/repo/src/b.ts" }),
    tool("t3", "Grep", { pattern: "agentQuiet" }),
    narration("n1", "Found the row. Now checking where threads are marked running."),
    tool("t4", "Bash", { command: "rg -n running packages/core", description: "Find where threads are marked running" }),
    tool("t5", "Read", { file_path: "/repo/src/c.ts" }),
    tool("t6", "Edit", { file_path: "/repo/src/d.ts", old_string: "keep\nold\nkeep", new_string: "keep\nnew\nkeep" }),
    tool("t7", "Bash", { command: "pnpm test", description: "Run the desktop tests" }),
    tool("t8", "mcp__claude_ai_Figma__get_design_context", {}),
  ];
  expect(outline(workEntries(blocks))).toEqual([
    "~ Read 2 files, searched once",
    "  Read: [a.ts] [b.ts]",
    "  Searched: [agentQuiet]",
    "# Checking where threads are marked running",
    "  Searched: [Find where threads are marked running]",
    "  Read: [c.ts]",
    "  Edited: [d.ts +1 -1]",
    "  Ran: [Run the desktop tests]",
    "  Used Figma: [get design context]",
  ]);
});

it("names a phase with one described command after it, a known command plainly, and anything else by its first line", () => {
  expect(outline(workEntries([tool("t1", "Bash", { command: "pnpm test", description: "Run the desktop tests" })]))).toEqual(["~ Run the desktop tests", "  Ran: [Run the desktop tests]"]);
  const known = [tool("c1", "shell", { command: `/bin/zsh -lc "python3 - <<'PY'\nprint(1)\nPY"` }), tool("c2", "shell", { command: "git status --short" })];
  expect(outline(workEntries(known))).toEqual(["~ Ran a Python script and checked git status", "  Ran: [Run a Python script] [Check git status]"]);
  expect(outline(workEntries([tool("c3", "shell", { command: "cd /tmp && opencode serve --help" })]))).toEqual(["~ Ran a command", "  Ran: [opencode serve --help]"]);
});

it("names a summary's runs by what they were, and counts them only past three", () => {
  const looked = [tool("c1", "Bash", { command: "sed -n 1,20p a.ts" }), tool("c2", "Bash", { command: "rg -n foo src" }), tool("c3", "Bash", { command: "pnpm test" })];
  expect(outline(workEntries(looked))[0]).toBe("~ Read a file, searched once");
  expect(outline(workEntries([tool("c1", "Bash", { command: "pnpm test" }), tool("c2", "Bash", { command: "pnpm typecheck" })]))[0]).toBe("~ Ran the tests and the typecheck");
  const many = ["pnpm test", "pnpm typecheck", "pnpm lint", "git status"].map((command, index) => tool(`m${index}`, "Bash", { command }));
  expect(outline(workEntries(many))[0]).toBe("~ Ran 4 commands");
});

it("drops waiting and startup signals, keeps reasoning with the call it led to, and keeps milestones in their phase", () => {
  const blocks = [
    activity("activity-startup", "Starting Claude Code"),
    activity("activity-request-1", "Waiting for Claude"),
    thinking("empty", ""),
    thinking("why", "The row needs the quiet time."),
    tool("t1", "Read", { file_path: "src/a.ts" }),
    tool("send", "openorc.thread_send", { target: "assets", text: "Done" }),
    narration("n1", "Now the edit."),
    thinking("after", "Checking the result."),
  ];
  const entries = workEntries(blocks);
  expect(outline(entries)).toEqual(["~ Read a file", "  Read: [a.ts]", "  + send", "# The edit", "blocks after"]);
  expect(entries[0]?.kind === "phase" && entries[0].phase.sections[0]!.blocks.map((block) => block.id)).toEqual(["empty", "why", "t1"]);
  expect(outline(workEntries(blocks, true, "send"))).toEqual(["~ Read a file", "  Read: [a.ts]", "blocks send", "# The edit", "blocks after"]);
});

it("opens an edit chip to its own file's part of a patch, so the diff is the one its numbers count", () => {
  const patch = tool("p1", "apply_patch", [
    { path: "src/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" },
    { path: "src/b.ts", kind: "add", diff: "+c" },
  ]);
  const [first] = callParts(patch);
  expect(first?.chip).toMatchObject({ kind: "edit", path: "src/a.ts", added: 1, removed: 1 });
  const calls = chipCalls({ ...first!.chip!, blocks: [patch] });
  expect(calls.map((block) => block.kind === "tool" && block.input)).toEqual([[{ path: "src/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }]]);
  expect(callParts(tool("r1", "Read", { file_path: "src/a.ts" }))[0]?.chip).toMatchObject({ kind: "file", path: "src/a.ts" });
});

it("still shows a turn that only started or only thought", () => {
  expect(outline(workEntries([activity("activity-startup", "Starting OpenCode")]))).toEqual(["blocks activity-startup"]);
  expect(outline(workEntries([thinking("lone", "")]))).toEqual(["blocks lone"]);
});

it("turns Codex plan updates and Claude todos into checklists", () => {
  const plan = activity("activity-plan-turn", "Plan", "running", "Ship the row\ncompleted: Inspect\nin_progress: Edit\npending: Test");
  const todos = tool("todo", "TodoWrite", { todos: [{ content: "Inspect", status: "completed", activeForm: "Inspecting" }] });
  expect(outline(workEntries([plan, todos]))).toEqual(["plan completed:Inspect, in_progress:Edit, pending:Test", "plan completed:Inspect"]);
});

it("names the one thing happening now, wherever it sits", () => {
  const head = (blocks: Block[], turn = blocks) => liveHeadline(workEntries(blocks), turn);
  expect(head([thinking("r1", "**Running the tests**"), tool("c1", "shell", { command: "pnpm test" }, false)])).toMatchObject({ label: "Running the tests", entryId: "phase-r1", since: 500 });
  expect(head([narration("n1", "I'll study the opening."), thinking("r1", "**Scrolling to the logos**", true)])).toMatchObject({ label: "Scrolling to the logos", entryId: "phase-n1" });
  expect(head([tool("c1", "shell", { command: "pnpm test" }, false)])).toMatchObject({ label: "Running the tests", entryId: "phase-c1" });
  expect(head([tool("c1", "shell", { command: "sed -n 1,40p src/a.ts" }, false)])).toMatchObject({ label: "Reading a.ts" });
  expect(head([tool("c1", "Bash", { command: "pnpm test", description: "Run the tests" }, false)])).toMatchObject({ label: "Run the tests" });
  expect(head([narration("n1", "Checking the ledger."), tool("c1", "Bash", { command: "sqlite3", description: "Read the ledger" }, false)])).toMatchObject({
    label: "Checking the ledger",
    since: 800,
  });
  // Between calls the newest phase keeps the line, so nothing folds and reopens on every call.
  expect(head([tool("t1", "Read", { file_path: "a.ts" }), thinking("live", "", true)])).toMatchObject({ label: "Thinking", entryId: "phase-t1" });
  expect(head([narration("n1", "Checking the ledger."), tool("c1", "Read", { file_path: "a.ts" }), thinking("live", "", true)])).toMatchObject({ label: "Checking the ledger", entryId: "phase-n1" });
  expect(head([tool("t1", "Read", { file_path: "a.ts" })])).toMatchObject({ label: "Reading a.ts", entryId: "phase-t1" });
  expect(head([activity("activity-request-3", "Waiting for Claude", "running")])).toMatchObject({ label: "Waiting for Claude", entryId: null });
  expect(head([])).toMatchObject({ label: "Working", entryId: null });
  // A thought no step shows reads under the live line; one the agent titled is the step its title names, which shows its words.
  expect(head([thinking("live", "Three places write a session.", true)])).toMatchObject({ thinking: "Three places write a session.", aside: "Three places write a session." });
  const titled = head([thinking("live", "**Moving the writes**\n\nBoth callers pass the same values.", true)]);
  expect(titled).toMatchObject({ thinking: "**Moving the writes**\n\nBoth callers pass the same values." });
  expect(titled).not.toHaveProperty("aside");
  // A streaming reply below the work speaks for itself.
  expect(head([tool("t1", "Read", { file_path: "a.ts" })], [tool("t1", "Read", { file_path: "a.ts" }), narration("reply", "Done", true)])).toBeNull();
  // Once it has finished and the turn goes on, it names the step it announced; the work above it stays done.
  const note = narration("note", "The spacing is fixed and Preview shows it. Next I'll build the site to make sure nothing else used those rules.");
  expect(head([tool("t1", "Read", { file_path: "a.ts" })], [tool("t1", "Read", { file_path: "a.ts" }), note])).toEqual({
    label: "Build the site to make sure nothing else used those rules",
    since: 800,
    entryId: null,
  });
});

it("sums up a finished turn by the files it changed and the last check it ran", () => {
  const edit = tool("e1", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" });
  const failedEdit = tool("e2", "Edit", { file_path: "/repo/b.ts", old_string: "a", new_string: "b" }, true, { isError: true });
  const tests = (id: string, command: string, isError = false) => tool(id, "Bash", { command, description: "Run tests" }, true, { isError });
  expect(turnReceipt([edit, failedEdit, tests("t1", "pnpm --filter desktop test", true), tests("t2", "pnpm --filter desktop test")])).toEqual(["1 file changed", "tests passed"]);
  expect(turnReceipt([tests("t1", "npx tsc --noEmit -p .", true)])).toEqual(["typecheck failed"]);
  expect(turnReceipt([tests("t1", "npx vitest run 2>&1 | tail -5")])).toEqual(["tests ran"]);
  expect(turnReceipt([tests("t1", "test -d .codegraph || echo none"), tool("r", "Read", { file_path: "a.ts" })])).toEqual([]);
});

it("folds the pictures a step looked at into its lines, and lets a finished pause go", () => {
  const view = (id: string, path: string, status: "running" | "success" | "error" = "success"): Block => ({
    id,
    kind: "activity",
    label: "Viewing image",
    status,
    text: "",
    detail: { type: "imageView", path },
    at: 1000,
  });
  const pause: Block = { id: "sleep", kind: "activity", label: "Waiting", status: "success", text: "", detail: { type: "sleep", durationMs: 30000 }, at: 1000 };
  const blocks = [narration("n1", "Checking the captures."), shell("c1", "pnpm build", []), view("v1", "/shots/light.png"), view("v2", "/shots/dark.png"), pause];
  // The pictures are the step's own things, under Viewed; the pause is filed with the calls and leaves no row.
  expect(outline(workEntries(blocks))).toEqual(["# Checking the captures", "  Ran: [Run the build]", "  Viewed: [light.png] [dark.png]", "  Waiting:"]);
  const phase = workEntries(blocks).find((entry) => entry.kind === "phase")!;
  if (phase.kind !== "phase") throw new Error("no phase");
  const objects = workObjects(phase.phase.blocks, phase.phase.blocks, false);
  // Pictures looked at back to back are one line, which the sentence counts with the rest.
  expect(actLines(objects).map((line) => `${lineWords(line).verb ?? ""} ${lineWords(line).name}`.trim())).toEqual(["Ran the build", "Viewed light.png, dark.png"]);
  expect(stepSentence(objects)?.text).toBe("Ran the build, viewed 2\u00a0images");
  expect(stepRows(phase.phase, objects)).toEqual({ rows: [], alone: [] });
  // One that failed stays a line of its own and says so.
  const failed = workObjects([view("v3", "/shots/gone.png", "error")], [], false);
  expect(failed.map((object) => [object.kind, object.state])).toEqual([["image", "failed"]]);
});

it("says a notice on a line of its own in a step's words, and what failed", () => {
  const notice = (
    label: string,
    status: "running" | "success" | "error" | "cancelled" | "disconnected",
    extra: Partial<Extract<Block, { kind: "activity" }>> = {},
  ): Extract<Block, { kind: "activity" }> => ({
    id: label,
    kind: "activity",
    label,
    status,
    text: "",
    at: 1000,
    ...extra,
  });
  expect(noticeWords(notice("Compacting context", "running"))).toEqual({ text: "Compacting context", failed: false, end: null });
  expect(noticeWords(notice("Compacting context", "success"))).toEqual({ text: "Compacted context", failed: false, end: null });
  expect(noticeWords(notice("Hook: sessionStart", "error"))).toEqual({ text: "The sessionStart hook failed", failed: true, end: null });
  // One with a way back names its own problem.
  expect(noticeWords(notice("Rate limit reached", "error", { recovery: { kind: "usage", provider: "claude" } }))).toEqual({ text: "Rate limit reached", failed: true, end: null });
  expect(noticeWords(notice("Compacting context", "error"))).toEqual({ text: "Compacting context failed", failed: true, end: null });
  // One the turn's end cut short did not run: it is named, and its end says how it was cut.
  expect(noticeWords(notice("Hook: preToolUse", "success")).text).toBe("Ran the preToolUse hook");
  expect(noticeWords(notice("Hook: preToolUse", "cancelled"))).toEqual({ text: "The preToolUse hook", failed: false, end: "Interrupted" });
  expect(noticeWords(notice("Compacting context", "disconnected"))).toEqual({ text: "Compacting context", failed: false, end: "Disconnected" });
});

it("leaves what the turn's end stopped out of what a step did, and says it apart", () => {
  const blocks = [
    tool("r", "Read", { file_path: "src/index.ts" }, true, { output: "export {};" }),
    tool("e", "Edit", { file_path: "src/index.ts", old_string: "a", new_string: "b" }, false),
    tool("t", "Bash", { command: "npx vitest run" }, false),
  ];
  // The turn ended with the edit and the test run still open.
  const objects = workObjects(blocks, blocks, false);
  expect(stepSentence(objects)).toEqual({ text: "Read index.ts, 2\u00a0stopped", failed: null });
  expect(actLines(objects).map((line) => lineEnd(line).result)).toEqual([null, { kind: "words", text: "Stopped", bad: false }, { kind: "words", text: "Stopped", bad: false }]);
  // Failures a run printed before it was stopped are still news.
  const failing = [tool("t", "Bash", { command: "npx vitest run" }, true, { output: " ❯ src/a.test.ts (3 tests | 2 failed)", status: "cancelled" })];
  expect(lineEnd(actLines(workObjects(failing, failing, false))[0]!).result).toEqual({ kind: "words", text: "2 failed", bad: true });
});

it("rolls up only the lines that are over while a step runs, and counts only those", () => {
  const command = (id: string, done: boolean) => tool(id, "Bash", { command: `./step-${id}.sh` }, done, done ? { output: "ok" } : {});
  // Five commands started together: none is over, so none is said to have run.
  const together = ["a", "b", "c", "d", "e"].map((id) => command(id, false));
  const running = workObjects(together, together, true);
  expect(stepSentence(running)).toBeNull();
  expect(rolledLines(actLines(running), running, 3)).toBeNull();
  // Two are over and one before the newest three still runs: it stays in view with them.
  const mixed = [command("a", true), command("b", false), command("c", true), command("d", true), command("e", false), command("f", false)];
  const objects = workObjects(mixed, mixed, true);
  const rolled = rolledLines(actLines(objects), objects, 3);
  expect(rolled?.sentence.text).toBe("Ran 2\u00a0commands");
  expect(rolled?.lines.map((line) => line.object.id)).toEqual(["a:0", "c:0"]);
  expect(rolled?.kept.map((line) => line.object.id)).toEqual(["b:0", "d:0", "e:0", "f:0"]);
  // A line the reader holds open stays where it is.
  const all = ["a", "b", "c", "d", "e", "f"].map((id) => command(id, true));
  const done = workObjects(all, all, true);
  expect(rolledLines(actLines(done), done, 3, new Set(["b:0"]))?.kept.map((line) => line.object.id)).toEqual(["b:0", "d:0", "e:0", "f:0"]);
  expect(rolledLines(actLines(done), done, 3, new Set(["b:0"]))?.sentence.text).toBe("Ran 2\u00a0commands");
});

it("marks a failure inside a folded line on that line", () => {
  const call = (id: string, failed: boolean) => tool(id, "mcp__acme__deploy_preview", { app: "web" }, true, failed ? { output: "boom", isError: true, status: "error" } : { output: "ok" });
  const ends = (blocks: Block[]) => actLines(workObjects(blocks, blocks, false)).map((line) => lineEnd(line).result);
  expect(ends([call("a", false), call("b", true)])).toEqual([{ kind: "words", text: "1 of 2 failed", bad: true }]);
  expect(ends([call("a", true), call("b", true)])).toEqual([{ kind: "words", text: "2 failed", bad: true }]);
  expect(ends([call("a", false), call("b", false)])).toEqual([{ kind: "words", text: "2 times", bad: false }]);
  const search = (id: string, pattern: string, extra: Partial<Extract<Block, { kind: "tool" }>>) => tool(id, "Grep", { pattern }, true, extra);
  const broken = search("s1", "checkout_v2(", { output: "regex parse error: unclosed group", isError: true, status: "error" });
  const found = search("s2", "checkout_v2", { output: "src/a.ts:3:checkout_v2()" });
  expect(ends([broken, found])).toEqual([{ kind: "words", text: "1 of 2 failed", bad: true }]);
  // On a line of its own a failed search says so.
  expect(ends([broken])).toEqual([{ kind: "words", text: "Failed", bad: true }]);
});

it("says a file written and then edited in one step was written, as its line does", () => {
  const blocks = [
    tool("w", "Write", { file_path: "src/new.ts", content: "export const a = 1;\n" }, true, { output: "File created successfully at: src/new.ts" }),
    tool("e", "Edit", { file_path: "src/new.ts", old_string: "1", new_string: "2" }, true, { output: "ok" }),
    tool("r", "Read", { file_path: "src/other.ts" }, true, { output: "x" }),
  ];
  const objects = workObjects(blocks, blocks, false);
  expect(stepSentence(objects)?.text).toBe("Wrote new.ts, read other.ts");
  expect(lineWords(actLines(objects)[0]!)).toMatchObject({ verb: "Wrote", name: "new.ts" });
});

it("quotes what was looked for once, and gives loading a tool nothing to open", () => {
  const named = (blocks: Block[]) => actLines(workObjects(blocks, blocks, false)).map((line) => `${lineWords(line).verb ?? ""} ${lineWords(line).name}`.trim());
  // Quotes inside a term turn single, so the term reads as one quote.
  expect(named([tool("s", "Grep", { pattern: 'view: "people"' }, true, { output: 'src/a.ts:3:  view: "people",' })])).toEqual(["Searched “view: ‘people’”"]);
  const lookup = [tool("t", "ToolSearch", { query: "select:mcp__openorc_1__browser" }, true, { output: "<functions></functions>" })];
  expect(named(lookup)).toEqual(["Loaded browser"]);
  // Its line says what it did; what it fetched is only the tool's definition.
  expect(workObjects(lookup, lookup, false).map(lineOpens)).toEqual([false]);
});

it("marks the files a failed read names, or all of its files when it names none", () => {
  const actions = [
    { type: "read", command: "cat src/a.ts", name: "a.ts", path: "/repo/src/a.ts" },
    { type: "read", command: "cat src/b.ts", name: "b.ts", path: "/repo/src/b.ts" },
  ];
  const marked = (output: string) => {
    const blocks = [tool("r", "shell", { command: "cat src/a.ts src/b.ts", commandActions: actions }, true, { output, isError: true, status: "error" })];
    const [read] = workObjects(blocks, blocks, false) as [ReadObject];
    const failed = failedRows(read);
    return read.rows.filter((row) => failed.has(row.key)).map((row) => row.label);
  };
  expect(marked("export const a = 1;\ncat: src/b.ts: No such file or directory")).toEqual(["b.ts"]);
  expect(marked("zsh: permission denied")).toEqual(["a.ts", "b.ts"]);
});

it("says what a tool whose verb needs its object did, without leaving the verb hanging", () => {
  const sentence = (blocks: Block[]) => stepSentence(workObjects(blocks, blocks, false))?.text;
  const diff = (id: string, path: string) => tool(id, "mcp__openorc_1__pull_request_diff", { path }, true, { output: "@@ -1 +1 @@" });
  expect(sentence([diff("d1", "src/a.ts")])).toBe("Read the pull request's changes");
  expect(sentence([diff("d1", "src/a.ts"), diff("d2", "src/b.ts")])).toBe("Read the changes to 2\u00a0files");
  expect(sentence([tool("t", "mcp__openorc_1__task_get", { id: "1234567890" }, true, { output: "{}" })])).toBe("Checked a task");
});

it("words every line as a verb and its thing in the line's tense, says a failure once, and counts failed tests as tests", () => {
  const blocks = [
    tool("t", "Bash", { command: "pnpm vitest run", description: "Run the queue tests" }, true, {
      output: " Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)",
      isError: true,
      status: "error",
    }),
    tool("c", "Bash", { command: "python3 build.py" }, true, { output: "Traceback (most recent call last):\nboom", isError: true, status: "error" }),
    tool("l", "Bash", { command: "ls .." }, true, { output: "a\nb" }),
  ];
  const objects = workObjects(blocks, blocks, false);
  const lines = actLines(objects).map((line) => [lineWords(line).verb, lineWords(line).name, lineEnd(line).result]);
  expect(lines).toEqual([
    // The agent's "Run the queue tests" says it ran.
    ["Ran", "the queue tests", { kind: "words", text: "2 failed", bad: true }],
    // The line names what failed, so its end needs only the word.
    ["Ran", "build.py", { kind: "words", text: "Failed", bad: true }],
    ["Listed", "the parent folder", null],
  ]);
  expect(stepSentence(objects.slice(0, 1))).toEqual({ text: "Ran the tests", failed: "2\u00a0tests failed" });
  // A run whose output was piped away exits clean, yet the failures it printed still count.
  const piped = [tool("p", "Bash", { command: "npx vitest run 2>&1 | tail -5" }, true, { output: " Test Files  1 failed (1)\n      Tests  11 failed | 2 passed (13)" })];
  expect(stepSentence(workObjects(piped, piped, false))).toEqual({ text: "Ran the tests", failed: "11\u00a0tests failed" });
  // A check run again counts its latest run, so one that failed twice counts once.
  const twice = [
    tool("a", "Bash", { command: "npx vitest run" }, true, { output: " Test Files  1 failed (1)\n      Tests  3 failed | 9 passed (12)", isError: true, status: "error" }),
    tool("b", "Bash", { command: "npx vitest run" }, true, { output: " Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)", isError: true, status: "error" }),
  ];
  expect(stepSentence(workObjects(twice, twice, false))?.failed).toBe("2\u00a0tests failed");
  expect(stepSentence(objects)?.text).toBe("Ran the tests, ran build.py, listed the parent folder");
  // While it runs, it is running; a description that leads with no verb it knows keeps its words.
  // A verb of two words it knows leads whole.
  const running = [
    tool("t", "Bash", { command: "pnpm vitest run", description: "Run the queue tests" }, false),
    tool("q", "Bash", { command: "pnpm build", description: "Queue build for later" }, true, { output: "ok" }),
    tool("k", "Bash", { command: "pnpm tsc --noEmit", description: "Type check the sync script" }, true, { output: "" }),
    tool("m", "Bash", { command: "mkdir -p out && ls steps", description: "Create the report folder and list existing steps" }, false),
    tool("n", "Bash", { command: "./build.sh --list", description: "Build the app, then list the output" }, true, { output: "" }),
    tool("o", "Bash", { command: "npx prettier --write src test", description: "Format the source and test files" }, true, { output: "" }),
    tool("p", "Bash", { command: "./sections.sh", description: "Write README and plan sections and scan for long dashes" }, true, { output: "" }),
  ];
  expect(actLines(workObjects(running, running, true)).map((line) => [lineWords(line).verb, lineWords(line).name])).toEqual([
    ["Running", "the queue tests"],
    ["Queue", "build for later"],
    ["Type checked", "the sync script"],
    // A verb joined on takes the same tense as the first.
    ["Creating", "the report folder and listing existing steps"],
    ["Built", "the app, then listed the output"],
    // A joined thing is not a verb.
    ["Formatted", "the source and test files"],
    // Known by the word that says where: "plan sections" names a thing, "scan for" a second thing done.
    ["Wrote", "README and plan sections and scanned for long dashes"],
  ]);
  const said = (description: string) => {
    const blocks = [tool("d", "Bash", { command: "./run.sh", description }, true, { output: "" })];
    const { verb, name } = lineWords(actLines(workObjects(blocks, blocks, false))[0]!);
    return `${verb} ${name}`;
  };
  // A verb joined straight onto the first is a verb, whatever follows it.
  expect(said("Rename and delete files")).toBe("Renamed and deleted files");
  // The word that closes a list of single words is one more of its things.
  expect(said("Run size, format, lint and typecheck on the panel branch")).toBe("Ran size, format, lint and typecheck on the panel branch");
});
