import { afterEach, expect, it } from "vitest";
import { Db } from "./database.js";
import { projects } from "./repos.js";
import { workSuggestions, type SuggestedWork } from "./work-suggestions.js";

const databases: Db[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = Db.memory();
  databases.push(db);
  const project = (name: string) => projects.insert(db, { name, rootPath: `/tmp/${name}`, gitRemote: null, defaultBranch: "main", settings: {} }).id;
  return { db, project };
}

const work = (title: string): SuggestedWork => ({
  title,
  reason: `Why ${title}.`,
  why: `The issue is open and nobody took it on. ${title} closes it.`,
  evidence: [
    { kind: "issue", label: "#4", title: "Send fails after a retry", detail: "bug", opens: { what: "page", url: "https://github.com/acme/app/issues/4" } },
    { kind: "lesson", label: null, title: "Retries need a fresh token", detail: "A reused token fails the second send", opens: null },
  ],
  prompt: `Do ${title}.`,
});
const titles = (db: Db, projectId: string) => workSuggestions.get(db, projectId)?.items.map((item) => item.title);

it("keeps a project's set with an id for each suggestion, and replaces it whole", () => {
  const { db, project } = fixture();
  const demo = project("demo");
  expect(workSuggestions.get(db, demo)).toBeNull();

  workSuggestions.replace(db, { projectId: demo, generatedAt: 100, signature: "first", items: [work("Fix the retry"), work("Add a test")] });

  const kept = workSuggestions.get(db, demo)!;
  expect(kept).toMatchObject({ projectId: demo, generatedAt: 100, lookedAt: 100, signature: "first" });
  expect(workSuggestions.turnedDown(db, demo)).toEqual([]);
  expect(kept.items).toEqual([
    { ...work("Fix the retry"), id: expect.any(String), projectId: demo, generatedAt: 100 },
    { ...work("Add a test"), id: expect.any(String), projectId: demo, generatedAt: 100 },
  ]);
  expect(new Set(kept.items.map((item) => item.id)).size).toBe(2);

  workSuggestions.replace(db, { projectId: demo, generatedAt: 200, signature: "second", items: [work("Write the guide")] });
  expect(workSuggestions.get(db, demo)).toMatchObject({ generatedAt: 200, lookedAt: 200, signature: "second", items: [{ title: "Write the guide", generatedAt: 200 }] });
});

it("remembers a look that left the set as it was, and gives a project with no set an empty one that stands on nothing", () => {
  const { db, project } = fixture();
  const [kept, bare, old] = [project("kept"), project("bare"), project("old")];
  workSuggestions.replace(db, { projectId: kept, generatedAt: 100, signature: "first", items: [work("Fix the retry")] });
  db.stmt("INSERT INTO work_suggestions (project_id, generated_at, signature, items, dismissed) VALUES (?, 100, 'first', ?, ?)").run(
    old,
    JSON.stringify([{ id: "kept-before", title: "Fix the retry" }]),
    JSON.stringify(["Add a dark icon"]),
  );

  for (const projectId of [kept, bare, old]) workSuggestions.looked(db, projectId, 400);

  expect(workSuggestions.get(db, kept)).toMatchObject({ generatedAt: 100, lookedAt: 400, signature: "first", items: [{ title: "Fix the retry", generatedAt: 100 }] });
  expect(workSuggestions.get(db, bare)).toMatchObject({ lookedAt: 400, signature: "", items: [] });
  expect(workSuggestions.get(db, old)).toMatchObject({ lookedAt: 400, signature: "", items: [] });
  expect(workSuggestions.turnedDown(db, old)).toEqual(["Add a dark icon"]);
});

it("takes out the suggestions a thread's first words hold the brief of, without turning them down", () => {
  const { db, project } = fixture();
  const [demo, other] = [project("demo"), project("other")];
  for (const projectId of [demo, other]) workSuggestions.replace(db, { projectId, generatedAt: 100, signature: "first", items: [work("Fix the retry"), work("Add a test")] });

  expect(workSuggestions.takeUp(db, demo, "Do fix the retry, in other words.")).toEqual([]);
  expect(workSuggestions.takeUp(db, demo, "Check the outbox first.\n\nDo Fix the retry.")).toEqual(["Fix the retry"]);

  expect(titles(db, demo)).toEqual(["Add a test"]);
  expect(titles(db, other)).toEqual(["Fix the retry", "Add a test"]);
  expect(workSuggestions.turnedDown(db, demo)).toEqual([]);
  expect(workSuggestions.takeUp(db, project("bare"), "Do Fix the retry.")).toEqual([]);
});

