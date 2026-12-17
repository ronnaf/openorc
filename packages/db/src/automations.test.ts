import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { automationTriesMigration, automations } from "./automations.js";
import { Db } from "./database.js";
import { projects } from "./repos.js";

function seeded() {
  const db = Db.memory();
  const project = projects.insert(db, { name: "App", rootPath: "/tmp/example-project", gitRemote: null, defaultBranch: "main", settings: {} });
  const automation = automations.insert(db, {
    projectId: project.id,
    name: "Watch the build",
    trigger: { kind: "check", what: "The build fails", command: "exit 3", everyMinutes: 1440 },
    actions: [{ kind: "agent", prompt: "Fix it.", choice: null }],
  });
  const watched = () => automations.watching(db).find((each) => each.id === automation.id);
  return { db, id: automation.id, watched };
}

describe("an automation's looks", () => {
  it("keeps when it last tried apart from when a look last worked", () => {
    const { db, id, watched } = seeded();
    expect(watched()).toMatchObject({ lookedAt: null, triedAt: null });
    automations.looked(db, id, "Its check did not run: boom");
    // Tried, so its interval counts from now; never looked, so its first good look still only notes what is there.
    expect(watched()).toMatchObject({ lookedAt: null, problem: "Its check did not run: boom" });
    expect(watched()!.triedAt).toEqual(expect.any(Number));
    automations.looked(db, id, null);
    const good = watched()!;
    expect(good).toMatchObject({ problem: null, lookedAt: good.triedAt });
    automations.looked(db, id, "Its check did not run: boom");
    expect(watched()).toMatchObject({ lookedAt: good.lookedAt, problem: "Its check did not run: boom" });
  });

  it("starts afresh when it is switched on again", () => {
    const { db, id, watched } = seeded();
    automations.looked(db, id, null);
    automations.setEnabled(db, id, false);
    automations.setEnabled(db, id, true);
    expect(watched()).toMatchObject({ lookedAt: null, triedAt: null });
  });

  it("drops its last problem when the person switches it off, and takes none while it is off", () => {
    const { db, id } = seeded();
    automations.looked(db, id, "Its check did not run: boom");
    automations.setEnabled(db, id, false);
    expect(automations.get(db, id)).toMatchObject({ enabled: false, problem: null });
    // A look that was still out when it was switched off reports to nobody.
    automations.looked(db, id, "Its check did not run: boom");
    expect(automations.get(db, id)).toMatchObject({ problem: null });
  });

  it("keeps why the app switched it off", () => {
    const { db, id } = seeded();
    automations.halt(db, id, "Switched off after acting 20 times in an hour.");
    expect(automations.get(db, id)).toMatchObject({ enabled: false, problem: "Switched off after acting 20 times in an hour." });
  });
});

describe("the migration that adds an automation's last try", () => {
  it("starts each automation's tries at its last look, and takes who a review posts as out of saved steps and waiting reviews", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`
      CREATE TABLE automations (id TEXT PRIMARY KEY, actions TEXT NOT NULL, looked_at INTEGER);
      CREATE TABLE pull_request_reviews (number INTEGER PRIMARY KEY, post_as TEXT CHECK(post_as IN ('you', 'app')));
      INSERT INTO pull_request_reviews VALUES (1, 'you'), (2, 'app'), (3, NULL);
    `);
    const steps = {
      asYou: [{ kind: "review", as: "you", choice: null }],
      mixed: [
        { kind: "task", stage: "backlog", columnId: null },
        { kind: "review", as: "app", choice: { agent: "claude", model: "claude-opus-5-5", effort: "high" } },
        { kind: "agent", prompt: 'Say who posts it, "as": "you".\nThen stop.', choice: null },
      ],
      none: [{ kind: "agent", prompt: 'A review "as" written.', choice: null }],
    };
    const insert = raw.prepare("INSERT INTO automations VALUES (?, ?, ?)");
    insert.run("asYou", JSON.stringify(steps.asYou), 5);
    insert.run("mixed", JSON.stringify(steps.mixed), null);
    insert.run("none", JSON.stringify(steps.none), 9);
    insert.run("broken", "not json", 9);

    automationTriesMigration(raw);

    const rows = raw.prepare("SELECT id, actions, looked_at, tried_at FROM automations ORDER BY id").all() as { id: string; actions: string; looked_at: number | null; tried_at: number | null }[];
    const kept = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(rows.map((row) => row.tried_at)).toEqual(rows.map((row) => row.looked_at));
    expect(JSON.parse(kept.asYou!.actions)).toEqual([{ kind: "review", choice: null }]);
    expect(JSON.parse(kept.mixed!.actions)).toEqual([steps.mixed[0], { kind: "review", choice: steps.mixed[1]!.choice }, steps.mixed[2]]);
    expect(kept.none!.actions).toBe(JSON.stringify(steps.none));
    expect(kept.broken!.actions).toBe("not json");
    expect(raw.prepare("SELECT post_as FROM pull_request_reviews ORDER BY number").all()).toEqual([{ post_as: "app" }, { post_as: "app" }, { post_as: null }]);
    raw.close();
  });
});
