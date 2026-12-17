import { setTimeout as pause } from "node:timers/promises";
import type { ComputerCommand, ComputerEngineCall, ComputerEngineReply, ComputerResult, ComputerStep } from "@openorc/protocol";
import { Desk, type Target } from "./desk.js";
import { actionableLines, changedLines, holdsText, outlineOf, renderLine, renderOutline, shortRef, type EngineNode, type OutlineLine } from "./outline.js";
import { engineCall, engineProblem, openSurfaces, shouldUseRealInput, stepLabel, stepOutcome, stepRefs, type EngineSurface } from "./steps.js";

type CommandOf<K extends ComputerCommand["action"]> = Extract<ComputerCommand, { action: K }>;
type Call = (call: ComputerEngineCall) => Promise<ComputerEngineReply>;
type Delivered = { reply: ComputerEngineReply; real: boolean };

interface SnapshotData {
  app?: string;
  snapshot_id: string;
  complete?: boolean;
  window?: { id: string; title?: string };
  tree: EngineNode;
}
interface Match {
  ref_id: string | null;
  role: string;
  name?: string | null;
  value?: string | null;
  states?: string[];
  path?: string[];
}
interface FindData {
  snapshot_id: string;
  total_matches: number;
  matches: Match[];
}
interface FindScope {
  args: { root: string } | { app: string; surface: "menubar" };
  source: "menubar" | "owner";
}
interface WindowRow {
  app_name: string;
  id: string;
  title: string;
  is_focused?: boolean;
  minimized?: boolean;
  /** False for what cannot be read now: an app's own layers, and its windows on another desktop or in full screen. */
  accessible?: boolean;
  visible?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

/** A window as one read found it. */
interface Seen {
  target: Target;
  title: string;
  lines: OutlineLine[];
  complete: boolean;
  /** The app's other windows, when it has several and none was named. */
  others: string;
}

/** How long `expect` waits for its text before the result says it was not seen. */
const EXPECT_MS = 3000;
/** Deep enough for web content inside an app's window, where controls sit under many groups. */
const LOOK_DEPTH = 30;
/** Past this many changed lines the whole window is easier to read than the differences. */
const MOST_CHANGES = 30;
/** Shorter than this, something an app owns that cannot be read is a bar or a strip, not a window. */
const WINDOW_HEIGHT = 200;
/** The screen a screenshot without an app shows, as the engine numbers them. */
const MAIN_SCREEN = 0;
/** What can be open over a window that a read of the window does not hold. A sheet is part of its window. */
const OVERLAYS = new Set(["menu", "popover", "alert"]);
/** Said of a read the engine stopped before the end of the window. */
const CUT_SHORT = "This was cut short. Look under one part for the rest.";

const failure = (code: string, message: string): ComputerEngineReply => ({ ok: false, error: { code, message, disposition: { delivery: "not_delivered" } } });
const windowArgs = (target: Target): Record<string, unknown> => ({ app: target.app, ...(target.window ? { window_id: target.window } : {}) });
const nameOf = (seen: Seen): string => `${seen.target.app}${seen.title ? ` "${seen.title}"` : ""}`;
/** A menu command's name as people write it: any case, with or without its trailing dots. */
const plain = (name: string): string =>
  name
    .replace(/(…|\.\.\.)$/, "")
    .trim()
    .toLowerCase();

/**
 * A conversation's use of the computer: each command as engine calls and readable text, over the desk that holds what
 * the conversation has seen.
 */
export class ComputerWork {
  constructor(
    private readonly call: Call,
    private readonly desk = new Desk(),
  ) {}

  run(command: ComputerCommand): Promise<ComputerResult> {
    const actions: { [K in ComputerCommand["action"]]: (command: CommandOf<K>) => Promise<ComputerResult> } = {
      apps: () => this.apps(),
      look: (look) => this.look(look),
      do: (act) => this.act(act),
      screenshot: (shot) => this.screenshot(shot),
    };
    return (actions[command.action] as (command: ComputerCommand) => Promise<ComputerResult>)(command);
  }

