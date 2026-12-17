import { beforeEach, expect, it, vi } from "vitest";
import type { OpenOrcApi, WindowAppearanceResult } from "../../../shared/types";

vi.mock("./color", () => ({ toHex: (color: string) => color }));
const sync = vi.fn(async (): Promise<WindowAppearanceResult> => ({ supported: true, enabled: true, reducedTransparency: false }));
import { syncWindowAppearance, useWindowAppearance } from "./window-appearance";
import { useTheme } from "./theme";

beforeEach(() => {
  localStorage.clear();
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
  sync.mockReset();
  sync.mockResolvedValue({ supported: true, enabled: true, reducedTransparency: false });
  window.openorc = { syncWindowAppearance: sync } as unknown as OpenOrcApi;
  useTheme.getState().setPreset("openorc");
  sync.mockClear();
  useWindowAppearance.setState({ transparent: false, transparency: 35, supported: false, reducedTransparency: false, failed: false });
  document.documentElement.dataset.transparentSidebar = "false";
});

it("persists transparency and synchronizes saved changes from another window", async () => {
  useTheme.getState().setPreset("github");
  expect(useWindowAppearance.getState().setTransparent(true)).toBe(true);
  expect(localStorage.getItem("openorc.transparentShell.github")).toBe("true");
  await Promise.resolve();
  expect(document.documentElement.dataset.transparentSidebar).toBe("true");
  localStorage.setItem("openorc.transparentShell.github", "false");
  sync.mockResolvedValue({ supported: true, enabled: false, reducedTransparency: false });
  window.dispatchEvent(new StorageEvent("storage", { key: "openorc.transparentShell.github" }));
  await Promise.resolve();
  expect(useWindowAppearance.getState().transparent).toBe(false);
  expect(document.documentElement.dataset.transparentSidebar).toBe("false");
});

it("defaults to transparent on every palette in either appearance and remembers each explicit choice", () => {
  const theme = useTheme.getState();
  for (const mode of ["light", "dark", "system"] as const) {
    theme.set(mode);
    theme.setPreset("openorc");
    expect(useWindowAppearance.getState().transparent).toBe(true);
    theme.setPreset("github");
    expect(useWindowAppearance.getState().transparent).toBe(true);
  }
  useWindowAppearance.getState().setTransparent(false);
  theme.setPreset("openorc");
  expect(useWindowAppearance.getState().transparent).toBe(true);
  theme.setPreset("github");
  expect(useWindowAppearance.getState().transparent).toBe(false);
  theme.setPreset("conductor");
  expect(useWindowAppearance.getState().transparent).toBe(true);
});

it("resolves Conductor in both modes and keeps custom colors while changing transparency", () => {
  useTheme.getState().setPreset("conductor");
  useTheme.getState().set("dark");
  useTheme.getState().setColor("--bg", "#302010");
  useWindowAppearance.getState().setTransparent(true);
  expect(sync).toHaveBeenLastCalledWith({ theme: "dark", transparent: true, background: "#302010" });
  useTheme.getState().set("light");
  expect(sync).toHaveBeenLastCalledWith({ theme: "light", transparent: true, background: "#fafaf9" });
  useTheme.getState().set("dark");
  expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#302010");
  expect(localStorage.getItem("openorc.palette")).toBe("conductor");
});

it("keeps the shell opaque on a native failure and ignores stale replies", async () => {
  let finish!: (result: WindowAppearanceResult) => void;
  sync.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  syncWindowAppearance("dark");
  sync.mockRejectedValueOnce(new Error("Native window unavailable"));
  syncWindowAppearance("light");
  await Promise.resolve();
  finish({ supported: true, enabled: true, reducedTransparency: false });
  await Promise.resolve();
  expect(document.documentElement.dataset.transparentSidebar).toBe("false");
  expect(useWindowAppearance.getState().failed).toBe(true);
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  expect(document.documentElement.dataset.transparentSidebar).toBe("true");
  expect(useWindowAppearance.getState().failed).toBe(false);
});

it("reports unavailable storage while still applying the current session preference", () => {
  const save = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("Storage unavailable");
  });
  expect(useWindowAppearance.getState().setTransparent(true)).toBe(false);
  expect(useWindowAppearance.getState().transparent).toBe(true);
  expect(useWindowAppearance.getState().setTransparency(60)).toBe(false);
  expect(document.documentElement.style.getPropertyValue("--sidebar-tint")).toBe("30%");
  save.mockRestore();
});

it("updates tint live without native calls and preserves the amount across toggles and theme changes", () => {
  expect(useWindowAppearance.getState().setTransparency(72)).toBe(true);
  expect(localStorage.getItem("openorc.shellTransparency")).toBe("72");
  expect(document.documentElement.style.getPropertyValue("--sidebar-tint")).toBe("19%");
  expect(sync).not.toHaveBeenCalled();
  useWindowAppearance.getState().setTransparent(true);
  useWindowAppearance.getState().setTransparent(false);
  useTheme.getState().set("light");
  useWindowAppearance.getState().setTransparent(true);
  expect(useWindowAppearance.getState().transparency).toBe(72);
  expect(document.documentElement.style.getPropertyValue("--sidebar-tint")).toBe("19%");
});

it.each([
  ["80", 80, "12%"],
  ["100", 100, "0%"],
  ["0", 0, "100%"],
  ["120", 100, "0%"],
  ["-10", 0, "100%"],
  ["30", 30, "63%"],
  ["NaN", 35, "57%"],
  ["", 35, "57%"],
  [null, 35, "57%"],
] as const)("restores saved transparency %s safely across windows", (stored, expected, tint) => {
  if (stored !== null) localStorage.setItem("openorc.shellTransparency", stored);
  window.dispatchEvent(new StorageEvent("storage", { key: "openorc.shellTransparency" }));
  expect(useWindowAppearance.getState().transparency).toBe(expected);
  expect(document.documentElement.style.getPropertyValue("--sidebar-tint")).toBe(tint);
  expect(sync).not.toHaveBeenCalled();
});

it("restores the old switch on the active palette when a window first loads", async () => {
  localStorage.setItem("openorc.transparentShell", "false");
  localStorage.setItem("openorc.palette", "conductor");
  vi.resetModules();
  const { useTheme: restoredTheme } = await import("./theme");
  const { useWindowAppearance: restored } = await import("./window-appearance");
  expect(restored.getState().transparent).toBe(false);
  expect(localStorage.getItem("openorc.transparentShell.conductor")).toBe("false");
  expect(localStorage.getItem("openorc.transparentShell")).toBeNull();
  restoredTheme.getState().setPreset("github");
  expect(restored.getState().transparent).toBe(true);
  restoredTheme.getState().setPreset("conductor");
  expect(restored.getState().transparent).toBe(false);
});
