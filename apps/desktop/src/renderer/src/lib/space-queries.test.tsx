import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WORKSPACE_ID, type OrganizationAccess, type SpacesStatus } from "@openorc/protocol";
import { queryClient } from "./client";
import { organizationContentGate } from "./organization-content-gate";
import { spaceNavigation, useSpaceNavigation } from "./space-navigation";
import { useInSpace, useSpaceProjects, useSpaceRpc, useSpaceRpcs, useSpaceThread } from "./space-queries";

const pending = vi.hoisted(() => new Map<string, (count: unknown) => void>());
/** Thread lists that answer at once, by the filter they are read with. */
const listed = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("./rpc", () => ({
  core: {
    onPush: () => () => {},
    call: vi.fn((method: string, params: { spaceId: string; ownership: string; filter?: string }) =>
      method === "threads.list" && params.filter && listed.has(params.filter)
        ? Promise.resolve(listed.get(params.filter))
        : new Promise<unknown>((resolve) => pending.set(`${params.spaceId}:${params.ownership}`, resolve)),
    ),
  },
}));

afterEach(() => {
  cleanup();
  organizationContentGate.reset();
  spaceNavigation.getState().end();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  pending.clear();
  listed.clear();
});

function Count() {
  const count = useSpaceRpc("threads.resolvedCount", { projectIds: [], quietBefore: 1 });
  return <p>{count.data ?? "Loading"}</p>;
}

it("keeps delayed counts in their requested space and ownership filter", async () => {
  spaceNavigation.getState().initialize("account", "personal", [
    { id: "personal", personal: true, projects: [], threads: [], taskIds: [] },
    { id: "birch", personal: false, projects: [], threads: [], taskIds: [] },
  ]);
  render(
    <QueryClientProvider client={queryClient}>
      <Count />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(pending.has("personal:everyone")).toBe(true));
  act(() => spaceNavigation.getState().select("birch"));
  await waitFor(() => expect(pending.has("birch:everyone")).toBe(true));
  await act(async () => pending.get("birch:everyone")!(2));
  await screen.findByText("2");
  await act(async () => pending.get("personal:everyone")!(9));
  expect(screen.queryByText("9")).toBeNull();
  act(() => spaceNavigation.getState().setOwnership("mine"));
  await screen.findByText("Loading");
  await waitFor(() => expect(pending.has("birch:mine")).toBe(true));
  await act(async () => pending.get("birch:mine")!(1));
  await screen.findByText("1");
  act(() => spaceNavigation.getState().select("personal"));
  await screen.findByText("9");
});

const frozen: OrganizationAccess = { state: "frozen", reason: "seat_removed", until: null, message: "Your seat was taken back, and your day of grace has ended." };
const active: OrganizationAccess = { state: "active", reason: null, until: null, message: null };
async function hear(access: OrganizationAccess) {
  const status: SpacesStatus = {
    state: "ready",
    userId: "person",
    apiOrigin: "https://cloud.example.com",
    personalSpaceId: "personal",
    spaces: [
      { kind: "personal", id: "personal" },
      { kind: "organization", id: "birch", name: "Birch", logo: null, memberId: "member", role: "member", memberCount: 2 },
    ],
    create: { allowed: true, reason: null },
    invitations: [],
    reach: "live",
    heardAt: Date.now(),
    error: null,
    organizationAccess: access,
  };
  pending.delete("undefined:undefined");
  const read = organizationContentGate.refresh();
  pending.get("undefined:undefined")!({ ...status, heardAt: Date.now() });
  await act(async () => read);
}
function inBirch() {
  spaceNavigation.getState().initialize("account", "personal", [
    { id: "personal", personal: true, projects: [], threads: [], taskIds: [] },
    { id: "birch", personal: false, projects: [], threads: [{ id: "plan", projectId: "atlas", title: "Hiring plan", owner: { brain: "hosted", reach: "live", heardAt: 1 } }], taskIds: [] },
  ]);
  spaceNavigation.getState().select("birch");
}
const countKey = ["threads.resolvedCount", { projectIds: [], quietBefore: 1, spaceId: "birch", ownership: "everyone" }];

