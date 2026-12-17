import { commandWords, outputLines } from "./command-words.js";
import { hitTerms } from "./search-results.js";
import { looksUpTools, toolCallPresentation, type ToolIconName } from "./tool-presentation.js";
import { toolResult } from "./tool-result.js";
import type { Block } from "./transcript.js";
import { chipTitle, isRoutine, liveSectionLabel, reasoningSections, standsAlone, type LiveHeadline, type WorkPhase } from "./work-steps.js";
import type { WorkChip } from "./work-chips.js";
import { objectState, type CommandObject, type EditObject, type GitObject, type ImageObject, type ReadObject, type TestsObject, type ToolObject, type WorkObject } from "./work-objects.js";
import { objectOutcome, objectsTitle, superseded } from "./work-outcomes.js";

/**
 * A step's work as lines. Everything a step did is one line each: a mark, what was done and to what, and how it came
 * out. This is the reading both apps draw: which things share a line, what each line is called, and what stands at
 * its end. Each app only draws the line and what it opens to.
 */

type ToolBlock = Extract<Block, { kind: "tool" }>;
type Run = CommandObject | TestsObject;

/** One line of a step: a thing it did, and how many times in a row it did the same. */
export interface ActLine {
  object: WorkObject;
  times: number;
  /** Things done back to back that fold into this one line and open to each; empty for a line of one thing. */
  group: ActLine[];
}

/** The call a thing's line and screen read: its last one. */
export const lineCall = (object: WorkObject) => object.blocks.findLast((block): block is ToolBlock => block.kind === "tool");

/** A step's finished lines said as one sentence: "Edited 2 files, ran the tests, read 4 files". */
export interface StepSentence {
  /** What it did, then how many of its things the turn's end stopped: "Read index.ts, 2 stopped". */
  text: string;
  /** "2 tests failed", or "1 failed": its calls that failed and were not run again to success, as news of their own. */
  failed: string | null;
}

const lowerFirst = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
const OFTEN: Record<number, string> = { 1: "once", 2: "twice" };
const often = (n: number) => OFTEN[n] ?? `${n} times`;

/** Calls of a tool that each make a thing, counted as those things: "took 4 screenshots". */
const toolTallies: Record<string, [one: string, many: (n: number) => string]> = {
  Opened: ["opened a page", (n) => `opened ${n} pages`],
  "Took a screenshot": ["took a screenshot", (n) => `took ${n} screenshots`],
  "Took a device screenshot": ["took a device screenshot", (n) => `took ${n} device screenshots`],
  "Sent message": ["sent a message", (n) => `sent ${n} messages`],
  "Read thread": ["read a thread", (n) => `read ${n} threads`],
  Loaded: ["loaded tools", () => "loaded tools"],
  "Searched tools for": ["searched tools", (n) => `searched tools ${often(n)}`],
  "Used skill": ["used a skill", (n) => `used ${n} skills`],
  Remembered: ["saved a memory", (n) => `saved ${n} memories`],
  // Verbs that need their object on a line say what they did on their own here.
  "Read the changes to": ["read the pull request's changes", (n) => `read the changes to ${n} files`],
  "Commented on": ["commented on the pull request", (n) => `left ${n} comments`],
  "Started thread": ["started a thread", (n) => `started ${n} threads`],
  "Started task": ["started a task", (n) => `started ${n} tasks`],
  "Created task": ["created a task", (n) => `created ${n} tasks`],
  "Checked task": ["checked a task", (n) => `checked ${n} tasks`],
  "Updated task": ["updated a task", (n) => `updated ${n} tasks`],
  Delegated: ["delegated a task", (n) => `delegated ${n} tasks`],
  Visualized: ["made a visualization", (n) => `made ${n} visualizations`],
};

function toolTally(section: string, n: number): string {
  const tally = toolTallies[section];
  if (tally) return n === 1 ? tally[0] : tally[1](n);
  return n === 1 ? lowerFirst(section) : `${lowerFirst(section)} ${often(n)}`;
}

/** What a step's Git work came to, in a few words: "opened #218", "committed and pushed main". */
function gitWords(git: Extract<WorkObject, { kind: "git" }>): string | null {
  if (git.state === "failed") return null;
  if (git.pullRequest?.number) return `opened #${git.pullRequest.number}`;
  const commits = git.commits.length;
  const pushed = git.push?.state === "done" ? `pushed ${git.branch ?? "the branch"}` : null;
  if (!commits) return pushed;
  const committed = commits === 1 ? "committed" : `made ${commits} commits`;
  return pushed ? `${committed} and ${pushed}` : committed;
}

/** A count keeps the word it counts on its line: "read 28 files" wraps before the number, never after it. */
const counted = (text: string) => text.replace(/(\d) (?=\S)/g, "$1\u00a0");

/** A count of things said in words, or nothing where there were none: "ran the tests", "ran the tests twice". */
const tallied = (n: number, one: string, many: (n: number) => string): string[] => (n ? [n === 1 ? one : many(n)] : []);

