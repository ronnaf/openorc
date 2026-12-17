import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenOrcApi } from "../../../shared/types";
import { runInTerminal, runScriptInTerminal } from "../lib/terminal-requests";
import { useCodeFont } from "../lib/code-font";
import { TerminalPanel } from "./TerminalPanel";

const fontChange = vi.hoisted(() => ({ create: vi.fn(), fit: vi.fn() }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    constructor() {
      fontChange.create();
    }
    cols = 80;
    rows = 24;
    options = {};
    unicode = {};
    loadAddon() {}
    open() {}
    write() {}
    onData() {
      return { dispose() {} };
    }
    dispose() {}
    modes = { bracketedPasteMode: true };
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {
      fontChange.fit();
    }
  },
}));
vi.mock("./terminal-theme", () => ({ terminalTheme: () => ({}) }));

const PROMPT = "\x1b[?2004h";
const TAKEN = "\x1b[?2004l";
let output: (chunk: string) => void;
const terminal = {
  attach: vi.fn(),
  detach: vi.fn(),
  open: vi.fn(async (_input: unknown): Promise<Awaited<ReturnType<OpenOrcApi["terminal"]["open"]>>> => ({ backlog: "", running: true, exitCode: null })),
  write: vi.fn(),
  // Whether the shell holds its own terminal, as main answers it.
  type: vi.fn(async (_id: string, _keys: string) => true),
  shell: vi.fn(async () => "zsh"),
  resize: vi.fn(),
  kill: vi.fn(),
  onData: vi.fn((_id: string, listener: (chunk: string) => void) => {
    output = listener;
    return () => {};
  }),
  onExit: vi.fn(() => () => {}),
  onSettled: vi.fn(() => () => {}),
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  window.openorc = { terminal, platform: "darwin", windowsBuild: null } as unknown as OpenOrcApi;
});
afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty("--font-mono");
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function openShell(id: string): Promise<void> {
  render(<TerminalPanel id={id} cwd="/repo" />);
  await act(async () => {});
}

it("types a requested command into a new shell once its prompt is drawn, and only once", async () => {
  runInTerminal({ kind: "thread", id: "fresh" }, "claude auth login");
  await openShell("thread:fresh");
  await act(async () => output("Last login: Thu Oct 1\r\n"));
  expect(terminal.type).not.toHaveBeenCalled();
  await act(async () => output(`repo % ${PROMPT}`));
  expect(terminal.type).toHaveBeenCalledWith("thread:fresh", "claude auth login\r");
  await act(async () => output(`repo % ${PROMPT}`));
  expect(terminal.type).toHaveBeenCalledTimes(1);
});

it("types into a shell already waiting at its prompt as soon as the command is asked for", async () => {
  terminal.open.mockResolvedValueOnce({ backlog: `repo % ${PROMPT}`, running: true, exitCode: null });
  await openShell("thread:open");
  await act(async () => runInTerminal({ kind: "thread", id: "open" }, "claude auth login"));
  expect(terminal.type).toHaveBeenCalledWith("thread:open", "claude auth login\r");
});

it("types nothing asked while a command runs in the shell, at its next prompt either", async () => {
  await openShell("thread:busy");
  // The line was taken after the prompt was drawn: `cat`, say, has the keyboard.
  await act(async () => output(`repo % ${PROMPT}cat${TAKEN}\r\n`));
  await act(async () => runInTerminal({ kind: "thread", id: "busy" }, "claude auth login"));
  await act(async () => output(`repo % ${PROMPT}`));
  expect(terminal.type).not.toHaveBeenCalled();
  await act(async () => runInTerminal({ kind: "thread", id: "busy" }, "claude auth login"));
  expect(terminal.type).toHaveBeenCalledExactlyOnceWith("thread:busy", "claude auth login\r");
  // What was typed is running now, so a second request is not typed after it.
  await act(async () => runInTerminal({ kind: "thread", id: "busy" }, "claude auth status"));
  await act(async () => output(`repo % ${PROMPT}`));
  expect(terminal.type).toHaveBeenCalledTimes(1);
});