  private async answer<T>(call: ComputerEngineCall): Promise<T> {
    const reply = await this.call(call);
    if (!reply.ok) throw new Error(engineProblem(reply.error));
    return reply.data as T;
  }

  /**
   * Runs a call against an app's window. When the app has several and none was named, its first is taken and the
   * others are named, so a look never fails for want of a window id.
   */
  private async windowed(target: Target, call: (target: Target) => ComputerEngineCall): Promise<{ reply: ComputerEngineReply; target: Target; others: string }> {
    const reply = await this.call(call(target));
    const candidates = (reply.error?.details as { candidates?: { id: string; title?: string }[] } | undefined)?.candidates;
    if (reply.ok || target.window || reply.error?.code !== "AMBIGUOUS_TARGET" || !candidates?.length) return { reply, target, others: "" };
    const [first, ...rest] = candidates;
    const chosen = { app: target.app, window: first!.id };
    const others = `${target.app} has ${candidates.length} windows. The others: ${rest.map((window) => `"${window.title ?? ""}" (${window.id})`).join(", ")}. Give window to work in one of them.`;
    return { reply: await this.call(call(chosen)), target: chosen, others };
  }

  private async apps(): Promise<ComputerResult> {
    const windows = await this.answer<WindowRow[]>({ tool: "list-windows", args: {} });
    const running = await this.answer<{ apps: { name: string; presentation?: string }[] }>({ tool: "list-apps", args: {} });
    const open = new Map<string, string[]>();
    const away = new Map<string, string[]>();
    for (const window of windows) {
      if (!isReadableWindow(window)) {
        if (isAwayWindow(window)) away.set(window.app_name, [...(away.get(window.app_name) ?? []), `"${window.title}"`]);
        continue;
      }
      const notes = [window.id, window.is_focused ? "front" : "", window.minimized ? "minimized" : ""].filter(Boolean).join(", ");
      open.set(window.app_name, [...(open.get(window.app_name) ?? []), `"${window.title}" (${notes})`]);
    }
    // Only an app a person runs counts here, not the services and helpers running beside it.
    const bare = [...new Set(running.apps.filter((app) => app.presentation === "foreground" && !open.has(app.name) && !away.has(app.name)).map((app) => app.name))];
    const list = (rows: Map<string, string[]>) => [...rows].map(([app, titles]) => `${app}: ${titles.join(", ")}`).join("\n");
    const parts = [
      open.size ? `Apps with windows:\n${list(open)}` : "No app has a window that can be read now.",
      away.size ? `On another desktop or in full screen, readable once the open step brings the app forward with front set:\n${list(away)}` : "",
      bare.length ? `Running with no window: ${bare.join(", ")}` : "",
    ];
    return { text: parts.filter(Boolean).join("\n\n") };
  }

  /** A whole window, plain text included: what a look shows and what the next read is compared with. */
  private async read(target: Target): Promise<Seen | string> {
    const args = { interactive_only: false, compact: true, max_depth: LOOK_DEPTH };
    const { reply, target: resolved, others } = await this.windowed(target, (at) => ({ tool: "snapshot", args: { ...windowArgs(at), ...args } }));
    if (!reply.ok) return engineProblem(reply.error);
    const data = reply.data as SnapshotData;
    const at: Target = { app: data.app ?? resolved.app, window: data.window?.id ?? resolved.window };
    return { target: at, title: data.window?.title ?? "", lines: outlineOf(data.tree, this.desk.alias(data.snapshot_id, at, "owner")), complete: data.complete !== false, others };
  }

  private async look(command: CommandOf<"look">): Promise<ComputerResult> {
    if (command.window && command.menu) throw new Error("Choose either a window or the app's menubar. Omit window to look at the menus.");
    if (command.under) return this.lookUnder(command, command.under);
    if (command.menu) return this.lookAtMenu(command);
    if (command.find) return this.find(command.find, { app: command.app, window: command.window });
    return this.lookAtWindow(command);
  }

