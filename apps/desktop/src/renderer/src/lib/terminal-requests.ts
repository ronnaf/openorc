import { useEffect } from "react";
import { create } from "zustand";
import { COMMAND_SETTLE_MS, LINE_TAKEN, PROMPT_READY } from "../../../shared/command-settle";
import { useLayout } from "./layout";

/** What is asked of a panel shell: one command as it is typed, or a script in a shell language, of several lines that may hold comments. */
export type TerminalRequest = { kind: "command"; text: string } | { kind: "script"; text: string; language: string };

/** Why a shell did not take what was asked of it, in the person's words. */
const REFUSALS = {
  program: "Not run. A program is using this terminal.",
  running: "Not run. A command is still running in this terminal.",
  unready: "Not run. This terminal has no prompt to type at.",
};

/** How long a request waits for its shell's prompt, as a shell just opened takes to draw one. Past it, nothing is typed. */
export const REQUEST_WAIT_MS = 10_000;

/**
 * Requests waiting to be typed into a panel shell, by that shell's id, and the last one each shell refused, with why.
 * A request is typed once or refused, never kept: one that ran long after it was asked for would run unwatched.
 */
const useRequests = create<{ requests: Record<string, TerminalRequest>; refused: Record<string, { request: TerminalRequest; why: string }> }>(() => ({ requests: {}, refused: {} }));

const without = <T>(entries: Record<string, T>, id: string): Record<string, T> => Object.fromEntries(Object.entries(entries).filter(([key]) => key !== id));

/** Takes the request waiting for shell `id` out, to be typed now. */
function take(id: string): TerminalRequest | undefined {
  const request = useRequests.getState().requests[id];
  if (request) useRequests.setState((s) => ({ requests: without(s.requests, id) }));
  return request;
}

/** Forgets `request` and keeps why it was refused, unless a newer one is asked of the shell. */
function refuse(id: string, request: TerminalRequest, why: string): void {
  useRequests.setState((s) => {
    const waiting = s.requests[id];
    if (waiting && waiting !== request) return s;
    return { requests: without(s.requests, id), refused: { ...s.refused, [id]: { request, why } } };
  });
}

type TerminalScope = { kind: "thread" | "task"; id: string };

const shellId = (scope: TerminalScope): string => `${scope.kind}:${scope.id}`;

/**
 * Opens the Terminal tab of a thread or task with `request` waiting for the shell it shows there, which the panel keys
 * by the same scope. One still waiting after `REQUEST_WAIT_MS` is refused.
 */
function ask(scope: TerminalScope, request: TerminalRequest): void {
  const id = shellId(scope);
  useRequests.setState((s) => ({ requests: { ...s.requests, [id]: request }, refused: without(s.refused, id) }));
  setTimeout(() => {
    if (useRequests.getState().requests[id] === request) refuse(id, request, REFUSALS.unready);
  }, REQUEST_WAIT_MS);
  const layout = useLayout.getState();
  if (scope.kind === "thread") layout.openThreadPanel(scope.id, "terminal");
  else layout.setPanel(true, "terminal");
}

/** Why the terminal of a thread or task did not run `text`, the last thing asked of it; null once it is asked again. */
export function useTerminalRefusal(scope: TerminalScope | null, text: string): string | null {
  return useRequests((s) => {
    const refused = scope ? s.refused[shellId(scope)] : undefined;
    return refused?.request.text === text ? refused.why : null;
  });
}

/** Types the command `text` into the terminal of a thread or task. */
export function runInTerminal(scope: TerminalScope, text: string): void {
  ask(scope, { kind: "command", text });
}

/** Runs a reply's shell block, written in `language`, in the terminal of a thread or task. */
export function runScriptInTerminal(scope: TerminalScope, text: string, language: string): void {
  ask(scope, { kind: "script", text, language });
}

/** The shells that read a here-document. One inside a WSL distribution has no name here, and is taken for one of these. */
const POSIX_SHELLS = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

/** The Windows shells, which read another language than any shell block is written in. */
const WINDOWS_SHELLS = new Set(["cmd", "powershell", "pwsh"]);

/** The program that runs a block in each shell language. */
const LANGUAGE_SHELLS: Record<string, string> = { bash: "bash", sh: "sh", zsh: "zsh" };

/** Whether a panel shell runs a reply's shell block: any but cmd and PowerShell, which no such block is written for. */
export const runsScripts = (shell: string | null): boolean => shell === null || !WINDOWS_SHELLS.has(shell.toLowerCase());

/**
 * The panel shell's program by its file name, as main tells it once: undefined until it has, and null where main
 * cannot tell, as inside a WSL distribution.
 */
const usePanelShell = create<{ name: string | null | undefined }>(() => ({ name: undefined }));
let asked = false;