/** The rows of what was read or viewed without failing, each once. */
const rowsOnce = (things: (ReadObject | ImageObject)[]) => [...new Map(things.flatMap((thing) => (thing.state === "failed" ? [] : thing.rows.map((row) => [row.key, row] as const)))).values()];

/** The files a step changed, each once: the one by its name, more by their count. A file is written when any of its edits made it. */
function editsSaid(all: EditObject[]): string[] {
  const files = new Map<string, { label: string; created: boolean }>();
  for (const edit of all) {
    if (edit.state === "failed") continue;
    const key = edit.chip.path ?? edit.id;
    files.set(key, { label: edit.chip.path ? edit.chip.label : "a file", created: edit.created || (files.get(key)?.created ?? false) });
  }
  const edits = [...files.values()];
  if (edits.length === 1) return [`${edits[0]!.created ? "Wrote" : "Edited"} ${edits[0]!.label}`];
  return edits.length ? [`${edits.every((edit) => edit.created) ? "Wrote" : "Edited"} ${edits.length} files`] : [];
}

/** A step's Git work, each thing it came to said once. */
const gitSaid = (gits: GitObject[]) => [...new Set(gits.map(gitWords))].flatMap((words) => (words ? [words] : []));

/** A step's commands: the one in its own words where it has them, else their count. */
function commandsSaid(commands: CommandObject[]): string[] {
  const said = commands.length === 1 ? commands[0]!.chip.done : undefined;
  if (said?.length === 1) return [lowerFirst(said[0]!)];
  return tallied(commands.length, "ran a command", (n) => `ran ${n} commands`);
}

/** A step's tool calls, counted a tool at a time. */
function toolsSaid(calls: ToolObject[]): string[] {
  const tools = new Map<string, number>();
  for (const tool of calls) tools.set(tool.section, (tools.get(tool.section) ?? 0) + 1);
  return [...tools].map(([section, n]) => toolTally(section, n));
}

/** What a step read: its files, then the folders it listed. */
function readsSaid(reads: ReadObject[]): string[] {
  const rows = rowsOnce(reads);
  const files = rows.filter((row) => row.kind !== "folder");
  const folders = rows.filter((row) => row.kind === "folder");
  const said: string[] = [];
  if (files.length) said.push(files.length === 1 ? `read ${rowName(files[0]) ?? "a file"}` : `read ${files.length} files`);
  if (folders.length) said.push(folders.length === 1 ? `listed ${rowName(folders[0])}` : `listed ${folders.length} folders`);
  return said;
}

/** The pictures a step viewed: the one by its name, more by their count. */
function picturesSaid(images: ImageObject[]): string[] {
  const pictures = rowsOnce(images);
  if (pictures.length === 1) return [`viewed ${pictures[0]!.label}`];
  return pictures.length ? [`viewed ${pictures.length} images`] : [];
}

/**
 * What a step did, said in one sentence, what changed first and the looking around last: "Wrote fragment.html, ran
 * 3 commands, took 4 screenshots, read 9 files". It counts only what came to an end of its own: a thing still running
 * is left out, and the things the turn's end stopped are counted apart, as "2 stopped". Null when there is nothing
 * to say.
 */
export function stepSentence(objects: WorkObject[]): StepSentence | null {
  const ended = objects.filter((object) => object.state === "done" || object.state === "failed");
  const of = <K extends WorkObject["kind"]>(kind: K) => ended.filter((object): object is Extract<WorkObject, { kind: K }> => object.kind === kind);
  const parts = [
    ...editsSaid(of("edit")),
    ...gitSaid(of("git")),
    ...tallied(of("tests").length, "ran the tests", (n) => `ran the tests ${often(n)}`),
    ...commandsSaid(of("command")),
    ...toolsSaid(of("tool")),
    ...readsSaid(of("read")),
    ...picturesSaid(of("image")),
    ...tallied(of("search").length, "searched once", (n) => `searched ${often(n)}`),
    ...tallied(of("web").length, "searched the web", (n) => `searched the web ${often(n)}`),
    ...tallied(of("fetch").length, "read a page", (n) => `read ${n} pages`),
    ...tallied(objects.filter((object) => object.state === "stopped").length, "1 stopped", (n) => `${n} stopped`),
  ];
  if (!parts.length) return null;
  const text = parts.join(", ");
  // A failure the run reported counts though its command exited clean, as its line and the receipt count it.
  const failed = failedWords(objects.filter((object) => (object.state === "failed" || objectOutcome(object)?.failed) && !superseded(object, objects)));
  return { text: counted(`${text.charAt(0).toUpperCase()}${text.slice(1)}`), failed: failed && counted(failed) };
}

/** What failed, counted as its lines count it: the failed tests when only test runs failed, else the calls. */
function failedWords(failed: WorkObject[]): string | null {
  if (!failed.length) return null;
  const tests = failed.every((object) => object.kind === "tests") ? failed.reduce((sum, object) => sum + (object.kind === "tests" ? (object.run?.failed ?? 0) : 0), 0) : 0;
  if (tests) return tests === 1 ? "1 test failed" : `${tests} tests failed`;
  return `${failed.length} failed`;
}

/* ------------------------------------------------------------------ What a line is called */