  private async lookAtWindow(command: CommandOf<"look">): Promise<ComputerResult> {
    const seen = await this.read({ app: command.app, window: command.window });
    if (typeof seen === "string") throw new Error(seen);
    this.desk.keepRead(seen.target, seen);
    const lines = command.all ? seen.lines : actionableLines(seen.lines);
    if (!lines.length) return { text: `${nameOf(seen)} shows no controls that can be read. Take a screenshot to see it.` };
    const notes = [seen.complete ? "" : CUT_SHORT, seen.others].filter(Boolean).join("\n");
    return { text: `${nameOf(seen)} (${seen.target.window ?? "window"}):\n${renderOutline(lines)}${notes ? `\n\n${notes}` : ""}` };
  }

  private async lookUnder(command: CommandOf<"look">, under: string): Promise<ComputerResult> {
    const root = this.desk.engineRef(under);
    const menubar = this.desk.isMenubarRef(root);
    if (command.menu && !menubar) throw new Error(`Ref ${under} could not be verified as part of the menubar. Look at ${command.app} with menu enabled and use a ref from that result.`);
    // The engine follows root ahead of any other selector. Read its owner directly, even for a raw engine ref.
    const data = await this.answer<SnapshotData>({ tool: "snapshot", args: { root, interactive_only: !command.all, compact: true, max_depth: command.find ? 0 : LOOK_DEPTH } });
    if (!data.app) throw new Error(`Could not verify which app owns ${under}. Look at ${command.app} again.`);
    if (!(await this.matchesApp(data.app, command.app))) throw new Error(`Ref ${under} belongs to ${data.app}. Look at ${command.app} for a ref to use there.`);
    const target = { app: data.app, window: data.window?.id };
    if (command.window && command.window !== target.window) {
      const owner = target.window ? `window ${target.window}` : `${target.app} itself`;
      throw new Error(`Ref ${under} belongs to ${owner}. Look at window ${command.window} for a ref to use there.`);
    }
    if (command.find) return this.find(command.find, target, { args: { root }, source: menubar ? "menubar" : "owner" });
    return this.part(data, target, `${target.app}, under ${under}`, menubar);
  }

  private async matchesApp(owner: string, requested: string): Promise<boolean> {
    if (owner.toLowerCase() === requested.toLowerCase()) return true;
    // macOS also accepts a bundle ID as an app selector. The snapshot reports its display name.
    const { apps } = await this.answer<{ apps: { name: string; bundle_id?: string }[] }>({ tool: "list-apps", args: {} });
    const named = apps.filter((app) => app.name === owner);
    return named.length > 0 && named.every((app) => app.bundle_id?.toLowerCase() === requested.toLowerCase());
  }

  private async lookAtMenu(command: CommandOf<"look">): Promise<ComputerResult> {
    const scope = { app: command.app, surface: "menubar" } as const;
    if (command.find) return this.find(command.find, { app: command.app }, { args: scope, source: "menubar" });
    const data = await this.answer<SnapshotData>({ tool: "snapshot", args: { ...scope, interactive_only: !command.all, compact: true, max_depth: 4 } });
    return this.part(data, { app: data.app ?? command.app, window: data.window?.id }, `${command.app} menus`, true);
  }

  private part(data: SnapshotData, target: Target, heading: string, menubar: boolean): ComputerResult {
    const lines = outlineOf(data.tree, this.desk.alias(data.snapshot_id, target, menubar ? "menubar" : "owner"));
    if (!lines.length) return { text: `Nothing to read there in ${target.app}.` };
    return { text: `${heading}:\n${renderOutline(lines)}` };
  }

