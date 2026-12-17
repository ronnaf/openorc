import { openorcGround, type ThemePreset } from "@openorc/client/theme";
import { create } from "zustand";
import type { WindowAppearance } from "../../../shared/types";
import { toHex } from "./color";

const key = "openorc.transparentShell";
const amountKey = "openorc.shellTransparency";
const defaultTransparency = 35;
const unsaved = new Map<string, string | null>();
let palette: ThemePreset | undefined;
let theme: WindowAppearance["theme"] = "system";
let revision = 0;

function read(storageKey: string): string | null {
  if (unsaved.has(storageKey)) return unsaved.get(storageKey) ?? null;
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function save(storageKey: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, value);
    unsaved.delete(storageKey);
    return true;
  } catch {
    unsaved.set(storageKey, value);
    return false;
  }
}

function paletteKey(preset: ThemePreset): string {
  return `${key}.${preset}`;
}

/** An existing window-wide choice belongs to the palette selected on upgrade. */
function migratePreference(preset: ThemePreset): void {
  const old = read(key);
  if (old !== "true" && old !== "false") return;
  const target = paletteKey(preset);
  if (read(target) !== null || save(target, old)) save(key, null);
}

function normalizeAmount(value: number): number {
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, value))) : defaultTransparency;
}

function readAmount(): number {
  const value = read(amountKey);
  return value?.trim() ? normalizeAmount(Number(value)) : defaultTransparency;
}

function applyAmount(value: number): void {
  // At the default strength, 57% palette tint covers the native material.
  const tint = Math.round(100 * (1 - value / 100) ** 1.3);
  document.documentElement.style.setProperty("--sidebar-tint", `${tint}%`);
}

interface WindowAppearanceState {
  transparent: boolean;
  transparency: number;
  supported: boolean;
  reducedTransparency: boolean;
  failed: boolean;
  setTransparent: (transparent: boolean) => boolean;
  setTransparency: (transparency: number) => boolean;
}

export const useWindowAppearance = create<WindowAppearanceState>((set) => ({
  transparent: true,
  transparency: readAmount(),
  supported: false,
  reducedTransparency: false,
  failed: false,
  setTransparent(transparent) {
    const saved = save(paletteKey(palette ?? "openorc"), String(transparent));
    syncWindowAppearance(theme);
    return saved;
  },
  setTransparency(value) {
    const transparency = normalizeAmount(value);
    const saved = save(amountKey, String(transparency));
    set({ transparency });
    // Dragging only changes the tint; leave the native blur running without IPC per tick.
    applyAmount(transparency);
    return saved;
  },
}));

/** Enable the CSS cutout only after the native window has a translucent material. */
export function syncWindowAppearance(choice: WindowAppearance["theme"], preset: ThemePreset = palette ?? "openorc"): void {
  if (palette === undefined) migratePreference(preset);
  palette = preset;
  theme = choice;
  const preference = read(paletteKey(preset));
  const transparent = preference !== "false";
  if (useWindowAppearance.getState().transparent !== transparent) useWindowAppearance.setState({ transparent });
  const request = ++revision;
  const root = document.documentElement;
  applyAmount(useWindowAppearance.getState().transparency);
  const api = window.openorc?.syncWindowAppearance;
  if (!transparent || !api) root.dataset.transparentSidebar = "false";
  if (!api) return;
  const background = toHex(root.style.getPropertyValue("--bg")) ?? openorcGround[root.dataset.theme === "dark" ? "dark" : "light"];
  void api({ theme, transparent, background }).then(
    ({ supported, enabled, reducedTransparency }) => {
      if (request !== revision) return;
      root.dataset.transparentSidebar = String(enabled);
      useWindowAppearance.setState({ supported, reducedTransparency, failed: false });
    },
    () => {
      if (request !== revision) return;
      root.dataset.transparentSidebar = "false";
      useWindowAppearance.setState({ failed: true });
    },
  );
}

window.matchMedia("(prefers-reduced-transparency: reduce)").addEventListener("change", () => syncWindowAppearance(theme));
window.addEventListener("focus", () => {
  if (useWindowAppearance.getState().failed) syncWindowAppearance(theme);
});
window.addEventListener("storage", (event) => {
  if (event.key === null) unsaved.clear();
  else unsaved.delete(event.key);
  if (event.key === amountKey) {
    const transparency = readAmount();
    useWindowAppearance.setState({ transparency });
    applyAmount(transparency);
    return;
  }
  if (event.key !== null && event.key !== paletteKey(palette ?? "openorc")) return;
  if (event.key === null) useWindowAppearance.setState({ transparency: readAmount() });
  syncWindowAppearance(theme);
});
