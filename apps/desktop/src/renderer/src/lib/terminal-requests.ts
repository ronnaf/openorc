import { create } from "zustand";
import { COMMAND_SETTLE_MS, LINE_TAKEN, PROMPT_READY } from "../../../shared/command-settle";
import { useLayout } from "./layout";

/** What is asked of a panel shell: one command as it is typed, or a script of several lines that may hold comments. */
export interface TerminalRequest {
  kind: "command" | "script";
  text: string;
}

/** Requests waiting to be typed into a panel shell, by that shell's id. Each is typed once, so none is persisted. */
const useRequests = create<{ requests: Record<string, TerminalRequest> }>(() => ({ requests: {} }));

function takeRequest(id: string): TerminalRequest | null {
  const request = useRequests.getState().requests[id];
  if (request === undefined) return null;
  useRequests.setState((s) => ({ requests: Object.fromEntries(Object.entries(s.requests).filter(([key]) => key !== id)) }));
  return request;
}

/**
 * Opens the Terminal tab of a thread or task and types `text` into the shell it shows there, which the panel keys
 * by the same scope.
 */
export function runInTerminal(scope: { kind: "thread" | "task"; id: string }, text: string, kind: TerminalRequest["kind"] = "command"): void {
  const id = `${scope.kind}:${scope.id}`;
  useRequests.setState((s) => ({ requests: { ...s.requests, [id]: { kind, text } } }));
  const layout = useLayout.getState();
  if (scope.kind === "thread") layout.openThreadPanel(scope.id, "terminal");
  else layout.setPanel(true, "terminal");
}

/** The shells that read a here-document. */
const SCRIPT_SHELLS = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

/**
 * The keys that run a request in a shell. A script reaches a shell that can read one as a here-document on a
 * descriptor of its own: typed line by line, zsh runs a `#` line as a command, and read from the shell's input, the
 * script's own commands would lose the keyboard. Sourced, its `cd` and `export` hold in the shell. Any other shell
 * gets the lines as they are. Where the shell takes a paste the script is one, so it is read and run as a whole.
 */
export function requestKeys(request: TerminalRequest, shell: { name: string | null; pastes: boolean }): string {
  const lines = request.text.trim().replace(/\r?\n/g, "\r");
  if (request.kind === "command") return `${lines}\r`;
  const script = shell.name && SCRIPT_SHELLS.has(shell.name) ? `. /dev/fd/3 3<<'OPENORC_RUN'\r${lines}\rOPENORC_RUN` : lines;
  return `${shell.pastes ? `\x1b[200~${script}\x1b[201~` : script}\r`;
}

export interface PromptTyping {
  /** Output the shell wrote, the backlog of one already running included. */
  output(chunk: string): void;
  /** The shell ended: what is asked for now waits for the next one. */
  ended(): void;
  dispose(): void;
}

/**
 * Types each request for shell `id` once the shell is at a prompt, and never into a command still running there:
 * a shell marks its prompt as it draws it and the line as it takes it, so the later of the two says which holds.
 * Typed any sooner, the terminal shows it once before the prompt and again on it. A shell that marks neither is
 * taken to be at a prompt once its output goes quiet.
 */
export function typeAtPrompt(id: string, type: (request: TerminalRequest) => void): PromptTyping {
  let atPrompt = false;
  let marks = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const typeRequested = (): void => {
    if (!atPrompt) return;
    const request = takeRequest(id);
    if (request === null) return;
    // What is typed is a command from here on, whenever the shell comes to say so.
    atPrompt = false;
    type(request);
  };
  const promptShown = (): void => {
    atPrompt = true;
    typeRequested();
  };
  const unsubscribe = useRequests.subscribe(typeRequested);
  return {
    output(chunk) {
      const ready = chunk.lastIndexOf(PROMPT_READY);
      const taken = chunk.lastIndexOf(LINE_TAKEN);
      if (ready >= 0 || taken >= 0) {
        marks = true;
        clearTimeout(quiet);
        if (ready > taken) promptShown();
        else atPrompt = false;
      } else if (!marks && !atPrompt) {
        clearTimeout(quiet);
        quiet = setTimeout(promptShown, COMMAND_SETTLE_MS);
      }
    },
    ended() {
      atPrompt = false;
      marks = false;
    },
    dispose() {
      clearTimeout(quiet);
      unsubscribe();
    },
  };
}