  private async find(text: string, target: Target, scope?: FindScope): Promise<ComputerResult> {
    const search = (args: Record<string, unknown>): ComputerEngineCall => ({ tool: "find", args: { ...args, text, limit: 50 } });
    const found = scope ? { reply: await this.call(search(scope.args)), target, others: "" } : await this.windowed(target, (at) => search(windowArgs(at)));
    if (!found.reply.ok) throw new Error(engineProblem(found.reply.error));
    const data = found.reply.data as FindData;
    // The engine lists what holds a match too: its window, its groups, the menus above a command.
    const own = data.matches.filter((match) => [match.name, match.value].some((part) => part?.toLowerCase().includes(text.toLowerCase())));
    const matches = own.length ? own : data.matches;
    if (!matches.length) return { text: `Nothing in ${target.app} matches "${text}".` };
    const alias = this.desk.alias(data.snapshot_id, found.target, scope?.source);
    const lines = matches.map((match) => {
      const inside = (match.path ?? []).flatMap((part) => /^menuitem:(.+)$/.exec(part)?.[1] ?? []).join(" > ");
      const key = outlineOf({ role: match.role, name: match.name, value: match.value, states: match.states, ref_id: match.ref_id ?? undefined }, alias)[0]?.key ?? match.role;
      return `${match.ref_id ? `[${shortRef(match.ref_id, alias)}] ` : ""}${key}${inside ? ` (in ${inside})` : ""}`;
    });
    const more = data.total_matches > data.matches.length ? `\n${data.total_matches - data.matches.length} more match.` : "";
    return { text: `${target.app}, matching "${text}":\n${lines.join("\n")}${more}${found.others ? `\n\n${found.others}` : ""}` };
  }

  private async act(command: CommandOf<"do">): Promise<ComputerResult> {
    const report: string[] = [];
    let target: Target | null = command.app ? { app: command.app, window: command.window } : null;
    let open: EngineSurface[] = [];
    let failed = false;
    for (const [index, step] of command.steps.entries()) {
      const { reply, real } = await this.step(step);
      target = this.reportOn(step, reply.ok, target);
      open = openSurfaces(reply);
      report.push(`${index + 1}. ${stepLabel(step)}: ${stepOutcome(reply)}${real && reply.ok ? " (used the real pointer and keyboard)" : ""}`);
      if (reply.ok) continue;
      failed = true;
      if (index < command.steps.length - 1) report.push(`The ${command.steps.length - index - 1} later steps did not run.`);
      break;
    }
    const expect = failed ? undefined : command.expect;
    const after = target ? await this.settle(target, expect) : null;
    if (expect) report.push(`Expected "${expect}": ${after?.expectation ?? "not checked, since no step names an app or a ref to read a window by."}`);
    const overlays = target ? await this.overlays(target, open) : "";
    return { text: [report.join("\n"), after ? this.changes(after.seen) : "", overlays].filter(Boolean).join("\n\n"), ...(failed && { isError: true }) };
  }

  private async step(step: ComputerStep): Promise<Delivered> {
    try {
      if (step.step === "menu") return await this.menu(step);
      return await this.deliver(engineCall(step, (ref) => this.desk.engineRef(ref)));
    } catch (error) {
      return { reply: failure("UNKNOWN_REF", error instanceof Error ? error.message : String(error)), real: false };
    }
  }

  /** Quiet first: a step the app did not take in the background goes once more through the real pointer and keyboard. */
  private async deliver(call: ComputerEngineCall): Promise<Delivered> {
    const reply = await this.call(call);
    if (!shouldUseRealInput(call, reply)) return { reply, real: Boolean(call.real) };
    return { reply: await this.call({ ...call, real: true }), real: true };
  }

  private async menuCommand(step: Extract<ComputerStep, { step: "menu" }>): Promise<Match | ComputerEngineReply> {
    const name = step.path.at(-1)!;
    const found = await this.call({ tool: "find", args: { app: step.app, surface: "menubar", name: plain(name), limit: 50 } });
    if (!found.ok) return found;
    const parents = step.path.slice(0, -1).map(plain);
    const inMenus = (match: Match) => parents.every((parent) => match.path?.some((part) => part.startsWith("menuitem:") && plain(part.slice("menuitem:".length)) === parent));
    const match = (found.data as FindData).matches.find((item) => item.ref_id && plain(item.name ?? "") === plain(name) && inMenus(item));
    return match ?? failure("NOT_FOUND", `${step.app} has no menu command ${step.path.join(" > ")}. Look with menu to see its commands.`);
  }