it("takes a dismissed suggestion out and keeps its title turned down through the sets that follow", () => {
  const { db, project } = fixture();
  const demo = project("demo");
  workSuggestions.replace(db, { projectId: demo, generatedAt: 100, signature: "first", items: [work("Fix the retry"), work("Add a test")] });
  const [retry] = workSuggestions.get(db, demo)!.items;

  expect(workSuggestions.dismiss(db, retry!.id)).toBe(true);
  expect(titles(db, demo)).toEqual(["Add a test"]);
  expect(workSuggestions.turnedDown(db, demo)).toEqual(["Fix the retry"]);
  expect(workSuggestions.dismiss(db, retry!.id)).toBe(false);

  workSuggestions.replace(db, { projectId: demo, generatedAt: 200, signature: "second", items: [work("Write the guide")] });
  expect(workSuggestions.get(db, demo)).toMatchObject({ signature: "second" });
  expect(workSuggestions.turnedDown(db, demo)).toEqual(["Fix the retry"]);
});

it("keeps only the newest titles turned down, each once", () => {
  const { db, project } = fixture();
  const demo = project("demo");
  for (let round = 0; round < 32; round += 1) {
    workSuggestions.replace(db, { projectId: demo, generatedAt: round, signature: String(round), items: [work(`Idea ${Math.min(round, 30)}`)] });
    workSuggestions.dismiss(db, workSuggestions.get(db, demo)!.items[0]!.id);
  }
  const dismissed = workSuggestions.turnedDown(db, demo);
  expect(dismissed).toHaveLength(30);
  expect(dismissed[0]).toBe("Idea 1");
  expect(dismissed.at(-1)).toBe("Idea 30");
});

it("lists the sets of the projects still on the list that were looked at since, the most recently worked out first, and drops a deleted project's", () => {
  const { db, project } = fixture();
  const [older, newer, removed] = [project("older"), project("newer"), project("removed")];
  workSuggestions.replace(db, { projectId: older, generatedAt: 100, signature: "a", items: [work("Older work")] });
  workSuggestions.replace(db, { projectId: newer, generatedAt: 300, signature: "b", items: [work("Newer work")] });
  workSuggestions.replace(db, { projectId: removed, generatedAt: 200, signature: "c", items: [work("Removed work")] });
  projects.setListed(db, removed, false);

  expect(workSuggestions.listed(db, 0).map((set) => set.projectId)).toEqual([newer, older]);
  expect(titles(db, removed)).toEqual(["Removed work"]);
  expect(workSuggestions.listed(db, 101).map((set) => set.projectId)).toEqual([newer]);
  workSuggestions.looked(db, older, 500);
  expect(workSuggestions.listed(db, 101).map((set) => set.projectId)).toEqual([newer, older]);

  db.stmt("DELETE FROM projects WHERE id = ?").run(older);
  expect(workSuggestions.get(db, older)).toBeNull();
});

it("reads a set an earlier build kept as no set at all, keeps what was turned down beside it, and takes a new set in its place", () => {
  const { db, project } = fixture();
  const [old, current] = [project("old"), project("current")];
  const earlier = [{ id: "kept-before", title: "Fix the retry", reason: "Why fix the retry.", proofs: ["#4"], prompt: "Do fix the retry." }];
  db.stmt("INSERT INTO work_suggestions (project_id, generated_at, signature, items, dismissed) VALUES (?, 100, 'first', ?, ?)").run(old, JSON.stringify(earlier), JSON.stringify(["Add a dark icon"]));
  workSuggestions.replace(db, { projectId: current, generatedAt: 50, signature: "a", items: [work("Add a test")] });

  expect(workSuggestions.get(db, old)).toBeNull();
  expect(workSuggestions.listed(db, 0).map((set) => set.projectId)).toEqual([current]);
  expect(workSuggestions.dismiss(db, "kept-before")).toBe(false);
  expect(workSuggestions.turnedDown(db, old)).toEqual(["Add a dark icon"]);

  workSuggestions.replace(db, { projectId: old, generatedAt: 200, signature: "second", items: [work("Fix the retry")] });
  expect(titles(db, old)).toEqual(["Fix the retry"]);
  expect(workSuggestions.turnedDown(db, old)).toEqual(["Add a dark icon"]);
});

it("reads a set as none when one of its suggestions cites something of no kind the app shows", () => {
  const { db, project } = fixture();
  const demo = project("demo");
  workSuggestions.replace(db, { projectId: demo, generatedAt: 100, signature: "first", items: [work("Fix the retry"), work("Add a test")] });
  const [first, second] = workSuggestions.get(db, demo)!.items.map(({ id, title, reason, why, evidence, prompt }) => ({ id, title, reason, why, evidence, prompt }));
  const unknown = { ...second!, evidence: [{ kind: "meeting", label: null, title: "Monday sync", detail: "", opens: null }] };
  db.stmt("UPDATE work_suggestions SET items = ? WHERE project_id = ?").run(JSON.stringify([first, unknown]), demo);

  expect(workSuggestions.get(db, demo)).toBeNull();
});
