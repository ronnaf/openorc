import type { Block } from "@openorc/client";
import type { RewindPreview, ThreadSummary } from "@openorc/protocol";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateTags, queryClient } from "../lib/client";
import { useConversationDraft } from "../lib/conversation-draft";
import { conversationDraftKey, readDraft, writeDraft } from "../lib/drafts";
import { core } from "../lib/rpc";
import type { ComposerHandle } from "./Composer";
import { REWIND_CONFIRM, RewindDialog, RewindProvider, useRewindMarkers } from "./Rewind";
import { localReviewThread } from "./test-fixtures/hosted-review";
import { TipLayer } from "./TipLayer";
import { UserMessage } from "./UserMessage";

const preview: RewindPreview = {
  message: { text: "Second", attachments: [] },
  files: [{ path: "src/notes.ts", added: 3, removed: 1 }],
  outside: [],
  outsideStays: [],
  filesBlocked: null,
  commands: [{ id: "dev", description: "npm run dev" }],
};
/** What the dialog says a rewind that puts the folder's files back can't take back. */
const FOLDER_WARNING =
  "These files go back to how they were before this message. Your current versions are saved in Checkpoints. Changes Claude's commands made outside this folder aren't undone. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.";
const claude = { ...localReviewThread, agent: "claude", activity: "idle", liveRunId: null } as ThreadSummary;
const running = { ...claude, activity: "running", liveRunId: "own-run" } as ThreadSummary;
let calls: { method: string; params: unknown }[];
let compacted: string[];
let rewindReply: () => Promise<unknown>;
let switchReply: () => Promise<unknown>;

beforeEach(() => {
  calls = [];
  compacted = ["m1"];
  switchReply = async () => null;
  rewindReply = async () => ({ draft: { text: "Second\n\nQueued", attachments: ["/tmp/a.png"] } });
  vi.spyOn(core, "call").mockImplementation((async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "runs.listForThread")
      return [
        { id: "parent-run", threadId: "parent", agent: "claude" },
        { id: "own-run", threadId: claude.id, agent: "claude" },
        { id: "guest-run", threadId: claude.id, agent: "claude", orclingId: "mango" },
      ];
    if (method === "threads.rewindPreview") return preview;
    if (method === "threads.rewind") return rewindReply();
    if (method === "threads.rewindSwitch") return switchReply();
    if (method === "threads.rewindBlocked") return { messageIds: compacted };
    return null;
  }) as never);
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

const asked = (method: string) => calls.filter((call) => call.method === method).map((call) => call.params);
/** The words the window's tip shows once the pointer rests on `element`. */
const tipOn = (element: Element, words: string) => {
  fireEvent.mouseOver(element);
  return screen.findByText(words, { selector: ".tooltip-popup-tip" }, { timeout: 2_000 });
};
const follows = (earlier: Node, later: Node) => Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

function Markers({ turns }: { turns: { blocks: Block[] }[] }) {
  const markers = useRewindMarkers(turns);
  return (
    <>
      {markers.top}
      {turns.map((turn, index) => (
        <div key={index}>
          <p>{turn.blocks.map((block) => ("text" in block ? block.text : "")).join(" ")}</p>
          {markers.after(turn.blocks)}
        </div>
      ))}
    </>
  );
}

const tree = (thread: ThreadSummary, children: React.ReactNode, composer = createRef<ComposerHandle>()) => (
  <QueryClientProvider client={queryClient}>
    <RewindProvider thread={thread} composer={composer}>
      {children}
    </RewindProvider>
    <TipLayer />
  </QueryClientProvider>
);
const show = (...args: Parameters<typeof tree>) => render(tree(...args));

it("offers rewind on the conversation's own messages in a Claude thread, and puts the message and the queue into the composer", async () => {
  const append = vi.fn();
  const composer = { current: { append, tag: vi.fn(), note: vi.fn(), quote: vi.fn() } };
  show(
    claude,
    <>
      <UserMessage id="m2" runId="own-run" text="Second" />
      <UserMessage id="m0" runId="parent-run" text="From the parent" />
      <UserMessage id="m1" runId="guest-run" text="Asked of an @-mentioned Orcling" />
    </>,
    composer,
  );

  await waitFor(() => expect(screen.getAllByRole("button", { name: "Rewind" })).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));

  await waitFor(() => expect(append).toHaveBeenCalledWith("Second\n\nQueued", ["/tmp/a.png"]));
  expect(asked("threads.rewind")).toEqual([{ id: claude.id, messageId: "m2", restore: "all" }]);
});