  /**
   * A menu command by its path. An app in the background reports commands as switched off that it would take in
   * front, so one that reads as off is checked again with the app brought forward.
   */
  private async menu(step: Extract<ComputerStep, { step: "menu" }>): Promise<Delivered> {
    let command = await this.menuCommand(step);
    let front = false;
    if ("role" in command && command.states?.includes("disabled")) {
      front = (await this.call({ tool: "launch", args: { app: step.app, activate: true }, real: true })).ok;
      if (front) command = await this.menuCommand(step);
    }
    if (!("role" in command)) return { reply: command, real: front };
    if (command.states?.includes("disabled")) return { reply: failure("DISABLED", `${step.path.join(" > ")} is switched off in ${step.app} right now.`), real: front };
    const delivered = await this.deliver({ tool: "click", args: { ref_id: command.ref_id } });
    return { reply: delivered.reply, real: delivered.real || front };
  }

  /**
   * The window the report reads once a step has run. A step that failed names it only when no step before it did: an
   * app that could not be opened must not take the report away from the window the earlier steps changed.
   */
  private reportOn(step: ComputerStep, worked: boolean, before: Target | null): Target | null {
    const own = this.targetOf(step);
    return worked ? (own ?? before) : (before ?? own);
  }

  private targetOf(step: ComputerStep): Target | null {
    if ("app" in step && step.app) return { app: step.app };
    return (
      stepRefs(step)
        .flatMap((ref) => this.desk.targetOf(ref) ?? [])
        .at(-1) ?? null
    );
  }

  /** The window once the steps ran. Text that was expected and is not there yet is given a few seconds to appear. */
  private async settle(target: Target, expect: string | undefined): Promise<{ seen: Seen | string; expectation?: string }> {
    const seen = await this.read(target);
    if (!expect) return { seen };
    if (typeof seen === "string") return { seen, expectation: "not checked, since the window could not be read." };
    const present = holdsText(seen.lines, expect);
    if (!present && !(await this.appears(seen.target, expect))) return { seen, expectation: `not seen within ${EXPECT_MS / 1000} seconds.` };
    const before = this.desk.lastRead(seen.target);
    return { seen: present ? seen : await this.read(seen.target), expectation: before && holdsText(before.lines, expect) ? "seen now and in the last read of this window." : "seen." };
  }

  private async appears(target: Target, text: string): Promise<boolean> {
    const deadline = Date.now() + EXPECT_MS;
    while (Date.now() < deadline) {
      const reply = await this.call({ tool: "find", args: { ...windowArgs(target), text, count: true } });
      if (reply.ok && (reply.data as { count?: number }).count) return true;
      await pause(100);
    }
    return false;
  }

  /**
   * What a window shows now, against the last read of it: the differences, or all of it when there was none. Lines
   * past the end of a read cut short were not seen, not added or removed, so such a read is never compared.
   */
  private changes(seen: Seen | string): string {
    if (typeof seen === "string") return `The window could not be read after the steps: ${seen}`;
    const before = this.desk.lastRead(seen.target);
    this.desk.keepRead(seen.target, seen);
    const whole = `${nameOf(seen)} now:\n${renderOutline(actionableLines(seen.lines))}`;
    const text = before?.complete && seen.complete ? describeChanges(nameOf(seen), before.lines, seen.lines, whole) : whole;
    const notes = [seen.complete ? "" : CUT_SHORT, seen.others].filter(Boolean).join("\n");
    return notes ? `${text}\n\n${notes}` : text;
  }

