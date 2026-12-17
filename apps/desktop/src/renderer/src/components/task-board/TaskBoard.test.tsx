import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { BoardColumn } from "@openorc/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/client";
import { organizationContentGate } from "../../lib/organization-content-gate";
import { core } from "../../lib/rpc";
import type { BoardOwner } from "../../lib/task-board-source";
import { onlineReference, onlineTask } from "../../lib/test-fixtures/online-task";
import { taskAccess } from "../../lib/test-fixtures/task-access";
import { TaskBoard } from "./TaskBoard";

vi.mock("../../lib/rpc", () => ({ core: { call: vi.fn(), onPush: () => () => {}, onReady: vi.fn() } }));
vi.mock("../../lib/space-navigation", () => ({ useSpaceNavigation: () => null, spaceNavigation: { getState: () => ({ inventory: [] }) } }));
vi.mock("../../lib/space-queries", () => ({ useSpaceProjects: () => ({ data: [] }) }));

const column = (id: string, name: string, stage: BoardColumn["stage"]): BoardColumn => ({ id, projectId: onlineReference.projectId, name, stage, job: null, nextColumnId: null, jobEnabled: true });
const owner: BoardOwner = { place: "online", scope: { accountId: onlineReference.accountId, spaceId: onlineReference.spaceId }, projectId: onlineReference.projectId, key: "local-a", runs: false };
const card = { kind: "online" as const, task: onlineTask({ status: "in_progress", columnId: "build" }), reference: onlineReference, project: undefined };
const pane = { id: "pane", opened: null, onOpen: () => {} };
let mayEdit = false;

beforeEach(async () => {
  vi.mocked(core.call).mockImplementation(async (method: string) => {
    if (method === "spaces.status" || method === "spaces.refresh") return taskAccess();
    if (method === "tasks.online.board") return { revision: 1, columns: [column("backlog", "Backlog", "backlog"), column("build", "Build", "in_progress")], mayEdit };
    throw new Error(`Unexpected board RPC: ${method}`);
  });
  await organizationContentGate.refresh();
});
afterEach(() => {
  cleanup();
  organizationContentGate.reset();
  queryClient.clear();
  vi.clearAllMocks();
});
const show = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <TaskBoard tasks={[card]} owner={owner} showProject={false} pane={pane} />
    </QueryClientProvider>,
  );

it("shows a shared board's columns with no way to change them to a person who may not, and its cards still move", async () => {
  show();
  await screen.findByRole("heading", { name: "Build" });
  expect(screen.queryByRole("button", { name: "Build settings" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add column" })).toBeNull();
  expect(screen.getByText(card.task.title).closest("article")?.getAttribute("draggable")).toBe("true");
});

it("offers an admin the column settings and Add column", async () => {
  mayEdit = true;
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add column" })).toBeTruthy());
  expect(screen.getByRole("button", { name: "Build settings" })).toBeTruthy();
});

it("keeps a rename and the stage picked straight after it on a shared board, with no word of the board having changed", async () => {
  mayEdit = true;
  let board = { revision: 1, columns: [column("backlog", "Backlog", "backlog"), column("build", "Build", "in_progress")], mayEdit };
  const saves: { ifRevision: number; columns: { name: string; stage: string }[] }[] = [];
  vi.mocked(core.call).mockImplementation(async (method: string, input: unknown) => {
    if (method === "spaces.status" || method === "spaces.refresh") return taskAccess();
    if (method === "tasks.online.board") return board;
    if (method !== "tasks.online.saveBoard") throw new Error(`Unexpected board RPC: ${method}`);
    const save = input as (typeof saves)[number];
    saves.push(save);
    // The server answers after the person's next press.
    await new Promise((answer) => setTimeout(answer, 20));
    if (save.ifRevision !== board.revision) return { state: "conflict", ...board };
    board = { revision: board.revision + 1, columns: save.columns.map((each, index) => ({ ...board.columns[index]!, name: each.name, stage: each.stage as BoardColumn["stage"] })), mayEdit };
    return { state: "saved", ...board };
  });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Build settings" }));
  const name = await screen.findByRole("textbox", { name: "Column name" });
  fireEvent.change(name, { target: { value: "Building" } });
  fireEvent.blur(name);
  fireEvent.click(screen.getByRole("radio", { name: "Needs you" }));
  await waitFor(() => expect(saves).toHaveLength(2));
  await screen.findByRole("heading", { name: "Building" });
  expect(saves.map((save) => [save.ifRevision, save.columns[1]])).toEqual([
    [1, expect.objectContaining({ name: "Building", stage: "in_progress" })],
    [2, expect.objectContaining({ name: "Building", stage: "review" })],
  ]);
  await waitFor(() => expect(board.columns[1]).toMatchObject({ name: "Building", stage: "review" }));
  expect(screen.queryByText(/This board changed while you were editing it/)).toBeNull();
});

/** A shared board of three columns whose save is answered only when the test lets it. */
function slowBoard() {
  mayEdit = true;
  const columns = [column("backlog", "Backlog", "backlog"), column("build", "Build", "in_progress"), column("done", "Done", "done")];
  const saves: { columns: { id?: string }[] }[] = [];
  vi.mocked(core.call).mockImplementation(async (method: string, input: unknown) => {
    if (method === "spaces.status" || method === "spaces.refresh") return taskAccess();
    if (method === "tasks.online.board") return { revision: 1, columns, mayEdit };
    if (method !== "tasks.online.saveBoard") throw new Error(`Unexpected board RPC: ${method}`);
    saves.push(input as (typeof saves)[number]);
    return new Promise(() => {});
  });
  return saves;
}
const headings = () => screen.getAllByRole("heading", { level: 2 }).map((each) => each.textContent);
/** Each column's heading with the column its settings button names, as the board draws them. */
const settingsByColumn = () => screen.getAllByRole("region").map((each) => [each.querySelector("h2")?.textContent, each.querySelector("button.task-board-column-more")?.getAttribute("aria-label")]);

it("draws a shared board without a column removed from it while the save is unanswered", async () => {
  const saves = slowBoard();
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Backlog settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Remove column" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(headings()).toEqual(["Build", "Done"]);
  expect(settingsByColumn()).toEqual([
    ["Build", "Build settings"],
    ["Done", "Done settings"],
  ]);
  expect(screen.getByText(card.task.title).closest("section")?.querySelector("h2")?.textContent).toBe("Build");
});

it("draws a shared board's columns in their new order, each with its own settings, while a move's save is unanswered", async () => {
  const saves = slowBoard();
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Backlog settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Move right" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]!.columns.map((each) => each.id)).toEqual(["build", "backlog", "done"]);
  expect(settingsByColumn()).toEqual([
    ["Build", "Build settings"],
    ["Backlog", "Backlog settings"],
    ["Done", "Done settings"],
  ]);
});
