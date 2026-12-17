import type { AppUpdater } from "electron-updater";
import type { EventEmitter } from "node:events";
import type { UpdateState } from "../shared/app-updates";
export type { UpdateState } from "../shared/app-updates";

export type Updater = Pick<AppUpdater, "checkForUpdates" | "downloadUpdate" | "quitAndInstall" | "autoDownload" | "autoInstallOnAppQuit" | "allowPrerelease" | "allowDowngrade" | "requestHeaders"> &
  Pick<EventEmitter, "on" | "removeListener">;
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error));
type OperationKind = "check" | "download" | "install";

/** Missing metadata and network failures must remain visible; only an empty release feed means no update. */
function noPublishedRelease(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return code === "ERR_UPDATER_NO_PUBLISHED_VERSIONS";
}

/**
 * Owns update policy. Only an explicit install may drain the core and hand control to the installer. electron-updater
 * loads once main asks, after the window is up, or at the first check, download or install: starting never waits for it.
 */
export class AppUpdates {
  private current: UpdateState;
  private updater: Promise<Updater> | null = null;
  private operation: { kind: OperationKind; promise: Promise<void> } | null = null;
  private listeners = new Set<(state: UpdateState) => void>();
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private readonly loadUpdater: () => Promise<Updater>,
    disabledReason: string | null,
    private readonly prepareInstall: () => Promise<string | null>,
  ) {
    this.current = disabledReason ? { phase: "disabled", reason: disabledReason } : { phase: "idle" };
  }

  /** Loads electron-updater and sets its policy, once. A load that failed is let go, so the next ask loads again. */
  load(): Promise<Updater> {
    if (this.updater) return this.updater;
    const loading = this.loadUpdater().then((updater) => {
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      updater.allowPrerelease = true;
      updater.allowDowngrade = false;
      // electron-updater sends a random ID, which it keeps in the profile's .updaterId, with every request so a release
      // can reach a percentage of installs first. OpenOrc releases to everyone at once, so every install sends it empty.
      updater.requestHeaders = { ...updater.requestHeaders, "x-user-staging-id": "" };
      updater.on("error", this.onError);
      updater.on("download-progress", this.onProgress);
      return updater;
    });
    this.updater = loading;
    loading.catch(() => {
      if (this.updater === loading) this.updater = null;
    });
    return loading;
  }

  get state(): UpdateState {
    return this.current;
  }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(state: UpdateState): void {
    this.current = state;
    for (const listener of this.listeners) listener(state);
  }

  private readonly onError = (error: Error): void => {
    // Check/download promise rejections retain the correct retry action below.
    // Native installer errors can arrive after quitAndInstall has returned.
    if (this.current.phase === "installing") this.set({ phase: "install-error", message: detail(error) });
  };

  private readonly onProgress = (progress: { percent: number }): void => {
    if (this.current.phase === "downloading") this.set({ ...this.current, percent: Math.max(0, Math.min(100, progress.percent)) });
  };

  private run(kind: OperationKind, work: () => Promise<void>): Promise<void> {
    if (this.operation) return this.operation.promise;
    // Reserve the operation before invoking anything that can notify subscribers.
    const pending = Promise.resolve().then(work);
    const promise = pending.finally(() => {
      this.operation = null;
    });
    this.operation = { kind, promise };
    return promise;
  }

  check(): Promise<void> {
    if (!["idle", "current", "error", "checking", "available"].includes(this.current.phase)) return this.operation?.promise ?? Promise.resolve();
    return this.run("check", async () => {
      const previous = this.current;
      this.set({ phase: "checking" });
      try {
        const result = await (await this.load()).checkForUpdates();
        if (!result) throw new Error("Updates are unavailable in this build.");
        this.set(result.isUpdateAvailable ? { phase: "available", version: result.updateInfo.version } : { phase: "current" });
      } catch (error) {
        if (noPublishedRelease(error)) this.set({ phase: "current" });
        else if (previous.phase === "available") this.set({ ...previous, checkError: `Couldn’t check for a newer release: ${detail(error)}` });
        else this.set({ phase: "error", message: detail(error) });
      }
    });
  }

  download(): Promise<void> {
    // A confirmation can arrive while a scheduled check owns the operation, even before its phase is published.
    // Preserve that explicit intent, then use the check's latest availability; duplicate downloads still coalesce.
    if (this.operation?.kind === "check") return this.operation.promise.then(() => this.download());
    const state = this.current;
    if (state.phase !== "available") return this.operation?.promise ?? Promise.resolve();
    return this.run("download", async () => {
      this.set({ phase: "downloading", version: state.version, percent: 0 });
      try {
        await (await this.load()).downloadUpdate();
        this.set({ phase: "ready", version: state.version });
      } catch (error) {
        this.set({ phase: "available", version: state.version, error: detail(error) });
      }
    });
  }

  install(): Promise<void> {
    const state = this.current;
    if (state.phase !== "ready") return this.operation?.promise ?? Promise.resolve();
    return this.run("install", async () => {
      this.set({ phase: "installing", version: state.version });
      try {
        const blocked = await this.prepareInstall();
        if (blocked) {
          this.set({ phase: "ready", version: state.version, error: blocked });
          return;
        }
        const updater = await this.load();
        // If the native updater failed during preparation, never start its installer.
        if (this.current.phase === "installing") updater.quitAndInstall(false, true);
      } catch (error) {
        // The core may already have closed. Do not admit new work or retry a half-finished handoff.
        this.set({ phase: "install-error", message: detail(error) });
      }
    });
  }

  /** While on, checks shortly after this call and every six hours. A check never downloads or installs. */
  setAutomaticChecks(on: boolean): void {
    this.stopChecks();
    if (!on || this.current.phase === "disabled") return;
    this.timers.push(setTimeout(() => void this.check(), 30_000));
    this.timers.push(setInterval(() => void this.check(), 6 * 60 * 60 * 1000));
    for (const timer of this.timers) timer.unref();
  }

  private stopChecks(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  dispose(): void {
    this.stopChecks();
    void this.updater?.then(
      (updater) => {
        updater.removeListener("error", this.onError);
        updater.removeListener("download-progress", this.onProgress);
      },
      () => {},
    );
    this.listeners.clear();
  }
}