it("turns Rewind off while Claude works, and for a message Claude compacted past, saying why, read again when a turn ends", async () => {
  const view = show(running, <UserMessage id="m2" runId="own-run" text="Second" />);
  const busy = await screen.findByRole<HTMLButtonElement>("button", { name: "Rewind" });
  expect(busy.disabled).toBe(true);
  expect(await tipOn(busy, "Rewind is unavailable while Claude is working.")).toBeTruthy();

  view.rerender(
    tree(
      claude,
      <>
        <UserMessage id="m1" runId="own-run" text="First" />
        <UserMessage id="m2" runId="own-run" text="Second" />
      </>,
    ),
  );
  await waitFor(() => expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Rewind" }).map((button) => button.disabled)).toEqual([true, false]));
  expect(await tipOn(screen.getAllByRole("button", { name: "Rewind" })[0]!, "Claude compacted the conversation after this message, so it can't go back to it.")).toBeTruthy();

  // The core names the thread's runs when a turn ends, and a turn can compact the conversation.
  compacted = ["m1", "m2"];
  invalidateTags([`runs:thread:${claude.id}`], { immediate: true });
  await waitFor(() => expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Rewind" }).map((button) => button.disabled)).toEqual([true, true]));
});

it("shows no rewind in threads on other agents or in cloud threads", async () => {
  show({ ...claude, agent: "codex" } as ThreadSummary, <UserMessage id="m2" runId="own-run" text="On Codex" />);
  show({ ...claude, owner: { brain: "hosted" } } as ThreadSummary, <UserMessage id="m3" runId="own-run" text="In the cloud" />);
  show(claude, <UserMessage id="m4" runId="own-run" text="Here on Claude" />);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Rewind" })).toHaveLength(1));
  expect(screen.getByRole("button", { name: "Rewind" }).closest(".journal-message")?.textContent).toContain("Here on Claude");
});

it("quotes the message, lists the files with their counts and the commands it stops, and warns what stays", () => {
  const onRewind = vi.fn();
  render(<RewindDialog preview={preview} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={onRewind} />);
  const dialog = screen.getByRole("dialog", { name: "Rewind to this message?" });
  expect(within(dialog).getByText("Second")).toBeTruthy();
  expect(within(dialog).getByRole("list", { name: "Files" }).textContent).toBe("+3−1src/notes.ts");
  expect(dialog.textContent).toContain("This stops npm run dev, which Claude started.");
  expect(within(dialog).getByText(FOLDER_WARNING)).toBeTruthy();
  fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "conversation" } });
  expect(within(dialog).queryByRole("list", { name: "Files" })).toBeNull();
  expect(within(dialog).queryByText(FOLDER_WARNING)).toBeNull();
  expect(within(dialog).getByText(REWIND_CONFIRM)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));
  expect(onRewind).toHaveBeenCalledWith("conversation");
});