  /** A menu or popover left open by the last step sits over the window, outside what a read of the window holds. */
  private async overlays(target: Target, open: EngineSurface[]): Promise<string> {
    const parts: string[] = [];
    for (const surface of open.filter((item) => OVERLAYS.has(item.type))) {
      const reply = await this.call({ tool: "snapshot", args: { app: target.app, surface: surface.type, interactive_only: true, compact: true, max_depth: LOOK_DEPTH } });
      if (!reply.ok) continue;
      const data = reply.data as SnapshotData;
      const lines = outlineOf(data.tree, this.desk.alias(data.snapshot_id, target));
      if (lines.length) parts.push(`Open ${surface.type}${surface.title ? ` "${surface.title}"` : ""}:\n${renderOutline(lines)}`);
    }
    return parts.join("\n\n");
  }

  private async screenshot(command: CommandOf<"screenshot">): Promise<ComputerResult> {
    if (!command.app) {
      const reply = await this.call({ tool: "screenshot", args: { screen: MAIN_SCREEN } });
      if (!reply.ok || !reply.image) throw new Error(engineProblem(reply.error));
      const screens = await this.call({ tool: "list-displays", args: {} });
      const screen = screens.ok ? (screens.data as { bounds?: WindowRow["bounds"] }[])[MAIN_SCREEN]?.bounds : undefined;
      return { text: `Screenshot of the screen.${pointHint(reply.image, screen)}`, screenshot: { data: reply.image.data, mimeType: reply.image.mimeType } };
    }
    const { reply, target, others } = await this.windowed({ app: command.app, window: command.window }, (at) => ({ tool: "screenshot", args: windowArgs(at) }));
    if (!reply.ok || !reply.image) throw new Error(engineProblem(reply.error));
    const rows = await this.call({ tool: "list-windows", args: { app: command.app } });
    const window = rows.ok ? (rows.data as WindowRow[]).find((row) => (target.window ? row.id === target.window : isReadableWindow(row))) : undefined;
    const text = [`Screenshot of ${command.app}${window?.title ? ` "${window.title}"` : ""}.${pointHint(reply.image, window?.bounds)}`, others].filter(Boolean).join("\n\n");
    return { text, screenshot: { data: reply.image.data, mimeType: reply.image.mimeType } };
  }
}

const windowSized = (window: WindowRow): boolean => (window.bounds?.height ?? 0) >= WINDOW_HEIGHT;

/** A window that can be read now. The engine at times calls an app's hidden strips readable, so one must also be on screen or the size of a window. */
function isReadableWindow(window: WindowRow): boolean {
  return window.accessible !== false && (window.visible === true || windowSized(window));
}

/** A window that cannot be read now, with a title of its own and the size of one, as against the strips and layers an app keeps for itself. */
function isAwayWindow(window: WindowRow): boolean {
  return window.accessible === false && window.title !== window.app_name && Boolean(window.title.trim()) && windowSized(window);
}

function describeChanges(name: string, before: OutlineLine[], after: OutlineLine[], whole: string): string {
  const { added, removed } = changedLines(before, after);
  if (!added.length && !removed.length) return `Nothing changed in ${name}.`;
  if (added.length + removed.length > Math.max(MOST_CHANGES, after.length / 2)) return whole;
  const lines = [...added.map((line) => `+ ${renderLine({ ...line, depth: 0 })}`), ...removed.map((line) => `- ${line.key}`)];
  return `Changed in ${name}:\n${lines.join("\n")}`;
}

/** How a spot in the picture becomes screen coordinates for the point step, when the place of what it shows is known. */
function pointHint(image: { width?: number; height?: number }, bounds: WindowRow["bounds"]): string {
  if (!bounds || !image.width) return "";
  const scale = Math.round((bounds.width / image.width) * 1000) / 1000;
  return ` For the point step, a spot at picture x,y is screen x = ${bounds.x} + x × ${scale}, y = ${bounds.y} + y × ${scale}.`;
}
