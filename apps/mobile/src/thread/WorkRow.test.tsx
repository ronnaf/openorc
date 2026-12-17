// @vitest-environment jsdom
import { workEntries } from "@openorc/client";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { keyboard, nativeProps } from "../test-fixtures/react-native";
import { createDisclosure, DisclosureContext } from "./disclosure";
import { emptyRowMemo, transcriptRows, type Row } from "./rows";
import { activity, finishedTurn, type Draft, type runStore } from "./test-fixtures/run-store";
import { WorkRow } from "./WorkRow";

const work = vi.hoisted(() => ({ store: null as ReturnType<typeof runStore> | null, pushed: [] as { href: unknown; keyboardUp: boolean }[] }));

vi.mock("expo-router", async () => {
  const { keyboard } = await import("../test-fixtures/react-native");
  return { router: { push: (href: unknown) => void work.pushed.push({ href, keyboardUp: keyboard.up }) } };
});
vi.mock("./Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("../client", async () => {
  const { runStore } = await import("./test-fixtures/run-store");
  work.store = runStore();
  const client = work.store.client;
  return { client };
});

afterEach(() => {
  cleanup();
  work.store!.client.runs.reset();
  work.pushed.length = 0;
});

type WorkRowProps = Extract<Row, { kind: "work" }>;
const memo = emptyRowMemo();
/** The newest turn's work row, as the list has it after `drafts`. */
function workRow(...drafts: Draft[]): WorkRowProps {
  const run = work.store!.frame(...drafts);
  return transcriptRows(run.blocks, activity(run), "r", memo).findLast((row): row is WorkRowProps => row.kind === "work")!;
}

it("streams a live step's words as they arrive, while the list holds its row", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t2" },
    { type: "message.completed", messageId: "ask-2", role: "user", text: "Build it" },
    { type: "thinking.delta", messageId: "why", text: "**Building the package**\n\nRunning" },
  );
  render(<WorkRow row={row} />);
  expect(screen.getByText("Running")).toBeTruthy();

  let next: WorkRowProps | undefined;
  act(() => void (next = workRow({ type: "thinking.delta", messageId: "why", text: " the build first." })));
  expect(next).toBe(row);
  expect(screen.getByText("Running the build first.")).toBeTruthy();
});

it("leaves a finished step alone while the live one changes", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t2" },
    { type: "message.completed", messageId: "ask-2", role: "user", text: "Check the store" },
    { type: "thinking.delta", messageId: "read", text: "**Reading the store**\n\nLooking at it." },
    { type: "tool.started", toolCallId: "cat", name: "commandExecution", input: { command: "cat store.ts" }, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "cat", name: "commandExecution", output: "ok", isError: false },
    { type: "thinking.delta", messageId: "list", text: "**Checking the list**\n\nIt" },
  );
  const [finished] = workEntries(row.work).flatMap((entry) => (entry.kind === "phase" ? [entry.phase.id] : []));
  // A step reads whether the reader opened it each time it draws.
  const disclosure = createDisclosure();
  const read = vi.spyOn(disclosure, "get");
  const view = render(
    <DisclosureContext.Provider value={disclosure}>
      <WorkRow row={row} />
    </DisclosureContext.Provider>,
  );
  expect(read).toHaveBeenCalledWith(`phase:${finished}`);

  read.mockClear();
  const next = workRow({ type: "thinking.delta", messageId: "list", text: " keeps rows.\n\n**Reading the rows**\n\nThey" });
  expect(next).not.toBe(row);
  view.rerender(
    <DisclosureContext.Provider value={disclosure}>
      <WorkRow row={next} />
    </DisclosureContext.Provider>,
  );
  expect(read).toHaveBeenCalled();
  expect(read).not.toHaveBeenCalledWith(`phase:${finished}`);
});