it("lists files Claude changed outside the folder after the folder's own, and warns they go back whole and commands' changes there stay", () => {
  const outside = [{ path: "/Users/me/notes/todo.txt", added: 0, removed: 1 }];
  render(<RewindDialog preview={{ ...preview, outside }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("list", { name: "Files" }).textContent).toBe("+3−1src/notes.ts−1~/notes/todo.txt");
  expect(
    within(dialog).getByText(
      "These files go back to how they were before this message. Your current versions of files in this folder are saved in Checkpoints. Files outside this folder go back whole, losing later changes by anyone, and changes Claude's commands made there aren't undone. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.",
    ),
  ).toBeTruthy();
  cleanup();

  const onRewind = vi.fn();
  render(<RewindDialog preview={{ ...preview, files: [], outside }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={onRewind} />);
  expect(screen.getByRole("combobox")).toBeTruthy();
  expect(
    screen.getByText(
      "These files go back to how they were before this message. Files outside this folder go back whole, losing later changes by anyone, and changes Claude's commands made there aren't undone. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.",
    ),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Rewind" }));
  expect(onRewind).toHaveBeenCalledWith("all");
});

it("lists a file outside the folder Claude kept no copy of as one that stays as it is, and says why", () => {
  const outside = [{ path: "/Users/me/notes/todo.txt", added: 0, removed: 1 }];
  render(<RewindDialog preview={{ ...preview, outside, outsideStays: ["/Users/me/notes/sub.txt"] }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("list", { name: "Files" }).textContent).toBe("+3−1src/notes.ts−1~/notes/todo.txt~/notes/sub.txtStays as it is");
  expect(
    within(dialog).getByText(
      "These files go back to how they were before this message. Your current versions of files in this folder are saved in Checkpoints. Files outside this folder go back whole, losing later changes by anyone, and changes Claude's commands made there aren't undone. Claude kept no copy of the files that stay as they are, so they can't go back. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.",
    ),
  ).toBeTruthy();
});

it("sets a file's name apart from its folders, which give way first when the path is long, on a Mac and on Windows", () => {
  const outside = [
    { path: "/Users/me/Library/Application Support/Code/User/settings.json", added: 1, removed: 1 },
    { path: "C:\\Users\\me\\AppData\\Roaming\\Code\\keybindings.json", added: 2, removed: 0 },
  ];
  render(<RewindDialog preview={{ ...preview, files: [], outside }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  const list = screen.getByRole("list", { name: "Files" });
  expect(within(list).getByText("~/Library/Application Support/Code/User/")).toBeTruthy();
  expect(within(list).getByText("settings.json")).toBeTruthy();
  expect(within(list).getByText("~\\AppData\\Roaming\\Code\\")).toBeTruthy();
  expect(within(list).getByText("keybindings.json")).toBeTruthy();
});

it("quotes a message's attachments by name, so one with only attachments is not an empty box", () => {
  const attachments = ["/tmp/attachments/0f8fad5b-d9cb-469f-a165-70867728950e-shot.png", "/tmp/notes.pdf"];
  render(<RewindDialog preview={{ ...preview, message: { text: "", attachments } }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  expect(screen.getByRole("dialog").querySelector("blockquote")?.textContent).toBe("Attached: shot.png, notes.pdf");
});

it("only confirms when there are no files to put back, and rewinds the conversation", () => {
  for (const nothing of [{ files: [] }, { files: [], filesBlocked: "There's no checkpoint from just before this message." }]) {
    const onRewind = vi.fn();
    render(<RewindDialog preview={{ ...preview, ...nothing }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={onRewind} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(FOLDER_WARNING)).toBeNull();
    expect(screen.getByText(REWIND_CONFIRM)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Rewind" }));
    expect(onRewind).toHaveBeenCalledWith("conversation");
    cleanup();
  }
});

it("says why the files stay as they are when they can't go back", () => {
  const reason = "There's no checkpoint from just before this message.";
  render(<RewindDialog preview={{ ...preview, files: [], filesBlocked: reason }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  expect(screen.getByText(REWIND_CONFIRM)).toBeTruthy();
  expect(screen.getByText(`Your files stay as they are. ${reason}`)).toBeTruthy();
  cleanup();

  render(<RewindDialog preview={{ ...preview, files: [] }} loadError={null} pending={false} error={null} onCancel={vi.fn()} onRewind={vi.fn()} />);
  expect(screen.queryByText(/Your files stay as they are/)).toBeNull();
});

it("marks where the conversation was rewound, offers Undo or Redo on the latest only, and greys it out while Claude works", async () => {
  const turns = [{ blocks: [{ id: "first", kind: "message", role: "user", text: "First", streaming: false, runId: "own-run" } as Block] }];
  const rewinds = [
    { id: "older", afterRunId: null, branch: "rewound" as const, undoable: false },
    { id: "latest", afterRunId: "own-run", branch: "rewound" as const, undoable: true },
  ];
  const view = show({ ...claude, rewinds }, <Markers turns={turns} />);
  const notes = screen.getAllByRole("note");
  expect(notes.map((note) => note.textContent)).toEqual(["Rewound here", "Rewound here · Undo rewind"]);
  fireEvent.click(screen.getByRole("button", { name: "Undo rewind" }));
  await waitFor(() => expect(asked("threads.rewindSwitch")).toEqual([{ id: claude.id, rewindId: "latest", to: "original" }]));

  view.rerender(tree({ ...claude, activity: "running", rewinds: [{ ...rewinds[1]!, branch: "original" }] }, <Markers turns={turns} />));
  const redo = screen.getByRole<HTMLButtonElement>("button", { name: "Redo rewind" });
  expect(redo.disabled).toBe(true);
  expect(await tipOn(redo, "Wait for Claude to finish before switching back.")).toBeTruthy();
});

it("turns Undo off while it is on its way, and says beside the marker why it failed", async () => {
  let fail!: (error: Error) => void;
  switchReply = () => new Promise((_, reject) => (fail = reject));
  const turns = [{ blocks: [{ id: "first", kind: "message", role: "user", text: "First", streaming: false, runId: "own-run" } as Block] }];
  show({ ...claude, rewinds: [{ id: "latest", afterRunId: "own-run", branch: "rewound", undoable: true }] }, <Markers turns={turns} />);
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo rewind" });
  fireEvent.click(undo);
  await waitFor(() => expect(undo.disabled).toBe(true));

  await act(async () => fail(new Error("Only the latest rewind can be undone or redone.")));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("Only the latest rewind can be undone or redone.");
  expect(screen.getByRole("note").contains(alert)).toBe(true);
  expect(undo.disabled).toBe(false);
});

it("says in Undo's tip which commands Claude left running it stops", async () => {
  const turns = [{ blocks: [{ id: "first", kind: "message", role: "user", text: "First", streaming: false, runId: "own-run" } as Block] }];
  const backgroundCommands = [
    { id: "dev", description: "npm run dev" },
    { id: "watch", description: "npm run watch" },
  ];
  show({ ...claude, backgroundCommands, rewinds: [{ id: "latest", afterRunId: "own-run", branch: "rewound", undoable: true }] }, <Markers turns={turns} />);
  const tip =
    "Brings back the messages this rewind took out. Your files stay as they are. To get them back, restore them from Checkpoints. This stops npm run dev and npm run watch, which Claude started.";
  expect(await tipOn(screen.getByRole("button", { name: "Undo rewind" }), tip)).toBeTruthy();
});

it("shows a marker once, after its own run, though every finished run ends in a block of the same id", () => {
  const end = (runId: string): Block => ({ id: "status-end", kind: "status", tone: "muted", text: `${runId} ended`, runId });
  const turns = [{ blocks: [end("first-run")] }, { blocks: [end("own-run")] }, { blocks: [end("later-run")] }];
  show({ ...claude, rewinds: [{ id: "latest", afterRunId: "own-run", branch: "rewound", undoable: true }] }, <Markers turns={turns} />);
  const [note, ...others] = screen.getAllByRole("note");
  expect(others).toHaveLength(0);
  expect(follows(screen.getByText("own-run ended"), note!)).toBe(true);
  expect(follows(note!, screen.getByText("later-run ended"))).toBe(true);
});

it("shows one line, the newest, where several rewinds landed in the same place", () => {
  const turns = [{ blocks: [{ id: "reply", kind: "message", role: "assistant", text: "OK", streaming: false, runId: "own-run" } as Block] }];
  const rewinds = [
    { id: "first", afterRunId: "own-run", branch: "rewound" as const, undoable: false },
    { id: "second", afterRunId: "own-run", branch: "rewound" as const, undoable: false },
    { id: "latest", afterRunId: "own-run", branch: "rewound" as const, undoable: true },
  ];
  show({ ...claude, rewinds }, <Markers turns={turns} />);
  expect(screen.getAllByRole("note").map((note) => note.textContent)).toEqual(["Rewound here · Undo rewind"]);
});

it("sends one rewind for a double click, and still puts the message back in the composer", async () => {
  const append = vi.fn();
  const composer = { current: { append, tag: vi.fn(), note: vi.fn(), quote: vi.fn() } };
  show(claude, <UserMessage id="m2" runId="own-run" text="Second" />, composer);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  const rewind = within(dialog).getByRole("button", { name: "Rewind" });
  fireEvent.click(rewind);
  fireEvent.click(rewind);

  await waitFor(() => expect(append).toHaveBeenCalledWith("Second\n\nQueued", ["/tmp/a.png"]));
  expect(asked("threads.rewind")).toHaveLength(1);
});

it("closes the dialog for good when Claude starts a turn while it is open", async () => {
  const message = <UserMessage id="m2" runId="own-run" text="Second" />;
  const view = show(claude, message);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  await screen.findByRole("dialog", { name: "Rewind to this message?" });

  view.rerender(tree(running, message));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  view.rerender(tree(claude, message));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("puts the message back in the composer when the rewind answers after its dialog has gone", async () => {
  let answer!: (value: unknown) => void;
  rewindReply = () => new Promise((resolve) => (answer = resolve));
  const append = vi.fn();
  const composer = { current: { append, tag: vi.fn(), note: vi.fn(), quote: vi.fn() } };
  const message = <UserMessage id="m2" runId="own-run" text="Second" />;
  const view = show(claude, message, composer);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));
  await waitFor(() => expect(asked("threads.rewind")).toHaveLength(1));

  view.rerender(tree(running, message, composer));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(async () => answer({ draft: { text: "Second\n\nQueued", attachments: [] } }));
  view.rerender(tree(claude, message, composer));

  await waitFor(() => expect(append).toHaveBeenCalledWith("Second\n\nQueued", []));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("says in the dialog why a rewind failed while the dialog is open, and Cancel closes it for good", async () => {
  const reason = "Another conversation is working in this folder. Rewind once it finishes, or rewind the conversation only.";
  rewindReply = async () => {
    throw new Error(reason);
  };
  show(claude, <UserMessage id="m2" runId="own-run" text="Second" />);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));

  expect((await within(dialog).findByRole("alert")).textContent).toBe(reason);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("says why a rewind failed after a turn closed its dialog, until it is dismissed", async () => {
  let fail!: (error: Error) => void;
  rewindReply = () => new Promise((_, reject) => (fail = reject));
  const message = <UserMessage id="m2" runId="own-run" text="Second" />;
  const view = show(claude, message);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));
  await waitFor(() => expect(asked("threads.rewind")).toHaveLength(1));

  view.rerender(tree(running, message));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(async () => fail(new Error("Wait for Claude to finish before rewinding.")));

  const failed = await screen.findByRole("dialog", { name: "Couldn't rewind" });
  expect(within(failed).getByRole("alert").textContent).toBe("Wait for Claude to finish before rewinding.");
  fireEvent.click(within(failed).getByRole("button", { name: "OK" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("puts the message into the thread's saved draft when its conversation has gone by the time the rewind answers", async () => {
  let answer!: (value: unknown) => void;
  rewindReply = () => new Promise((resolve) => (answer = resolve));
  const append = vi.fn();
  const composer: { current: ComposerHandle | null } = { current: { append, tag: vi.fn(), note: vi.fn(), quote: vi.fn() } };
  const view = show({ ...claude, draft: "Half typed" }, <UserMessage id="m2" runId="own-run" text="Second" />, composer);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));
  await waitFor(() => expect(asked("threads.rewind")).toHaveLength(1));

  // Another thread opens: the conversation, its composer and the rewind's dialog all go.
  composer.current = null;
  view.unmount();
  const shot = "C:\\Users\\me\\AppData\\Roaming\\OpenOrc\\attachments\\0f8fad5b-d9cb-469f-a165-70867728950e.png";
  await act(async () => answer({ draft: { text: "Second\n\nQueued", attachments: [shot] } }));

  const key = conversationDraftKey(claude.id);
  expect(readDraft(key, { text: "" }).text).toBe("Half typed\nSecond\n\nQueued");
  expect(readDraft(`${key}.attachments`, { attachments: [] as unknown[] }).attachments).toEqual([
    { path: shot, url: "openorc-asset://attachments/0f8fad5b-d9cb-469f-a165-70867728950e.png", name: "0f8fad5b-d9cb-469f-a165-70867728950e.png" },
  ]);
  expect(append).not.toHaveBeenCalled();
});

it("puts the message after what was typed here, in the message box of the thread opened again before the rewind answered", async () => {
  let answer!: (value: unknown) => void;
  rewindReply = () => new Promise((resolve) => (answer = resolve));
  const key = conversationDraftKey(claude.id);
  writeDraft(key, { text: "Typed here" });
  const composer: { current: ComposerHandle | null } = { current: { append: vi.fn(), tag: vi.fn(), note: vi.fn(), quote: vi.fn() } };
  const view = show({ ...claude, draft: "Server copy" }, <UserMessage id="m2" runId="own-run" text="Second" />, composer);
  fireEvent.click(await screen.findByRole("button", { name: "Rewind" }));
  const dialog = await screen.findByRole("dialog", { name: "Rewind to this message?" });
  await within(dialog).findByText("notes.ts");
  fireEvent.click(within(dialog).getByRole("button", { name: "Rewind" }));
  await waitFor(() => expect(asked("threads.rewind")).toHaveLength(1));

  // Another thread opens, then this one again, whose message box opens on what was typed here.
  composer.current = null;
  view.unmount();
  const box = renderHook(() => useConversationDraft({ draftKey: key, threadId: claude.id, initialText: "Server copy" }), {
    wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });
  expect(box.result.current.prompt).toBe("Typed here");
  await act(async () => answer({ draft: { text: "Second\n\nQueued", attachments: [] } }));

  expect(box.result.current.prompt).toBe("Typed here\nSecond\n\nQueued");
  expect(readDraft(key, { text: "" }).text).toBe("Typed here\nSecond\n\nQueued");
});