/** Whether the Terminal panel's shell runs a reply's shell block. A window without a terminal, as in a test, runs none. */
export function useRunsScripts(): boolean {
  useEffect(() => {
    const api = window.openorc?.terminal;
    if (!api || asked) return;
    asked = true;
    void api.shell().then((name) => usePanelShell.setState({ name }));
  }, []);
  return usePanelShell((s) => s.name !== undefined && runsScripts(s.name));
}

/**
 * A script as the panel's shell hands it to a shell of the block's own language, so its `set -e` and `exit` end the
 * script and never the panel's shell. A POSIX shell reads it as a here-document on a descriptor of its own: typed
 * line by line, zsh runs a `#` line as a command, and read from the shell's input, the script's own commands would
 * lose the keyboard. fish has no here-document, so there the script is one quoted word, with the two characters fish
 * reads inside quotes escaped. A block that names no language, as `shell`, runs in a shell of the panel's kind where
 * that is a POSIX one, else in bash. Any other shell gets the lines as they are.
 */
function scriptFor(language: string, text: string, shell: string | null): string {
  const posix = shell === null || POSIX_SHELLS.has(shell);
  const program = LANGUAGE_SHELLS[language] ?? (shell !== null && posix ? shell : "bash");
  if (posix) return `${program} /dev/fd/3 3<<'OPENORC_RUN'\n${text}\nOPENORC_RUN`;
  if (shell === "fish") return `${program} -c '${text.replace(/[\\']/g, "\\$&")}'`;
  return text;
}

/**
 * The keys that run a request in a shell. Where the shell takes a paste a script is one, so it is read and run as a
 * whole.
 */
export function requestKeys(request: TerminalRequest, shell: { name: string | null; pastes: boolean }): string {
  const text = request.text.trim().replace(/\r\n/g, "\n");
  if (request.kind === "command") return `${text.replace(/\n/g, "\r")}\r`;
  const script = scriptFor(request.language, text, shell.name).replace(/\n/g, "\r");
  return `${shell.pastes ? `\x1b[200~${script}\x1b[201~` : script}\r`;
}

export interface PromptTyping {
  /** Output the shell wrote, the backlog of one already running included. */
  output(chunk: string): void;
  /** The shell ended: what is asked for now waits a moment for the next one. */
  ended(): void;
  dispose(): void;
}

/**
 * Types each request for shell `id` once the shell is at a prompt, and never into a command still running there:
 * a shell marks its prompt as it draws it and the line as it takes it, so the later of the two says which holds.
 * Typed any sooner, the terminal shows it once before the prompt and again on it. A shell that marks neither is
 * taken to be at a prompt once its output goes quiet. A request waits only for a shell yet to draw its first prompt.
 * One asked while a command runs is refused, as its prompt may be long in coming. A program the shell started draws
 * prompts of its own, as ssh shows the far shell's, so `type` answers whether the keys went in: one it did not take
 * is refused too. Each is typed once, however often it is asked whether it may be.
 */
export function typeAtPrompt(id: string, type: (request: TerminalRequest) => Promise<boolean>): PromptTyping {
  let atPrompt = false;
  let marks = false;
  /** A command is known to be running: the shell took a line, or a request was typed, and no prompt followed. */
  let running = false;
  let typing = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const typeRequested = async (): Promise<void> => {
    if (typing) return;
    if (!atPrompt) {
      const asked = useRequests.getState().requests[id];
      if (asked && running) refuse(id, asked, REFUSALS.running);
      return;
    }
    const request = take(id);
    if (request === undefined) return;
    typing = true;
    const typed = await type(request).catch(() => false);
    typing = false;
    // Typed, it is a command from here on; refused, the prompt was a program's. Either way the shell's next prompt says when.
    atPrompt = false;
    running = true;
    if (!typed) refuse(id, request, REFUSALS.program);
    // One asked for while this one was being typed meets a command running.
    void typeRequested();
  };
  const promptShown = (): void => {
    atPrompt = true;
    running = false;
    void typeRequested();
  };
  const unsubscribe = useRequests.subscribe(() => void typeRequested());
  return {
    output(chunk) {
      const ready = chunk.lastIndexOf(PROMPT_READY);
      const taken = chunk.lastIndexOf(LINE_TAKEN);
      if (ready >= 0 || taken >= 0) {
        marks = true;
        clearTimeout(quiet);
        if (ready > taken) promptShown();
        else {
          atPrompt = false;
          running = true;
        }
      } else if (!marks && !atPrompt) {
        clearTimeout(quiet);
        quiet = setTimeout(promptShown, COMMAND_SETTLE_MS);
      }
    },
    ended() {
      atPrompt = false;
      marks = false;
      running = false;
    },
    dispose() {
      clearTimeout(quiet);
      unsubscribe();
    },
  };
}
