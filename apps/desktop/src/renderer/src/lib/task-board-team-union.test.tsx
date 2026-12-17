import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { BoardColumn } from "@openorc/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "./client";
import { organizationContentGate } from "./organization-content-gate";
import { core } from "./rpc";
import { useBoardColumns, type BoardOwner } from "./task-board-source";
import { taskAccess } from "./test-fixtures/task-access";

vi.mock("./rpc", () => ({ core: { call: vi.fn(), onPush: () => () => {}, onReady: vi.fn() } }));
vi.mock("./space-navigation", () => ({ useSpaceNavigation: () => null, spaceNavigation: { getState: () => ({ inventory: [] }) } }));

type Kept = { revision: number; columns: BoardColumn[]; mayEdit: boolean };
type Save = { projectId: string; ifRevision: number; columns: { id?: string; name: string; stage: BoardColumn["stage"] }[] };
const projectIds = ["project-a", "project-b"];
const owner: BoardOwner = { place: "team-union", scope: { accountId: "account-a", spaceId: "org:studio" }, projectIds, names: new Map(projectIds.map((id) => [id, id])), runs: false };
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
const column = (projectId: string, name: string, stage: BoardColumn["stage"]): BoardColumn => ({ id: `${projectId}-build`, projectId, name, stage, job: null, nextColumnId: null, jobEnabled: true });
let boards: Map<string, Kept>;
let saves: Save[];
let answers: (() => void)[];

beforeEach(async () => {
  boards = new Map(projectIds.map((id) => [id, { revision: 1, columns: [column(id, "Build", "in_progress")], mayEdit: true }]));
  saves = [];
  answers = [];
  // The server keeps a save made from the board's revision, and answers one made from an older with the board as it is.
  vi.mocked(core.call).mockImplementation(async (method: string, input: unknown) => {
    if (method === "spaces.status" || method === "spaces.refresh") return taskAccess();
    if (method === "tasks.online.boards") return projectIds.map((projectId) => ({ projectId, ...boards.get(projectId)! }));
    if (method !== "tasks.online.saveBoard") throw new Error(`Unexpected board RPC: ${method}`);
    const save = input as Save;
    saves.push(save);
    await new Promise<void>((answer) => answers.push(answer));
    const kept = boards.get(save.projectId)!;
    if (save.ifRevision !== kept.revision) return { state: "conflict", ...kept };
    const next = { revision: kept.revision + 1, columns: save.columns.map((each) => column(save.projectId, each.name, each.stage)), mayEdit: true };
    boards.set(save.projectId, next);
    return { state: "saved", ...next };
  });
  await organizationContentGate.refresh();
});
afterEach(() => {
  cleanup();
  organizationContentGate.reset();
  queryClient.clear();
  vi.clearAllMocks();
});

/** Answers every save as it comes, until `done`. */
async function answerUntil(done: () => boolean) {
  await waitFor(() => {
    answers.splice(0).forEach((answer) => answer());
    expect(done()).toBe(true);
  });
}

it("keeps a rename and the stage picked straight after it on the board of all an organization's projects, in every project", async () => {
  const { result } = renderHook(() => useBoardColumns(owner), { wrapper });
  await waitFor(() => expect(result.current.editable).toBe(true));
  expect(result.current.slots).toMatchObject([{ id: "build", name: "Build", stage: "in_progress" }]);
  act(() => result.current.save([{ ...result.current.slots[0]!, name: "Building" }]));
  // The next change is made on the board as asked for, before any project's save is answered.
  expect(result.current.slots).toMatchObject([{ name: "Building", stage: "in_progress" }]);
  act(() => result.current.save([{ ...result.current.slots[0]!, stage: "review" }]));
  await answerUntil(() => saves.length > 0 && !result.current.saving && answers.length === 0);
  expect(result.current.notice).toBeNull();
  expect([...boards.values()].map((kept) => kept.columns.map((each) => [each.name, each.stage]))).toEqual([[["Building", "review"]], [["Building", "review"]]]);
  // No save was made from a revision the server had moved on from.
  expect(saves.map((save) => [save.projectId, save.ifRevision]).filter(([, from]) => from === 1)).toHaveLength(2);
  await waitFor(() => expect(result.current.slots).toMatchObject([{ name: "Building", stage: "review" }]));
});

it("stops at a project's board another person changed, says so, and shows the boards as they are", async () => {
  const { result } = renderHook(() => useBoardColumns(owner), { wrapper });
  await waitFor(() => expect(result.current.editable).toBe(true));
  boards.set("project-a", { revision: 2, columns: [column("project-a", "Build", "review")], mayEdit: true });
  act(() => result.current.save([{ ...result.current.slots[0]!, name: "Building" }]));
  await answerUntil(() => saves.length > 0 && !result.current.saving && answers.length === 0);
  expect(result.current.notice?.text).toMatch(/^A project's board changed while you were editing it/);
  expect(saves.map((save) => save.projectId)).toEqual(["project-a"]);
  await waitFor(() => expect(result.current.slots).toMatchObject([{ name: "Build" }]));
});