it("stays open when the turn ends once the reader has pressed inside the live work, and folds otherwise", () => {
  workRow(...finishedTurn);
  const live = workRow(
    { type: "turn.started", turnId: "t3" },
    { type: "message.completed", messageId: "ask-3", role: "user", text: "Run the tests" },
    { type: "thinking.delta", messageId: "plan", text: "**Running the tests**\n\nFirst the unit tests." },
    { type: "tool.started", toolCallId: "test", name: "commandExecution", input: { command: "pnpm test" }, parentToolCallId: null },
  );
  const disclosure = createDisclosure();
  const view = render(
    <DisclosureContext.Provider value={disclosure}>
      <WorkRow row={live} />
    </DisclosureContext.Provider>,
  );
  // The line says what the command is doing, in plain words.
  const chip = () => screen.queryByRole("button", { name: "Running the tests" });
  act(() => chip()!.click());
  const done = workRow(
    { type: "tool.completed", toolCallId: "test", name: "commandExecution", output: "ok", isError: false },
    { type: "message.completed", messageId: "reply-3", role: "assistant", text: "Green." },
    { type: "turn.completed", turnId: "t3", status: "success", durationMs: 2_000 },
  );
  view.rerender(
    <DisclosureContext.Provider value={disclosure}>
      <WorkRow row={done} />
    </DisclosureContext.Provider>,
  );
  const work = () => screen.getByRole("button", { name: /Tests passed/ }).getAttribute("aria-expanded");
  expect(work()).toBe("true");

  view.rerender(
    <DisclosureContext.Provider value={createDisclosure()}>
      <WorkRow row={done} />
    </DisclosureContext.Provider>,
  );
  expect(work()).toBe("false");
  expect(chip()).toBeNull();
});

it("puts the keyboard away before a call's sheet opens, as it would cover the sheet's lower part", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t4" },
    { type: "message.completed", messageId: "ask-4", role: "user", text: "Lint it" },
    { type: "thinking.delta", messageId: "lint", text: "**Linting**\n\nRunning the linter." },
    { type: "tool.started", toolCallId: "lint", name: "commandExecution", input: { command: "pnpm lint" }, parentToolCallId: null },
  );
  render(<WorkRow row={row} />);
  keyboard.up = true;
  act(() => screen.getByRole("button", { name: "Running lint" }).click());
  // The sheet is told the calls behind the line.
  expect(work.pushed).toEqual([{ href: { pathname: "/tool", params: { runId: "r", id: "lint", calls: "lint" } }, keyboardUp: false }]);
});

it("gives the work's receipt a 44 pt row of its own, the space around its line inside it, reaching into no other row", () => {
  const row = workRow(...finishedTurn);
  const view = render(<WorkRow row={row} />);
  const classes = () => String(nativeProps.get(screen.getByRole("button", { name: /step/ }))!.className).split(" ");
  expect(classes()).toEqual(expect.arrayContaining(["min-h-touch", "py-3.5"]));
  expect(classes().filter((name) => /^-m[tby]?-/.test(name))).toEqual([]);
  // What shows under the receipt keeps the space to the next row, which the list leaves to the work, inside the fold.
  act(() => screen.getByRole("button", { name: /step/ }).click());
  const below = view.container.firstElementChild!.lastElementChild!.firstElementChild!;
  expect(String(nativeProps.get(below)!.className).split(" ")).toContain("pb-3.5");
});

it("counts the agents its child cards show once, as the desktop's receipt does, and not as steps", () => {
  const row = workRow(
    { type: "turn.started", turnId: "delegating" },
    { type: "tool.started", toolCallId: "read", name: "read_file", input: { path: "source.ts" }, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "read", name: "read_file", output: "source", isError: false },
    { type: "thinking.delta", messageId: "graph-thinking", text: "**Tracing the callers**\n\nReading the graph." },
    { type: "tool.started", toolCallId: "graph", name: "mcp__codegraph__explore", input: {}, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "graph", name: "mcp__codegraph__explore", output: "callers", isError: false },
    { type: "subagent.started", subagentId: "a", threadId: "a", title: "A" },
    { type: "subagent.started", subagentId: "b", threadId: "b", title: "B" },
    { type: "turn.completed", turnId: "delegating", status: "success", durationMs: 2000 },
  );
  render(<WorkRow row={row} />);
  expect(screen.getByText("2 agents")).toBeTruthy();
  expect(screen.queryByText("4 steps")).toBeNull();
});

it("shows a turn's only step while it runs under no empty summary line, as a cloud start's first step", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t3" },
    { type: "message.completed", messageId: "ask-3", role: "user", text: "Pin notes" },
    { type: "activity.updated", activityId: "start:ask-3:machine", label: "Starting the machine", status: "running" },
  );
  render(<WorkRow row={row} />);
  expect(screen.getByText("Starting the machine")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Work" })).toBeNull();
});

