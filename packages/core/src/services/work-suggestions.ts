import { projects, recentlyWorkedProjects, threads, workSuggestions, type Db, type SuggestedWork } from "@openorc/db";
import { WORKSPACE_ID, type AgentKind, type Project, type Thread, type WorkSuggestion } from "@openorc/protocol";
import type { Logger } from "../transport.js";
import { threadAccount } from "./claude-account-separation.js";
import type { Completion } from "./text-generation.js";
import { MOST_SUGGESTED, SUGGESTER, evidence, readSuggestions, suggestionPrompt, suggestionSchema } from "./work-suggestion-prompt.js";
import { ACTIVE_MS, nothingRead, signatureOf, type ProjectSignals } from "./work-suggestion-signals.js";

/**
 * A project is left alone this long after a look, whatever the look came to. The dashboard asks every time it opens,
 * and a look reads GitHub and may run a model, so one that found nothing new or got no answer it could use counts too.
 */
const FRESH_MS = 12 * 60 * 60_000;
/** The projects a refresh of every project looks at: those worked in most recently. */
const PROJECTS_LOOKED_AT = 3;

interface Dependencies {
  db: Db;
  /** Where a project stands, as the Claude account may see it. */
  signals: (project: Project, account: string) => Promise<ProjectSignals>;
  complete: (request: { prompt: string; schema: object; system: string; agent: AgentKind; claudeAccountId?: string }) => Promise<Completion>;
  /** Whether the person switched background text off. No project is looked at while it is. */
  off: () => boolean;
  invalidate: (keys: string[]) => void;
  log: Logger;
  now?: () => number;
}

/** Two titles name the same work when only their case or outer spaces differ. */
const worded = (title: string) => title.trim().toLowerCase();

/**
 * The work worth starting next in each project, worked out by a model from what the app already knows and kept, so
 * the list is read without one. A project is looked at again only when its last look has gone stale, and thought
 * about again only when what the look reads has changed.
 */
export class WorkSuggestionService {
  /**
   * Each project's look while it runs, with the titles of the work the person started meanwhile: the look read the
   * project before they did, so its answer may offer that work again.
   */
  private readonly looking = new Map<string, { done: Promise<void>; started: Set<string> }>();
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * One project's suggestions, or with none named those of every project looked at in the last week, project by
   * project, the most recently worked out first. A project nobody looked at for longer stands on evidence that may be
   * gone, and shows its own again once it is looked at. Which of them a screen shows is the screen's to say.
   */
  list(projectId?: string): WorkSuggestion[] {
    const { db } = this.deps;
    const sets = projectId ? [workSuggestions.get(db, projectId)] : workSuggestions.listed(db, this.now() - ACTIVE_MS);
    return sets.flatMap((set) => set?.items.slice(0, MOST_SUGGESTED) ?? []);
  }

  /**
   * Looks again at one project, or with none named at the few worked in most recently. The promise ends when every look
   * has, and never rejects: a look that fails is logged and leaves what is kept as it was.
   */
  refresh(projectId?: string): Promise<void> {
    const ids = projectId ? [projectId] : recentlyWorkedProjects(this.deps.db, this.now() - ACTIVE_MS).slice(0, PROJECTS_LOOKED_AT);
    return Promise.all(ids.map((id) => this.look(id))).then(() => undefined);
  }

  /** Takes a suggestion off the list for good. Its title is kept as turned down, so its project is not offered it again. */
  dismiss(id: string): void {
    workSuggestions.dismiss(this.deps.db, id);
    this.deps.invalidate(["suggestions"]);
  }

  /** A thread started in a project with these words: a suggestion whose brief they hold was taken up, and leaves the list. */
  started(projectId: string, words: string): void {
    const taken = workSuggestions.takeUp(this.deps.db, projectId, words);
    if (taken.length === 0) return;
    for (const title of taken) this.looking.get(projectId)?.started.add(worded(title));
    this.deps.invalidate(["suggestions"]);
  }

  /** One look at a project at a time: asking again while one runs joins it. */
  private look(projectId: string): Promise<void> {
    const running = this.looking.get(projectId);
    if (running) return running.done;
    const done = this.lookAt(projectId)
      .catch((error: unknown) => this.deps.log.warn(`Suggestions for project ${projectId} were not worked out: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.looking.delete(projectId));
    this.looking.set(projectId, { done, started: new Set() });
    return done;
  }

  private async lookAt(projectId: string): Promise<void> {
    const { db } = this.deps;
    // Workspace is no project, and a project this Mac has no folder for is not in its list.
    const project = projectId === WORKSPACE_ID ? null : projects.get(db, projectId);
    const kept = workSuggestions.get(db, projectId);
    // With background text off no model would be asked, so GitHub and git are not read for a question nobody answers.
    if (!project || this.deps.off() || (kept && this.now() - kept.lookedAt < FRESH_MS)) return;
    // The project's most recently active conversation lends its agent and account, as it would to name itself.
    const [speaker] = threads.list(db, { projectId, filter: "all", orderBy: "activity", excludeSubagents: true, limit: 1 });
    if (!speaker) return;
    const signals = await this.deps.signals(project, threadAccount(speaker));
    const signature = signatureOf(signals);
    if (kept?.signature === signature) this.leave(projectId);
    else if (nothingRead(signals)) this.keep(projectId, signature, []);
    else await this.think({ project, speaker, signals, signature, turnedDown: workSuggestions.turnedDown(db, projectId) });
  }

  private async think(look: { project: Project; speaker: Thread; signals: ProjectSignals; signature: string; turnedDown: string[] }): Promise<void> {
    const { project, speaker } = look;
    const completion = await this.deps.complete({
      system: SUGGESTER,
      schema: suggestionSchema,
      prompt: suggestionPrompt({ project: project.name, today: new Date(this.now()).toISOString().slice(0, 10), evidence: evidence(look.signals), turnedDown: look.turnedDown }),
      agent: speaker.agent,
      ...(speaker.claudeAccountId ? { claudeAccountId: speaker.claudeAccountId } : {}),
    });
    // An agent that cannot be asked says nothing about the project, so the next ask tries again at once.
    if (completion.kind === "unavailable") return;
    const suggested = completion.kind === "answered" ? readSuggestions(completion.text, look.signals) : null;
    if (suggested) this.keep(project.id, look.signature, suggested);
    else this.leave(project.id);
  }

  /** Ends a look that leaves the project's set as it was: the same evidence, or no answer that could be used. */
  private leave(projectId: string): void {
    workSuggestions.looked(this.deps.db, projectId, this.now());
  }

  /** Keeps a project's new set in place of its old one, and has the list read again. */
  private keep(projectId: string, signature: string, suggested: SuggestedWork[]): void {
    const { db } = this.deps;
    // Read now, not before the model was asked: what the person turned down or started while it thought stays out as well.
    const taken = new Set([...workSuggestions.turnedDown(db, projectId).map(worded), ...(this.looking.get(projectId)?.started ?? [])]);
    const items = suggested.filter(({ title }) => {
      if (taken.has(worded(title))) return false;
      taken.add(worded(title));
      return true;
    });
    workSuggestions.replace(db, { projectId, generatedAt: this.now(), signature, items });
    this.deps.invalidate(["suggestions"]);
  }
}