it("offers what is asked once while ssh shows the far shell's prompt, and types it at no later prompt of the panel shell's own", async () => {
  terminal.type.mockResolvedValueOnce(false);
  await openShell("thread:ssh");
  await act(async () => output(`far % ${PROMPT}`));
  await act(async () => runInTerminal({ kind: "thread", id: "ssh" }, "claude auth login"));
  expect(terminal.type).toHaveBeenCalledTimes(1);
  await act(async () => output(`repo % ${PROMPT}`));
  await act(async () => output(`repo % ${PROMPT}`));
  expect(terminal.type).toHaveBeenCalledTimes(1);
});

it("hands a script to a shell of its own language, as one paste of a here-document", async () => {
  const script = "# don't skip this\necho one\n# old; echo two\n";
  terminal.open.mockResolvedValueOnce({ backlog: `repo % ${PROMPT}`, running: true, exitCode: null, shell: "zsh" });
  await openShell("thread:zsh");
  await act(async () => runScriptInTerminal({ kind: "thread", id: "zsh" }, script, "bash"));
  expect(terminal.type).toHaveBeenLastCalledWith("thread:zsh", "\x1b[200~bash /dev/fd/3 3<<'OPENORC_RUN'\r# don't skip this\recho one\r# old; echo two\rOPENORC_RUN\x1b[201~\r");
});

it("waits for a shell that never marks its prompt to go quiet", async () => {
  vi.useFakeTimers();
  runInTerminal({ kind: "task", id: "plain" }, "claude auth login");
  await openShell("task:plain");
  await act(async () => output("$ "));
  expect(terminal.type).not.toHaveBeenCalled();
  await act(async () => {
    vi.advanceTimersByTime(800);
  });
  expect(terminal.type).toHaveBeenCalledWith("task:plain", "claude auth login\r");
});

it("says a shell running a command stayed in its folder, and restarts it in the panel's", async () => {
  terminal.open.mockResolvedValueOnce({ backlog: "ready on :3000\r\n", running: true, exitCode: null, stayedIn: "/repo" });
  render(<TerminalPanel id="thread:moved" cwd="/worktrees/openorc/chips" />);
  await act(async () => {});
  expect(screen.getByText(/A command was running, so this shell stayed in \/repo\./)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Restart it in …/openorc/chips" }));
  expect(terminal.kill).toHaveBeenCalledWith("thread:moved");
  await act(async () => {});
  expect(screen.queryByText(/stayed in/)).toBeNull();
  expect(terminal.open).toHaveBeenLastCalledWith({ id: "thread:moved", cwd: "/worktrees/openorc/chips", cols: 80, rows: 24 });
});

it("keeps the command for the next shell when this one has ended", async () => {
  terminal.open.mockResolvedValueOnce({ backlog: `repo % ${PROMPT}exit\r\n`, running: false, exitCode: 0 });
  runInTerminal({ kind: "thread", id: "ended" }, "claude auth login");
  await openShell("thread:ended");
  expect(terminal.type).not.toHaveBeenCalled();
});

it("refits a running terminal after changing fonts without reopening or ending its shell", async () => {
  await openShell("thread:font");
  const fits = fontChange.fit.mock.calls.length;
  document.documentElement.style.setProperty("--font-mono", '"Geist Mono Variable", monospace');
  await act(async () => {
    useCodeFont.getState().setFont("geist-mono");
  });
  expect(fontChange.create).toHaveBeenCalledOnce();
  expect(fontChange.fit.mock.calls.length).toBeGreaterThan(fits);
  expect(terminal.resize).toHaveBeenLastCalledWith("thread:font", 80, 24);
  expect(terminal.open).toHaveBeenCalledOnce();
  expect(terminal.detach).not.toHaveBeenCalled();
  expect(terminal.kill).not.toHaveBeenCalled();
});
