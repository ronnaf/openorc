import { Db } from "@openorc/db";
import type { ComputerEngine } from "@openorc/protocol";
import { expect, it, vi } from "vitest";
import { appActionPolicy } from "../services/app-actions.js";
import { COMPUTER_OFF, ComputerService } from "./service.js";

const engine: ComputerEngine = async (_surface, call) => {
  if (call.tool === "status") return { ok: true, data: { permissions: { accessibility: { state: "granted" }, screen_recording: { state: "denied" }, automation: { state: "unknown" } } } };
  if (call.tool === "list-windows") return { ok: true, data: [] };
  return { ok: true, data: { apps: [] } };
};

it("is off until someone turns it on, and refuses a working agent's next call once turned off", async () => {
  const invalidate = vi.fn();
  const computer = new ComputerService({ db: Db.memory(), engine, invalidate });
  expect(computer.available()).toBe(false);
  expect(() => computer.run("thread:a", { action: "apps" })).toThrow(COMPUTER_OFF);
  await computer.setSettings({ enabled: true });
  expect(invalidate).toHaveBeenCalledWith(["computer"]);
  expect(computer.available()).toBe(true);
  expect((await computer.run("thread:a", { action: "apps" })).text).toContain("No app has a window");
  await computer.setSettings({ enabled: false });
  expect(() => computer.run("thread:a", { action: "apps" })).toThrow(COMPUTER_OFF);
});

it("stops a command part way through once the switch goes off", async () => {
  const computer = new ComputerService({ db: Db.memory(), engine: async (_surface, call) => (call.tool === "status" ? engine(_surface, call) : { ok: true, data: {} }), invalidate: vi.fn() });
  await computer.setSettings({ enabled: true });
  const press = { step: "press", app: "Notes", keys: "a" } as const;
  const running = computer.run("thread:a", { action: "do", steps: [press, press, press] });
  await computer.setSettings({ enabled: false });
  const { text } = await running;
  expect(text).toContain(`failed: ${COMPUTER_OFF}`);
  expect(text).toContain("later steps did not run");
});

it("stops a command part way through once its turn is stopped", async () => {
  const pressed: string[] = [];
  const computer = new ComputerService({
    db: Db.memory(),
    engine: async (_surface, call) => {
      if (call.tool === "press") pressed.push(String(call.args["combo"]));
      return call.tool === "status" ? engine(_surface, call) : { ok: true, data: {} };
    },
    invalidate: vi.fn(),
  });
  await computer.setSettings({ enabled: true });
  const press = { step: "press", app: "Notes", keys: "a" } as const;
  const { text } = await computer.run("thread:a", { action: "do", steps: [press, press, press] }, () => pressed.length >= 1);
  expect(pressed).toHaveLength(1);
  expect(text).toContain("2. press a in Notes: failed: The turn was stopped.");
  expect(text).toContain("The 1 later steps did not run.");
});

it("reports what the system allows, leaving out what the engine cannot tell", async () => {
  const status = await new ComputerService({ db: Db.memory(), engine, invalidate: () => undefined }).status();
  expect(status).toEqual({
    settings: { enabled: false },
    supported: true,
    permissions: [
      { name: "accessibility", state: "granted" },
      { name: "screen_recording", state: "denied" },
    ],
    problem: null,
  });
});

it("shows no row for a permission the system does not ask for, as on Windows and Linux", async () => {
  const windows: ComputerEngine = async () => ({
    ok: true,
    data: { permissions: { accessibility: { state: "granted" }, automation: { state: "not_required" }, screen_recording: { state: "not_required" } } },
  });
  const status = await new ComputerService({ db: Db.memory(), engine: windows, invalidate: () => undefined }).status();
  expect(status.permissions).toEqual([{ name: "accessibility", state: "granted" }]);
});

it("is unsupported where the host has no engine, or says it carries none for this system", async () => {
  const none = new ComputerService({ db: Db.memory(), invalidate: () => undefined });
  expect(none.supported).toBe(false);
  expect(() => none.run("thread:a", { action: "apps" })).toThrow("cannot operate");
  const missing = new ComputerService({ db: Db.memory(), engine: async () => ({ ok: false, error: { code: "NO_ENGINE", message: "none" } }), invalidate: () => undefined });
  expect((await missing.status()).supported).toBe(false);
});

it("lets every mode but Plan act in the computer's apps without asking", () => {
  expect((["plan", "review", "trusted", "autonomous"] as const).map((mode) => appActionPolicy("computer_input", mode))).toEqual(["block", "allow", "allow", "allow"]);
});

it("finishes each command before the next starts on its surface, even after a rejection", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const computer = new ComputerService({
    db: Db.memory(),
    engine: async (surface, call) => {
      calls.push(surface + " " + call.tool);
      if (surface === "thread:a" && call.tool === "list-windows") await gate;
      if (call.tool === "snapshot") throw new Error("window closed");
      return engine(surface, call);
    },
    invalidate: vi.fn(),
  });
  await computer.setSettings({ enabled: true });
  calls.length = 0;
  const first = computer.run("thread:a", { action: "apps" });
  const failed = expect(computer.run("thread:a", { action: "look", app: "Notes" })).rejects.toThrow("window closed");
  const third = computer.run("thread:a", { action: "apps" });
  await computer.run("thread:b", { action: "apps" });
  const whileBusy = [...calls];
  release();
  await Promise.all([first, failed, third]);
  expect(whileBusy).toEqual(["thread:a list-windows", "thread:b list-windows", "thread:b list-apps"]);
  expect(calls.filter((call) => call.startsWith("thread:a"))).toEqual(["thread:a list-windows", "thread:a list-apps", "thread:a snapshot", "thread:a list-windows", "thread:a list-apps"]);
});

it("evicts the least recently used desk and never reassigns its old refs", async () => {
  const computer = new ComputerService({
    db: Db.memory(),
    engine: (surface, call) =>
      call.tool === "snapshot" ? Promise.resolve({ ok: true, data: { snapshot_id: "s1", tree: { role: "button", name: "Send", ref_id: "@s1:e1" } } }) : engine(surface, call),
    invalidate: vi.fn(),
  });
  await computer.setSettings({ enabled: true });
  const look = async (index: number) => {
    const { text } = await computer.run("thread:" + index, { action: "look", app: "Notes" });
    return /\[([a-z]+1)\]/.exec(text)![1]!;
  };
  const first = await look(0);
  const second = await look(1);
  for (let surface = 2; surface < 32; surface++) await look(surface);
  expect(await look(0)).toBe(first);
  await look(32);
  expect(await look(1)).not.toBe(second);
  const old = await computer.run("thread:1", { action: "do", steps: [{ step: "click", ref: second }] });
  expect(old.text).toContain("No look gave the ref");
  expect(await look(0)).toBe(first);
});