it("asks a frozen organization nothing, and holds back what a late answer left in the cache", async () => {
  inBirch();
  await hear(frozen);
  pending.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <Count />
    </QueryClientProvider>,
  );
  await screen.findByText("Loading");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect([...pending.keys()]).toEqual([]);
  act(() => void queryClient.setQueryData(countKey, 7));
  expect(screen.queryByText("7")).toBeNull();
  queryClient.removeQueries({ queryKey: countKey });
  await hear(active);
  await waitFor(() => expect(pending.has("birch:everyone")).toBe(true));
});

it("asks an organization the person has left nothing, while its window still shows it", async () => {
  inBirch();
  await hear(active);
  // The leave closes it at once (OrganizationMembershipDialog); the window moves to Personal only once the server says so.
  act(() => organizationContentGate.close("birch"));
  pending.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <Count />
    </QueryClientProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect([...pending.keys()]).toEqual([]);
});

function Thread() {
  const thread = useSpaceThread("plan");
  const projects = useSpaceProjects();
  return (
    <p>
      {thread.data === null ? "No thread" : "Thread"} {thread.knownTitle ?? "untitled"} {projects.data ? "projects" : "no projects"}
    </p>
  );
}

it("gives a frozen person no thread, title or project list of the organization", async () => {
  inBirch();
  queryClient.setQueryData(["threads.get", { id: "plan" }], { id: "plan", title: "Hiring plan" });
  queryClient.setQueryData(["spaces.projects", { spaceId: "birch" }], []);
  queryClient.setQueryData(["projects.list", {}], []);
  await hear(frozen);
  pending.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <Thread />
    </QueryClientProvider>,
  );
  await screen.findByText("No thread untitled no projects");
  expect([...pending.keys()]).toEqual([]);
});

/** Which of `ids` the space that shows holds. */
function Holds({ ids }: { ids: string[] }) {
  const inSpace = useInSpace();
  return <p>Holds {ids.filter(inSpace).join(", ")}</p>;
}

it("holds the Workspace in the person's own space and in no organization's", async () => {
  queryClient.setQueryData(["projects.list", {}], [{ id: "studio", name: "studio", rootPath: "/work/studio" }]);
  queryClient.setQueryData(["spaces.projects", { spaceId: "birch" }], [{ key: "studio", name: "studio", repo: null, localProjectId: "studio", hostedProjectId: null, connected: true }]);
  render(
    <QueryClientProvider client={queryClient}>
      <Holds ids={[WORKSPACE_ID, "studio", "atlas"]} />
    </QueryClientProvider>,
  );
  await screen.findByText(`Holds ${WORKSPACE_ID}, studio`);
  act(() => inBirch());
  await screen.findByText("Holds studio");
});

class Caught extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  override render() {
    return this.state.error ?? this.props.children;
  }
}

/** Two of the sidebar's reads holding one thread, as a rename leaves them until both are read again. */
function TwoReads() {
  useSpaceRpcs("threads.list", [{ projectIds: [WORKSPACE_ID], filter: "active" }]);
  useSpaceRpcs("threads.list", [{ projectIds: [WORKSPACE_ID], filter: "archived" }]);
  const known = useSpaceNavigation((state) => state.inventory.find((space) => space.id === state.current)?.threads.find((row) => row.id === "ci"));
  return <p>{known ? `Known as ${known.title}` : "Unknown"}</p>;
}

it("settles when two reads disagree about a thread's title", async () => {
  listed.set("active", [{ id: "ci", projectId: WORKSPACE_ID, title: "Main branch CI" }]);
  listed.set("archived", [{ id: "ci", projectId: WORKSPACE_ID, title: "CI failing on main, fix it" }]);
  spaceNavigation.getState().initialize("account", "personal", [{ id: "personal", personal: true, projects: [], threads: [], taskIds: [] }]);
  render(
    <QueryClientProvider client={queryClient}>
      <Caught>
        <TwoReads />
      </Caught>
    </QueryClientProvider>,
  );
  await screen.findByText(/^Known as /);
  expect(screen.queryByText(/Maximum update depth/)).toBeNull();
});