it("folds a finished step's lines into one sentence of what they did, which opens them", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t5" },
    { type: "message.completed", messageId: "ask-5", role: "user", text: "Check the scripts" },
    { type: "thinking.delta", messageId: "check", text: "**Checking the scripts**\n\nRunning both." },
    { type: "tool.started", toolCallId: "a", name: "commandExecution", input: { command: "node a.mjs" }, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "a", name: "commandExecution", output: "ok", isError: false },
    { type: "tool.started", toolCallId: "b", name: "commandExecution", input: { command: "node b.mjs" }, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "b", name: "commandExecution", output: "boom", isError: true },
    { type: "message.completed", messageId: "reply-5", role: "assistant", text: "One failed." },
    { type: "turn.completed", turnId: "t5", status: "success", durationMs: 2_000 },
  );
  render(<WorkRow row={row} />);
  act(() => screen.getByRole("button", { name: /step/ }).click());
  // The step says what it came to, its failure apart; its lines wait behind it.
  const sentence = screen.getByRole("button", { name: "Ran 2\u00a0commands, 1\u00a0failed" });
  expect(sentence.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: /b\.mjs/ })).toBeNull();
  act(() => sentence.click());
  expect(screen.getByRole("button", { name: /b\.mjs/ })).toBeTruthy();
});

it("says a step the turn's end stopped was stopped, and never that its work was done", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t6" },
    { type: "message.completed", messageId: "ask-6", role: "user", text: "Build it" },
    { type: "thinking.delta", messageId: "build", text: "**Building**\n\nReading first." },
    { type: "tool.started", toolCallId: "src", name: "read_file", input: { path: "source.ts" }, parentToolCallId: null },
    { type: "tool.completed", toolCallId: "src", name: "read_file", output: "source", isError: false },
    { type: "tool.started", toolCallId: "build", name: "commandExecution", input: { command: "node build.mjs" }, parentToolCallId: null },
    { type: "turn.completed", turnId: "t6", status: "cancelled", durationMs: 2_000 },
  );
  render(<WorkRow row={row} />);
  act(() => screen.getByRole("button", { name: /step/ }).click());
  const sentence = screen.getByRole("button", { name: "Read source.ts, 1\u00a0stopped" });
  act(() => sentence.click());
  expect(screen.getByRole("button", { name: /build\.mjs/ }).textContent).toContain("Stopped");
});

it("rolls a running step's finished lines into a sentence, and keeps a line still running in view", () => {
  workRow(...finishedTurn);
  const run = (id: string, done: boolean): Draft[] => [
    { type: "tool.started", toolCallId: id, name: "commandExecution", input: { command: `node ${id}.mjs` }, parentToolCallId: null },
    ...(done ? [{ type: "tool.completed", toolCallId: id, name: "commandExecution", output: "ok", isError: false } as Draft] : []),
  ];
  const row = workRow(
    { type: "turn.started", turnId: "t7" },
    { type: "message.completed", messageId: "ask-7", role: "user", text: "Run them" },
    { type: "thinking.delta", messageId: "run", text: "**Running the scripts**\n\nAll of them." },
    ...run("a", true),
    ...run("b", false),
    ...run("c", true),
    ...run("d", false),
    ...run("e", false),
    ...run("f", false),
  );
  render(<WorkRow row={row} />);
  // Only what is over is said to have run; the command still going stays a line of its own.
  expect(screen.getByRole("button", { name: "Ran 2\u00a0commands" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: /a\.mjs/ })).toBeNull();
  expect(screen.getByRole("button", { name: /b\.mjs/ })).toBeTruthy();
});

it("says where each step of a plan stands to a screen reader", () => {
  workRow(...finishedTurn);
  const row = workRow(
    { type: "turn.started", turnId: "t8" },
    { type: "message.completed", messageId: "ask-8", role: "user", text: "Plan it" },
    {
      type: "tool.started",
      toolCallId: "todo",
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Read the code", status: "completed" },
          { content: "Start the build", status: "in_progress" },
          { content: "Run the tests", status: "pending" },
        ],
      },
      parentToolCallId: null,
    },
  );
  render(<WorkRow row={row} />);
  expect(["Done: Read the code", "In progress: Start the build", "Not started: Run the tests"].map((label) => screen.queryByLabelText(label) !== null)).toEqual([true, true, true]);
});
