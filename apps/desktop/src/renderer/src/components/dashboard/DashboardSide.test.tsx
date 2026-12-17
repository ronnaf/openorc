import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { WORKSPACE_ID, type LocalServer, type LocalThread, type OpenPull, type ProjectOpenPulls } from "@openorc/protocol";
import { PullsSection, ServersSection, ThreadsSection, usePullBrief } from "./DashboardSide";

const stop = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => ({ servers: [] as unknown[], threads: [] as unknown[], pulls: { data: undefined as unknown, error: null as Error | null } }));
/** What each of the Dashboard's reads answers; any other read has nothing yet. */
const answers = (): Record<string, object> => ({ "computer.load": { data: { servers: read.servers, threads: read.threads } }, "pulls.open": read.pulls });
vi.mock("../../lib/client", () => ({
  useRpc: (method: string) => answers()[method] ?? { data: undefined },
  useRpcMutation: () => ({ mutate: stop, isPending: false }),
}));
const openThread = vi.hoisted(() => vi.fn());
vi.mock("../../lib/router", async (original) => ({ ...(await original<typeof import("../../lib/router")>()), openThread }));
vi.mock("../../lib/space-queries", () => ({
  useInSpace: () => () => true,
  useSpaceProjects: () => ({ data: [{ id: "project-1", name: "studio" }] }),
  useSpaceThread: (id: string) => ({ data: id === "thread-1" ? { id, title: "Fix the nav" } : null, knownTitle: undefined }),
}));

const server = (pid: number, port: number, name: string): LocalServer => ({
  pid,
  port,
  name,
  command: `${name} --port ${port}`,
  startedAt: 1,
  memoryBytes: 64 * 1_048_576,
  cpuPercent: 2,
  projectId: "project-1",
  threadId: null,
});
const pull = (number: number): OpenPull => ({
  number,
  title: `Pull ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  isDraft: false,
  updatedAt: number,
  reviewDecision: null,
  yours: true,
  askedOfYou: false,
  checks: [],
  mergeable: true,
});
const open = (...numbers: number[]): ProjectOpenPulls[] => [{ projectId: "project-1", repository: "github.com/acme/app", total: numbers.length, pulls: numbers.map(pull) }];

/** The Pull requests list as the Dashboard draws it from its read. */
function Pulls() {
  const pulls = usePullBrief(null);
  return <PullsSection projectId={null} listed={pulls.listed} open={pulls.open} failure={pulls.failure} />;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Object.assign(read, { servers: [], threads: [], pulls: { data: undefined, error: null } });
});

test("every project's list says whose each server is, and names the thread whose worktree holds one", () => {
  read.servers = [server(4242, 3000, "Vite"), { ...server(5151, 4000, "Next.js"), threadId: "thread-1" }, { ...server(6161, 5173, "main"), threadId: "gone" }];
  const { container } = render(<ServersSection projectId={null} />);
  expect([...container.querySelectorAll(".dash-place")].map((place) => place.textContent)).toEqual(["studio", "studioFix the nav", "studio"]);
  fireEvent.click(screen.getByRole("button", { name: "Fix the nav" }));
  expect(openThread).toHaveBeenCalledWith("thread-1");
});

test("one project's list leaves the project out and keeps the thread", () => {
  read.servers = [server(4242, 5173, "Vite"), { ...server(5151, 3000, "Next.js"), threadId: "thread-1" }];
  const { container } = render(<ServersSection projectId="project-1" />);
  expect([...container.querySelectorAll(".dash-place")].map((place) => place.textContent)).toEqual(["Fix the nav"]);
});

const load = (threadId: string, megabytes: number, cpuPercent: number, jobs: LocalThread["jobs"] = []): LocalThread => ({
  threadId,
  projectId: "project-1",
  cpuPercent,
  memoryBytes: megabytes * 1_048_576,
  jobs,
});

test("each thread's row tells what it costs over the commands it runs, adds up in the list's name, and opens the thread", () => {
  read.threads = [
    load("thread-1", 1536, 18.4, [
      { name: "tsc", runningSeconds: 38 },
      { name: "Vitest", runningSeconds: 130 },
    ]),
    load("not-known-yet", 512, 0.4),
  ];
  const { container } = render(<ThreadsSection projectId="project-1" />);
  expect(screen.getByRole("heading", { name: /Threads/ }).textContent).toBe("Threads2.0 GB · 19% CPU");
  const rows = [...container.querySelectorAll(".dash-thread")];
  expect(rows.map((row) => row.textContent)).toEqual(["Fix the nav1.5 GBtsc · 38s, Vitest · 2m"]);
  fireEvent.click(rows[0]!);
  expect(openThread).toHaveBeenCalledWith("thread-1");
});

test("every project's list says whose each thread is, and a thread at rest in one project's has its title alone", () => {
  read.threads = [load("thread-1", 300, 0)];
  const everywhere = render(<ThreadsSection projectId={null} />);
  expect(everywhere.container.querySelector(".dash-place")?.textContent).toBe("studio");
  everywhere.unmount();
  const one = render(<ThreadsSection projectId="project-1" />);
  expect(one.container.querySelector(".dash-place")).toBeNull();
});

test("every project's list names a Workspace thread's place as the sidebar does", () => {
  read.threads = [{ ...load("thread-1", 300, 0), projectId: WORKSPACE_ID }];
  const { container } = render(<ThreadsSection projectId={null} />);
  expect(container.querySelector(".dash-place")?.textContent).toBe("No project");
});

test("no thread's agent running leaves the list out", () => {
  const { container } = render(<ThreadsSection projectId={null} />);
  expect(container.textContent).toBe("");
});

test("Stop on a server's row stops that server and no other", () => {
  read.servers = [server(4242, 5173, "Vite"), server(5151, 3000, "Next.js")];
  render(<ServersSection projectId={null} />);
  fireEvent.click(screen.getByRole("button", { name: "Stop Vite on port 5173" }));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith({ pid: 4242 });
});

test("a read GitHub did not answer says why where the pull requests would be, over what was last listed", () => {
  read.pulls = { data: undefined, error: new Error("Sign in to GitHub first: run gh auth login in a terminal.") };
  const { rerender } = render(<Pulls />);
  expect(screen.getByRole("heading", { name: "Pull requests" })).toBeTruthy();
  expect(screen.getByText("Sign in to GitHub first: run gh auth login in a terminal.")).toBeTruthy();

  read.pulls = { data: open(7), error: new Error("GitHub could not be reached.") };
  rerender(<Pulls />);
  expect(screen.getByText("GitHub could not be reached.")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Pull 7/ })).toBeTruthy();
});

test("with no pull request open and nothing wrong, the list is not drawn", () => {
  read.pulls = { data: open(), error: null };
  const { container } = render(<Pulls />);
  expect(container.innerHTML).toBe("");
});