/** The words a pattern looks for, without the marks that make it a pattern: `(open|close)` is open and close. Quotes go only when they wrap it whole. */
function plainTerms(term: string): string[] {
  return (
    term
      .replace(/^(["'])(.*)\1$/, "$2")
      .replace(/^\(|\)$/g, "")
      .split("|")
      // An escaped mark is that mark; an escaped letter is a class of the pattern and stays as written.
      .map((part) => part.replace(/\\([^A-Za-z0-9])/g, "$1").trim())
      .filter(Boolean)
  );
}

/** What a search looked for, first term first. */
const searchTerms = (chip: WorkChip) => hitTerms(chip).flatMap(plainTerms);

/** Words in quotes. Quotes inside them turn single, as quotes within quotes do: “view: ‘people’”. */
const quoted = (text: string) => `“${text.replace(/"([^"]*)"/g, "‘$1’").replace(/“([^”]*)”/g, "‘$1’")}”`;

/** A search by its first term as a quote: “onClose”. */
function searchWord(chip: WorkChip): string {
  return quoted(searchTerms(chip)[0] ?? chip.label);
}

/** A search by the terms it looked for, the first two named: “onClose”, “onOpen” and 2 more. */
function searched(chip: WorkChip): string {
  const terms = [...new Set(searchTerms(chip))];
  if (!terms.length) return searchWord(chip);
  const more = Math.max(0, terms.length - 2) + Number(/and (\d+) more/.exec(chip.label)?.[1] ?? 0);
  const named = terms.slice(0, 2).map(quoted).join(", ");
  return more ? `${named} and ${more} more` : named;
}

/** A picture the reader sent is kept under a generated name, which says nothing. */
const SENT_IMAGE = /attachments\/[0-9a-f-]{36}\.(png|jpe?g|gif|webp)$/i;
/** An uploaded copy kept under a generated id, its own name after it: it goes by that name. */
const KEPT_COPY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(.+)$/i;
/** A folder named by dots says where it is in words. */
const DOTS: Record<string, string> = { ".": "the working folder", "..": "the parent folder" };
function rowName(row: WorkChip | undefined): string | undefined {
  if (!row) return undefined;
  if (row.path && SENT_IMAGE.test(row.path)) return "your image";
  if (row.kind === "folder" && DOTS[row.label]) return DOTS[row.label];
  return KEPT_COPY.exec(row.label)?.[1] ?? row.label;
}

/** Things by their first two names: "a.ts, b.ts and 3 more"; `none` until one is named. */
function rowsName(rows: WorkChip[], none: string): string {
  if (!rows.length) return none;
  const [first, second, ...rest] = rows;
  const named = [rowName(first), rowName(second)].filter(Boolean).join(", ");
  return rest.length ? `${named} and ${rest.length} more` : named;
}

/** A tool's call by its name and what it was asked: explore “who calls describe”. One that has not said yet has no name of its own. */
function toolName({ chip, section, named }: Extract<WorkObject, { kind: "tool" }>): string {
  // One of OpenOrc's own tools names what it was about once its answer says: the thread it read.
  if (named) return named;
  if (chip.label === section) return "";
  const asked = chip.title.split(" · ")[1];
  return asked ? `${chip.label} ${quoted(asked)}` : chip.label;
}

/** Plain words for what ran, as it happens and then as done: "Running the build", "Ran the build". The agent's own words stay as written. */
const ranName = ({ chip, state }: Run) => (state === "running" ? (chip.live ?? chip.label) : chipTitle(chip));

/** A command by what it was for. One still being written has no text yet: the line says so, and reads as a command once it is done. */
function commandName(command: CommandObject): string {
  if (command.chip.kind === "tool") return command.state === "running" ? "Writing a command" : "Command";
  return command.chip.kind === "command" ? commandWords(command.chip.label).command : ranName(command);
}

/** What the line calls the thing: the file, what was searched for, what a command was for. */
function actName(object: WorkObject): string {
  switch (object.kind) {
    case "read":
      return rowsName(object.rows, "a file");
    case "image":
      return rowsName(object.rows, "an image");
    case "search":
      return searched(object.chip);
    case "web":
      return quoted(object.chip.label);
    case "git":
      return object.pullRequest?.number ? `#${object.pullRequest.number}` : (object.branch ?? "the branch");
    case "command":
      return commandName(object);
    case "tests":
      return ranName(object);
    case "edit":
      return object.chip.path ? object.chip.label : "a file";
    case "tool":
      return toolName(object);
    default:
      return object.chip.label;
  }
}

/** What was done to each kind of object, as its finished verb. */
const doneVerbs: { [K in WorkObject["kind"]]: (object: Extract<WorkObject, { kind: K }>) => string } = {
  git: (git) => {
    if (git.pullRequest) return git.pullRequest.state === "running" ? "Opening" : "Opened";
    if (git.push) return git.push.state === "running" ? "Pushing" : "Pushed";
    return "Committed";
  },
  tests: (tests) => (tests.state === "running" ? "Testing" : "Tested"),
  edit: (edit) => (edit.created ? "Wrote" : "Edited"),
  // A read that has only begun names nothing yet, and is a read until it says otherwise.
  read: (read) => (read.rows.length > 0 && read.rows.every((row) => row.kind === "folder") ? "Listed" : "Read"),
  search: () => "Searched",
  web: () => "Searched",
  fetch: () => "Read",
  command: () => "Ran",
  // "Used Mobbin" reads as whose tool it is, Mobbin; "Used skill" is already what was done.
  tool: (tool) => tool.section.replace(/^Used (?=[A-Z])/, ""),
  image: () => "Viewed",
};

/** The verb for a thing: what was done to it, or what is being done while it runs. */
export function objectVerb(object: WorkObject): string {
  const verb = (doneVerbs[object.kind] as (object: WorkObject) => string)(object);
  return object.state === "running" ? liveSectionLabel(verb) : verb;
}

/* ------------------------------------------------------------------ Which things share a line */

const sum = (a: number | undefined, b: number | undefined) => (a ?? 0) + (b ?? 0);

/** Two edits of one file as one: its sizes added up and the lines and changes of both. */
function editedAgain(known: Extract<WorkObject, { kind: "edit" }>, next: Extract<WorkObject, { kind: "edit" }>): WorkObject {
  const chip = { ...next.chip, added: sum(known.chip.added, next.chip.added), removed: sum(known.chip.removed, next.chip.removed) };
  return { ...next, id: known.id, chip, created: known.created, lines: [...known.lines, ...next.lines], changes: [...known.changes, ...next.changes], blocks: [...known.blocks, ...next.blocks] };
}

/**
 * A call still running is one line, its command. What it searches and reads on the way is told once it is done:
 * until then those would be lines with nothing to show but a spinner each.
 */
function underWay(objects: WorkObject[]): WorkObject[] {
  const calls = new Map<string, WorkObject[]>();
  for (const object of objects) {
    const call = object.state === "running" ? lineCall(object) : undefined;
    if (call) calls.set(call.id, [...(calls.get(call.id) ?? []), object]);
  }
  const dropped = new Set<WorkObject>();
  for (const parts of calls.values()) {
    const kept = parts.find((part) => part.kind === "command" || part.kind === "tests") ?? parts[0]!;
    for (const part of parts) if (part !== kept) dropped.add(part);
  }
  return dropped.size ? objects.filter((object) => !dropped.has(object)) : objects;
}

/** Whether a line belongs with the one before it: a search after a search, or one tool called again to the same words. */
function foldsInto(last: ActLine | undefined, { object }: ActLine): boolean {
  if (!last || last.object.kind !== object.kind) return false;
  if (object.kind === "search") return true;
  return object.kind === "tool" && objectVerb(last.object) === objectVerb(object) && actName(last.object) === actName(object);
}

/** Searches done back to back are one line, which opens to each of them; so are calls of one tool that read the same. */
function folded(lines: ActLine[]): ActLine[] {
  const out: ActLine[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (last && foldsInto(last, line)) out[out.length - 1] = { ...last, group: [...(last.group.length ? last.group : [last]), line] };
    else out.push(line);
  }
  return out;
}

/**
 * A step's things as lines. Things done back to back that would read as the same line are one: a search run again
 * shows its latest run, and a file edited three times shows the three as one change.
 */
export function actLines(objects: WorkObject[]): ActLine[] {
  const lines: ActLine[] = [];
  for (const object of underWay(objects)) {
    const last = lines[lines.length - 1];
    // A run that failed and its retry are two lines: each keeps its place in time.
    // A tool's calls each keep what they were asked and gave back, so they fold into a line that opens to them all.
    const merges = object.kind !== "read" && object.kind !== "git" && object.kind !== "tool" && object.kind !== "image";
    const same = merges && last && last.object.kind === object.kind && last.object.state === object.state && actName(last.object) === actName(object);
    if (!same) lines.push({ object, times: 1, group: [] });
    else if (last.object.kind === "edit" && object.kind === "edit") lines[lines.length - 1] = { object: editedAgain(last.object, object), times: last.times + 1, group: [] };
    else lines[lines.length - 1] = { object: { ...object, id: last.object.id }, times: last.times + 1, group: [] };
  }
  return folded(lines);
}

/** A folded line's searches by their first terms: “brain”, “cloud” and 9 more. A tool's calls read alike, so as any one of them. */
function groupName(group: ActLine[]): string {
  if (group[0]?.object.kind !== "search") return group[0] ? actName(group[0].object) : "";
  // Two searches for one word read as that word once.
  const [first, second, ...rest] = [...new Set(group.map(({ object }) => (object.kind === "search" ? searchWord(object.chip) : "")))];
  if (!second) return first ?? "";
  return rest.length ? `${first}, ${second} and ${rest.length} more` : `${first}, ${second}`;
}

/* ------------------------------------------------------------------ What a line says */

/** Where a line stands: a folded line is as far along as its newest. */
export const lineState = ({ object, group }: ActLine) => (group.length ? group[group.length - 1]!.object.state : object.state);

/** A command or test run named in the agent's words, or by plain words for what it ran, brings its own verb. */
const worded = (object: WorkObject) => (object.kind === "command" || object.kind === "tests") && object.chip.kind !== "command";

/**
 * The verbs agents start a command's description with ("Run the tests"), as a line says them: done once the command
 * ran, under way while it runs. A description that starts with any other word keeps it as written.
 */
const SAID: Record<string, readonly [done: string, running: string]> = {
  add: ["added", "adding"],
  apply: ["applied", "applying"],
  build: ["built", "building"],
  bundle: ["bundled", "bundling"],
  capture: ["captured", "capturing"],
  check: ["checked", "checking"],
  clean: ["cleaned", "cleaning"],
  "clean up": ["cleaned up", "cleaning up"],
  commit: ["committed", "committing"],
  compare: ["compared", "comparing"],
  compile: ["compiled", "compiling"],
  confirm: ["confirmed", "confirming"],
  convert: ["converted", "converting"],
  copy: ["copied", "copying"],
  count: ["counted", "counting"],
  create: ["created", "creating"],
  debug: ["debugged", "debugging"],
  delete: ["deleted", "deleting"],
  deploy: ["deployed", "deploying"],
  diagnose: ["diagnosed", "diagnosing"],
  document: ["documented", "documenting"],
  download: ["downloaded", "downloading"],
  edit: ["edited", "editing"],
  explore: ["explored", "exploring"],
  extract: ["extracted", "extracting"],
  fetch: ["fetched", "fetching"],
  find: ["found", "finding"],
  fix: ["fixed", "fixing"],
  format: ["formatted", "formatting"],
  generate: ["generated", "generating"],
  get: ["got", "getting"],
  give: ["gave", "giving"],
  inspect: ["inspected", "inspecting"],
  install: ["installed", "installing"],
  kill: ["killed", "killing"],
  launch: ["launched", "launching"],
  lint: ["linted", "linting"],
  list: ["listed", "listing"],
  locate: ["located", "locating"],
  look: ["looked", "looking"],
  "look up": ["looked up", "looking up"],
  make: ["made", "making"],
  measure: ["measured", "measuring"],
  merge: ["merged", "merging"],
  move: ["moved", "moving"],
  narrow: ["narrowed", "narrowing"],
  open: ["opened", "opening"],
  outline: ["outlined", "outlining"],
  patch: ["patched", "patching"],
  plan: ["planned", "planning"],
  print: ["printed", "printing"],
  probe: ["probed", "probing"],
  profile: ["profiled", "profiling"],
  publish: ["published", "publishing"],
  pull: ["pulled", "pulling"],
  push: ["pushed", "pushing"],
  query: ["queried", "querying"],
  read: ["read", "reading"],
  rebase: ["rebased", "rebasing"],
  rebuild: ["rebuilt", "rebuilding"],
  record: ["recorded", "recording"],
  reload: ["reloaded", "reloading"],
  remove: ["removed", "removing"],
  rename: ["renamed", "renaming"],
  render: ["rendered", "rendering"],
  replace: ["replaced", "replacing"],
  reproduce: ["reproduced", "reproducing"],
  rerun: ["reran", "rerunning"],
  reset: ["reset", "resetting"],
  resolve: ["resolved", "resolving"],
  restart: ["restarted", "restarting"],
  restore: ["restored", "restoring"],
  retry: ["retried", "retrying"],
  return: ["returned", "returning"],
  review: ["reviewed", "reviewing"],
  run: ["ran", "running"],
  save: ["saved", "saving"],
  scan: ["scanned", "scanning"],
  search: ["searched", "searching"],
  see: ["saw", "seeing"],
  send: ["sent", "sending"],
  serve: ["served", "serving"],
  set: ["set", "setting"],
  "set up": ["set up", "setting up"],
  share: ["shared", "sharing"],
  show: ["showed", "showing"],
  "sign in": ["signed in", "signing in"],
  "smoke test": ["smoke tested", "smoke testing"],
  sort: ["sorted", "sorting"],
  "spin up": ["spun up", "spinning up"],
  split: ["split", "splitting"],
  stage: ["staged", "staging"],
  start: ["started", "starting"],
  stop: ["stopped", "stopping"],
  switch: ["switched", "switching"],
  sync: ["synced", "syncing"],
  take: ["took", "taking"],
  test: ["tested", "testing"],
  tidy: ["tidied", "tidying"],
  trace: ["traced", "tracing"],
  trim: ["trimmed", "trimming"],
  "type check": ["type checked", "type checking"],
  typecheck: ["typechecked", "typechecking"],
  update: ["updated", "updating"],
  upload: ["uploaded", "uploading"],
  validate: ["validated", "validating"],
  verify: ["verified", "verifying"],
  view: ["viewed", "viewing"],
  wait: ["waited", "waiting"],
  watch: ["watched", "watching"],
  wire: ["wired", "wiring"],
  write: ["wrote", "writing"],
};

/** A description's leading verb in the line's tense, its first letter as the agent wrote it. */
function inTense(lead: string, running: boolean): string {
  const forms = SAID[lead.toLowerCase()];
  if (!forms) return lead;
  const word = forms[running ? 1 : 0];
  return lead.charAt(0) === lead.charAt(0).toUpperCase() ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word;
}

/**
 * A second verb the agent joined on with "and", "then" or a comma, known by what follows it: the thing it acts on, or
 * the word that says where or how, as in "and scan for long dashes".
 */
const JOINED = /(\s+(?:and|then)\s+|,\s+(?:and\s+|then\s+)?)(\S+)(?=\s+(?:the|a|an|all|its|their|each|every|existing|any|new|for|to|with|in|on|at|from|into|up|out|over|through)\b)/gi;

/** A verb joined straight onto the leading one, before anything either acts on: "and delete" in "Rename and delete files". */
const CHAINED = /^((?:and|then)\s+)(\S+)/i;

/** A bare word after a comma: what stands before the last item of a list of single words, as in "size, format, lint and typecheck". */
const LISTED = /,\s+\S+$/;

/**
 * Words after a known leading verb, with any verb joined on in the same tense, so "and list existing steps" reads
 * "and listed existing steps". The word that closes a list of single words is one more of its things, and stays.
 */
function joinedInTense(words: string, running: boolean): string {
  const chained = words.replace(CHAINED, (_, join: string, verb: string) => `${join}${inTense(verb, running)}`);
  return chained.replace(JOINED, (joined: string, join: string, verb: string, at: number) => (LISTED.test(chained.slice(0, at)) ? joined : `${join}${inTense(verb, running)}`));
}

/** A line's words: the quiet verb and the thing in ink. `code`: a command shown as written. */
export interface LineWords {
  verb: string | null;
  name: string;
  code: boolean;
}

export function lineWords({ object, group }: ActLine): LineWords {
  const verb = objectVerb(object);
  const said = `${verb.charAt(0).toUpperCase()}${verb.slice(1)}`;
  const name = group.length ? groupName(group) : actName(object);
  const code = object.kind === "command" && object.chip.kind === "command";
  if (!worded(object)) {
    if (name) return { verb: said, name, code };
    // A call whose words hold its own object ("Read the page", "Took a screenshot") keeps its first word as quiet as
    // every line's verb.
    const [, first, after] = /^(\S+)\s+(.+)$/s.exec(said) ?? [];
    return first && after ? { verb: first, name: after, code } : { verb: null, name: said, code };
  }
  // Words that already say what was done lead with their verb, which reads as quietly as every line's, in its tense.
  // A verb of two words the table knows, such as "Type check", leads whole.
  const twoWords = name.split(/\s+/, 2).join(" ").toLowerCase();
  const [, lead, rest] = (SAID[twoWords] ? /^(\S+\s+\S+)\s+(.+)$/s : /^(\S+)\s+(.+)$/s).exec(name) ?? [];
  if (!lead || !rest) return { verb: null, name: name || said, code };
  const running = object.state === "running";
  return { verb: inTense(lead, running), name: SAID[lead.toLowerCase()] ? joinedInTense(rest, running) : rest, code };
}

/** What a line's mark is of: a branch, a run, pictures, a tool by its own icon, a file or search by its chip, or a file not yet named. */
export type LineMark = { kind: "git" } | { kind: "run" } | { kind: "image" } | { kind: "tool"; icon: ToolIconName } | { kind: "chip"; chip: WorkChip } | { kind: "unnamed" };

export function lineMark(object: WorkObject): LineMark {
  if (object.kind === "git") return { kind: "git" };
  // A command is a command from its first moment, before its text says so.
  if (object.kind === "command" || object.kind === "tests") return { kind: "run" };
  if (object.kind === "image") return { kind: "image" };
  if (object.kind === "tool") {
    // A tool takes the mark of what it does: a message, a page, a lookup.
    const call = lineCall(object);
    return { kind: "tool", icon: call ? toolCallPresentation(call.name, call.input).icon : "Hammer" };
  }
  if (object.kind !== "read") return { kind: "chip", chip: object.chip };
  // A read that has only begun names no file yet.
  const [row] = object.rows;
  return row ? { kind: "chip", chip: row } : { kind: "unnamed" };
}

type Look = Extract<WorkObject, { kind: "read" | "search" | "web" }>;

/** How many a search found, in what it printed: matching lines, or files when it listed them. */
export function foundCount(count: number, listed: boolean): string {
  if (count === 0) return "No matches";
  const thing = listed ? "file" : "match";
  return count === 1 ? `1 ${thing}` : `${count} ${thing}${listed ? "s" : "es"}`;
}

/** What looking came to, in words: the lines of one file read, what a search found, how many pages the web gave. */
function found(look: Look): string | null {
  if (look.kind === "search") {
    const listed = look.hits.every((hit) => hit.line === null);
    return look.matches === null ? null : foundCount(look.matches, listed);
  }
  if (look.kind === "read") return look.rows.length === 1 ? (look.rows[0]!.note ?? null) : null;
  if (!look.links.length) return null;
  return look.links.length === 1 ? "1 result" : `${look.links.length} results`;
}

/** "Running for 90s": how long a command under way says it has been going, when it does. */
function runningFor(object: WorkObject): string | null {
  if (object.kind !== "command" && object.kind !== "tests") return null;
  const progress = lineCall(object)?.progress;
  return progress && /^Running for /.test(progress) ? progress.replace(/^Running for /, "") : null;
}

/**
 * How a line came out, at its end: still going (and for how long, when it says), an edit's size, or a few words such
 * as what a search found or a run came to. Null for a line with nothing to add.
 */
export type LineResult = { kind: "running"; since: string | null } | { kind: "edit"; created: boolean; added: number; removed: number } | { kind: "words"; text: string; bad: boolean } | null;

const SAYS_HOW_IT_FAILED = new Set<WorkObject["kind"]>(["tests", "git"]);

function objectResult(object: WorkObject): LineResult {
  if (object.state === "running") return { kind: "running", since: runningFor(object) };
  // The line already names what failed. A test run's end says how many, and a branch's what was refused.
  if (object.state === "failed" && !SAYS_HOW_IT_FAILED.has(object.kind)) return { kind: "words", text: "Failed", bad: true };
  // What the turn's end stopped says so, whatever it had come to by then; failures it printed first stay news.
  if (object.state === "stopped") {
    const outcome = objectOutcome(object);
    return outcome?.failed ? { kind: "words", text: outcome.text, bad: true } : { kind: "words", text: "Stopped", bad: false };
  }
  if (object.kind === "edit") return { kind: "edit", created: object.created, added: object.chip.added ?? 0, removed: object.chip.removed ?? 0 };
  if (object.kind === "read" || object.kind === "search" || object.kind === "web") {
    const words = found(object);
    return words ? { kind: "words", text: words, bad: false } : null;
  }
  const outcome = objectOutcome(object);
  if (!outcome) return null;
  return { kind: "words", text: object.kind === "git" ? unsaid(outcome.text, object) : outcome.text, bad: outcome.failed };
}

/** A Git outcome without the verb its line already leads with: "Committed main" ends on the commit, not on "Committed" again. */
function unsaid(outcome: string, git: Extract<WorkObject, { kind: "git" }>): string {
  const verb = `${doneVerbs.git(git)} `;
  return outcome.startsWith(verb) ? outcome.slice(verb.length) : outcome;
}

/** A line's end: how many times it did the same, when more than once, and how it came out. A folded line says how many it holds. */
export function lineEnd(line: ActLine): { times: string | null; result: LineResult } {
  const { object, times, group } = line;
  const repeated = times > 1 && object.kind !== "edit" ? `${times} times` : null;
  if (!group.length) return { times: repeated, result: objectResult(object) };
  if (lineState(line) === "running") return { times: repeated, result: { kind: "running", since: null } };
  // A failure among them is said on the line that folds them, so it is found without opening each.
  const failed = group.filter((member) => member.object.state === "failed").length;
  if (failed) return { times: repeated, result: { kind: "words", text: failed === group.length ? `${failed} failed` : `${failed} of ${group.length} failed`, bad: true } };
  return { times: repeated, result: { kind: "words", text: `${group.length} ${object.kind === "search" ? "searches" : "times"}`, bad: false } };
}

/* ------------------------------------------------------------------ What a line opens to */

/** What a run has printed so far, or the last lines kept for it. How long it has run is its line's to say, not its screen's. */
export function printedBy(object: WorkObject, call: ToolBlock): string {
  const result = call.output === undefined || call.output === null ? "" : toolResult(call.output).text;
  return result || (object.kind === "command" ? object.tail.join("\n") : "");
}

/** Whether a failure line names a file: its name standing alone or at the end of a path. */
const names = (line: string, file: string) => new RegExp(`(?:^|[\\s/'"\`])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s:'"\`,])`).test(line);

/**
 * The rows of a read that failed, by key: each whose call failed and whose file that call's failure lines name. A
 * failure that names none of its call's rows is all of theirs.
 */
export function failedRows(read: ReadObject): Set<string> {
  const failed = new Set<string>();
  for (const block of read.blocks) {
    if (block.kind !== "tool" || objectState(block) !== "failed") continue;
    const rows = read.rows.filter((row) => row.blocks.includes(block));
    const said = outputLines(printedBy(read, block), Infinity).lines.flatMap((line) => (line.tone === "bad" ? [line.text] : []));
    const named = rows.filter((row) => said.some((line) => names(line, row.label)));
    for (const row of named.length ? named : rows) failed.add(row.key);
  }
  return failed;
}

/** Whether a run has anything to draw yet: the command it was given, or something it printed. */
function ran(object: Run): boolean {
  const call = lineCall(object);
  if (!call) return false;
  return Boolean(toolCallPresentation(call.name, call.input).object.trim() || printedBy(object, call).trim());
}

/**
 * Whether the thing shows itself while it is the newest: what a run prints and what an edit changes move as they
 * happen. A search, a read or a page is said by its line, and opens when asked.
 */
export const showsLive = (object: WorkObject): boolean => object.kind === "command" || object.kind === "tests" || object.kind === "edit";

/** Whether the thing has something to show when its line is opened. */
export function lineOpens(object: WorkObject): boolean {
  switch (object.kind) {
    case "read":
      return object.rows.length > 1 || object.state === "failed";
    case "search":
      return object.hits.length > 0;
    case "edit":
      return object.lines.length > 0;
    case "web":
      return object.links.length > 0;
    case "fetch":
      return Boolean(object.excerpt);
    case "image":
      return object.rows.some((row) => row.path);
    case "command":
      return ran(object);
    case "tests":
      return object.run !== null || ran(object);
    case "tool":
      return !object.blocks.some((block) => block.kind === "tool" && looksUpTools(block.name));
    default:
      return true;
  }
}

/** The file a line is about when it read just the one, which the line is then the way to. */
export function lineFile(object: WorkObject): WorkChip | null {
  if (object.kind !== "read" || object.state === "failed" || object.rows.length !== 1) return null;
  const [row] = object.rows;
  return row!.kind === "file" && row!.path ? row! : null;
}

/* ------------------------------------------------------------------ A step */

/** A step's name. One named after its calls takes its Git work's words when those say it better. */
export const stepTitle = (phase: WorkPhase, objects: WorkObject[]): string => (phase.origin === "summary" ? objectsTitle(objects) : null) ?? phase.title;

/** A step's lines. A milestone that draws as itself, such as a card or a picture, keeps its own row; any other is a line in its place. */
export function stepLines(phase: WorkPhase, objects: WorkObject[]): ActLine[] {
  return actLines(objects.filter((object) => !object.blocks.every((block) => phase.extras.includes(block) && standsAlone(block))));
}

/** A running step's lines once the earlier ones rolled up: those behind the sentence of what they did, and those kept in view. */
export interface RolledLines {
  lines: ActLine[];
  kept: ActLine[];
  sentence: StepSentence;
}

/**
 * A running step's earlier lines, folded behind one sentence of what they did so the newest `kept` stay in view. A
 * line still running stays in view too, since the sentence says what is over, and so does one of `held`, the ids of
 * lines the reader has open or is on. `objects` are the step's things in the order they happened, which the sentence
 * counts from: a line can stand for several. Null while the step has too few lines to fold.
 */
export function rolledLines(lines: ActLine[], objects: WorkObject[], kept: number, held: ReadonlySet<string> = new Set()): RolledLines | null {
  const earlier = lines.slice(0, Math.max(0, lines.length - kept));
  const rolled = earlier.filter((line) => lineState(line) !== "running" && !held.has(line.object.id));
  if (rolled.length < 2) return null;
  // A line keeps the id of the first thing it stands for, so its things run from there to the next line's first.
  const starts = lines.map((line) => objects.findIndex((object) => object.id === line.object.id));
  if (starts.includes(-1)) return null;
  const sentence = stepSentence(rolled.flatMap((line) => objects.slice(starts[lines.indexOf(line)], starts[lines.indexOf(line) + 1])));
  return sentence ? { lines: rolled, kept: lines.filter((line) => !rolled.includes(line)), sentence } : null;
}

/**
 * What a step shows beside its lines, as rows of their own: its activities with nothing to list, apart from the
 * routine ones, or all it holds when it did nothing to line up; then the milestones that draw as themselves.
 */
export function stepRows(phase: WorkPhase, objects: WorkObject[]): { rows: Block[]; alone: Block[] } {
  const quiet = phase.sections.flatMap((group) => (group.chips.length ? [] : group.blocks.filter((block) => block.kind === "activity" && !isRoutine(block))));
  return { rows: objects.length ? quiet : phase.sections.flatMap((group) => group.blocks), alone: phase.extras.filter(standsAlone) };
}

/**
 * What fills a wait while a step runs, such as "Thinking". Nothing while one of its calls is under way: that call's
 * own line says it already, as the step's name does when the words are its own.
 */
export function stepWaiting(headline: LiveHeadline | null, title: string, objects: WorkObject[]): LiveHeadline | null {
  if (!headline || (headline.label === title && !headline.thought)) return null;
  return objects.some((object) => object.state === "running") ? null : headline;
}

/** A step's thoughts that have words: the ones the agent titled, the untitled ones in full, and how long they took together. */
export interface StepThoughts {
  titled: WorkPhase["thoughts"];
  texts: string[];
  took: number;
}

export function stepThoughts(phase: WorkPhase): StepThoughts {
  const blocks = phase.blocks.filter((block): block is Extract<Block, { kind: "thinking" }> => block.kind === "thinking");
  const texts = blocks.filter((block) => block.text.trim() && !reasoningSections(block.text).length).map((block) => block.text.trim());
  const took = blocks.reduce((total, block) => total + (block.endedAt === null ? 0 : block.endedAt - block.startedAt), 0);
  return { titled: phase.thoughts, texts, took };
}

/** The first thing a step thought, in its own words: a thought's title, or the opening sentence of one without. */
export function firstThought({ titled, texts }: StepThoughts): string {
  const said = titled[0]?.title ?? texts[0]?.split(/(?<=[.!?])\s+/)[0] ?? "";
  return said.replace(/\s+/g, " ").replace(/\.$/, "");
}
