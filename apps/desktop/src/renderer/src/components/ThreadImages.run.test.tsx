import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A reply's bash block in a thread on this computer, where the panel's shell is `shell`. */
async function bashBlock(shell: string | null) {
  // The panel's shell is asked for once a window, so each shell is a window of its own.
  vi.resetModules();
  vi.stubGlobal("openorc", { terminal: { shell: async () => shell } });
  const { ThreadMedia, ThreadRichText } = await import("./ThreadImages");
  const requests = await import("../lib/terminal-requests");
  render(
    <ThreadMedia scopeKey="thread" fileScope={{ kind: "thread", id: "t1" }}>
      <ThreadRichText>{"```bash\nset -euo pipefail\nexit 1\n```"}</ThreadRichText>
    </ThreadMedia>,
  );
  await screen.findByRole("button", { name: "Download as .sh" });
  return { requests };
}

it("offers Run on a shell block where the panel's shell reads it, and runs it as a script in the block's language", async () => {
  const { requests } = await bashBlock("zsh");
  fireEvent.click(await screen.findByRole("button", { name: "Run in terminal" }));
  const typed: unknown[] = [];
  const shell = requests.typeAtPrompt("thread:t1", async (request) => typed.push(request) > 0);
  shell.output("\x1b[?2004h");
  await Promise.resolve();
  shell.dispose();
  expect(typed).toEqual([{ kind: "script", language: "bash", text: expect.stringMatching(/^set -euo pipefail\nexit 1\n?$/) }]);
});

it.each(["fish", null])("offers Run where the panel's shell is %s: fish, or a WSL distribution's, which has no name here", async (shell) => {
  await bashBlock(shell);
  expect(await screen.findByRole("button", { name: "Run in terminal" })).toBeTruthy();
});

it.each(["cmd", "powershell"])("offers no Run where the panel's shell is %s, which reads another language", async (shell) => {
  await bashBlock(shell);
  await Promise.resolve();
  expect(screen.queryByRole("button", { name: "Run in terminal" })).toBeNull();
});

it("offers no Run until main has said what the panel's shell is", async () => {
  vi.resetModules();
  vi.stubGlobal("openorc", { terminal: { shell: () => new Promise<string | null>(() => {}) } });
  const { ThreadMedia, ThreadRichText } = await import("./ThreadImages");
  render(
    <ThreadMedia scopeKey="thread" fileScope={{ kind: "thread", id: "t1" }}>
      <ThreadRichText>{"```bash\necho one\n```"}</ThreadRichText>
    </ThreadMedia>,
  );
  await screen.findByRole("button", { name: "Download as .sh" });
  expect(screen.queryByRole("button", { name: "Run in terminal" })).toBeNull();
});

it("says beside Run why the terminal did not take the block, until it is run again", async () => {
  const { requests } = await bashBlock("zsh");
  const shell = requests.typeAtPrompt("thread:t1", async () => false);
  shell.output("far % \x1b[?2004h");
  fireEvent.click(await screen.findByRole("button", { name: "Run in terminal" }));
  expect((await screen.findByRole("status")).textContent).toBe("Not run. A program is using this terminal.");
  shell.output("\x1b[?2004l");
  fireEvent.click(screen.getByRole("button", { name: "Run in terminal" }));
  expect((await screen.findByRole("status")).textContent).toBe("Not run. A command is still running in this terminal.");
  shell.dispose();
});
