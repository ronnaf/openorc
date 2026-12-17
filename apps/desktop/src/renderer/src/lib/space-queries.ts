import type { Project, RpcMethod, RpcParams, SpaceProject, SpacesStatus, ThreadSummary } from "@openorc/protocol";
import { WORKSPACE_ID } from "@openorc/protocol";
import { useThreadStart, type RpcQueryOptions } from "@openorc/client";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useRpc, useRpcs } from "./client";
import { starts } from "./outbox";
import { core } from "./rpc";
import { spaceNavigation, useSpaceNavigation } from "./space-navigation";
import { purgeSpaceAccess } from "./space-access";
import { organizationContentGate } from "./organization-content-gate";
import { organizationContentState, type OrganizationContentState } from "./organization-access-store";
import { organizationLease } from "./organization-frozen-content";
import { closedSpace, type SpaceInventory } from "./space-view";

const SCOPED = new Set<RpcMethod>(["threads.list", "threads.resolvedCount", "threads.search", "tasks.list"]);

export function spaceParams<M extends RpcMethod>(method: M, params: RpcParams<M>, spaceId: string | null, ownership: "mine" | "everyone"): RpcParams<M> {
  return spaceId && SCOPED.has(method) ? { ...params, spaceId, ...(["threads.list", "threads.resolvedCount"].includes(method) ? { ownership } : {}) } : params;
}

const closedToPerson = ({ blocked }: Pick<OrganizationContentState, "blocked">): boolean => blocked === "frozen" || blocked === "membership";

/**
 * Whether the space is an organization closed to this person, frozen out of it or no longer in it (left, removed):
 * nothing of it is asked for or shown.
 */
function useFrozenSpace(spaceId: string | null): boolean {
  const snapshot = useSyncExternalStore(organizationContentGate.subscribe, organizationContentGate.getSnapshot);
  return closedToPerson(organizationContentState(snapshot, spaceId));
}
/** The same as it stands now, for a read made outside a render, such as one started ahead of its screen. */
export const frozenSpace = (spaceId: string | null): boolean => closedToPerson(organizationContentGate.status(spaceId));
/** An answer that reached the cache after the organization closed is never handed on. */
const withheld = <T extends { data: unknown }>(result: T): T => ({ ...result, data: undefined });

/** Query keys include the captured space, so a late answer can only populate that space's query. */
export function useSpaceRpc<M extends RpcMethod>(method: M, params: RpcParams<M>, options?: RpcQueryOptions<M>) {
  const current = useSpaceNavigation((state) => state.current);
  const key = useSpaceNavigation((state) => state.key);
  const ownership = useSpaceNavigation((state) => state.ownership);
  const frozen = useFrozenSpace(current);
  const read = useRpc(method, spaceParams(method, params, current, ownership), frozen ? { ...options, enabled: false } : options);
  const result = frozen ? withheld(read) : read;
  useEffect(() => {
    if (current && method === "threads.list" && result.data) spaceNavigation.getState().observe(current, result.data as ThreadSummary[], key);
  }, [current, key, method, result.data]);
  return result;
}
export function useSpaceRpcs<M extends RpcMethod>(method: M, params: readonly RpcParams<M>[], options?: RpcQueryOptions<M>) {
  const current = useSpaceNavigation((state) => state.current);
  const key = useSpaceNavigation((state) => state.key);
  const ownership = useSpaceNavigation((state) => state.ownership);
  const frozen = useFrozenSpace(current);
  const results = useRpcs(method, frozen ? [] : params.map((input) => spaceParams(method, input, current, ownership)), options);
  const answers = useSameAnswers(results);
  useEffect(() => {
    if (current && method === "threads.list")
      spaceNavigation.getState().observe(
        current,
        answers.flatMap((rows) => (rows ?? []) as ThreadSummary[]),
        key,
      );
  }, [current, key, method, answers]);
  return results;
}

/**
 * The reads' answers, the same list until one of them changes. The reads come back as a new list on every render, and
 * recording on every render would let two reads that disagree about a thread overwrite each other without end.
 */
function useSameAnswers<T>(results: readonly { data: T }[]): readonly T[] {
  const kept = useRef(results.map((result) => result.data));
  if (results.length !== kept.current.length || results.some((result, index) => result.data !== kept.current[index])) kept.current = results.map((result) => result.data);
  return kept.current;
}

/**
 * Direct ID reads keep their wire shape; this window supplies the project's scoped presentation. A thread this window is
 * starting shows as its start describes it until the Mac holds it; `starting` says so, and why the Mac refused it.
 */
export function useSpaceThread(id: string, options?: RpcQueryOptions<"threads.get">) {
  const frozen = useFrozenSpace(useSpaceNavigation((state) => state.current));
  const unavailable = Boolean(useUnavailableThread(id)) || frozen;
  const result = useRpc("threads.get", { id }, { ...options, ...(unavailable && { enabled: false }) });
  const known = useSpaceNavigation((state) => state.inventory.find((space) => space.id === state.current)?.threads.find((thread) => thread.id === id));
  const start = useThreadStart(starts, id, Boolean(result.data?.hasStarted));
  const starting = result.data ? null : start;
  const awaitingAccess = !unavailable && result.isSuccess && result.data === null && known?.owner?.brain === "hosted";
  const data = result.data && known?.projectId ? { ...result.data, projectId: known.projectId } : result.data;
  return { ...result, awaitingAccess, starting, knownTitle: frozen ? undefined : known?.title, data: unavailable ? null : (starting?.thread ?? data) };
}

export function useUnavailableThread(id: string) {
  return useSpaceNavigation((state) => state.inventory.find((space) => space.id === state.current)?.unavailable?.find((row) => row.id === id));
}

/** Cloud-only presentations read the core's project facade; no folder or local settings are invented here. */
export function useSpaceProjects(localOnly = false, includeDetached = false) {
  const current = useSpaceNavigation((state) => state.current);
  const detached = useSpaceNavigation((state) => (includeDetached ? state.inventory.find((space) => space.id === state.current)?.detached?.projects : undefined));
  const frozen = useFrozenSpace(current);
  const local = useRpc("projects.list", {});
  const asked = useRpc("spaces.projects", { spaceId: current ?? "" }, { enabled: current !== null && !frozen });
  const scoped = frozen ? withheld(asked) : asked;
  const remote = useRpcs("projects.get", current ? (scoped.data ?? []).filter((project) => !project.localProjectId).map((project) => ({ id: project.key })) : []);
  const data = current ? projectData(scoped.data && [...scoped.data, ...(detached ?? [])], local.data, remote) : local.data;
  const queries = current ? [local, scoped, ...remote] : [local];
  return {
    ...local,
    data: localOnly ? data?.filter((project) => project.rootPath !== "") : data,
    isPending: queries.some((query) => query.isPending),
    isError: queries.some((query) => query.isError),
    error: queries.find((query) => query.error)?.error ?? null,
    refetch: async () => {
      await Promise.all([local.refetch(), ...(current ? [scoped.refetch(), ...remote.map((query) => query.refetch())] : [])]);
    },
  };
}

/**
 * Narrows what this computer holds (its servers, its threads, what it worked out, its checkouts' pull requests) to the
 * projects of the space that shows, and the Workspace in the person's own. Until that space's projects are known
 * nothing is held back: what is local never waits on the space's list, and still shows when that list cannot be read.
 */
export function useInSpace(): (projectId: string) => boolean {
  const projects = useSpaceProjects().data;
  const personal = useSpaceNavigation((state) => !state.current || state.current === state.personal);
  return useMemo(() => {
    const ids = projects && new Set([...(personal ? [WORKSPACE_ID] : []), ...projects.map((project) => project.id)]);
    return (projectId: string) => !ids || ids.has(projectId);
  }, [projects, personal]);
}

function projectData(scoped: SpaceProject[] | undefined, local: Project[] | undefined, remote: { data: Project | null | undefined; isPending: boolean }[]): Project[] | undefined {
  if (!scoped || !local || remote.some((query) => query.isPending)) return undefined;
  const all = [...local, ...remote.flatMap((query) => query.data ?? [])];
  return scoped.flatMap((row) => {
    const project = all.find((project) => project.id === row.key);
    return project ? { ...project, ...(!row.localProjectId && { cloud: true }) } : [];
  });
}

let reading = 0;
let reconciliation: Promise<void> = Promise.resolve();

/** Called only by the completed space entry point, or by the isolated renderer fixture before it is mounted. */
export function reconcileSpaceNavigation(status: SpacesStatus, coreIdentity: string): Promise<void> {
  const turn = ++reading;
  const read = readSpaceNavigation(status, coreIdentity, turn);
  // An explicit opening waits for the background read that superseded it before selecting its destination.
  reconciliation = read.then(
    () => (turn === reading ? undefined : reconciliation),
    (error: unknown) => {
      if (turn !== reading) return reconciliation;
      throw error;
    },
  );
  return reconciliation;
}

async function readSpaceNavigation(status: SpacesStatus, coreIdentity: string, turn: number): Promise<void> {
  if (status.state === "unavailable" || status.state === "signed-out") {
    if (spaceNavigation.getState().key) spaceNavigation.getState().end();
    return;
  }
  if (status.state !== "ready") return;
  const lease = organizationLease(organizationContentGate, status);
  const listed = await Promise.all(
    status.spaces.map(async (space): Promise<SpaceInventory> => {
      // A frozen person's organization keeps its place in the switcher and is asked for none of its content.
      if (lease.frozen && space.kind === "organization") return closedSpace({ id: space.id, accountId: status.userId });
      return {
        id: space.id,
        accountId: status.userId,
        personal: space.kind === "personal",
        projects: await core.call("spaces.projects", { spaceId: space.id }),
        threads: await core.call("threads.list", { spaceId: space.id, filter: "all", includeChildren: true }),
        taskIds: (await core.call("tasks.list", { spaceId: space.id })).map((task) => task.id),
      };
    }),
  );
  if (turn !== reading) return;
  const held = lease.held();
  if (held === "again") return readSpaceNavigation(status, coreIdentity, turn);
  if (held === "ended") return;
  const inventory = listed.map((space) => ({
    ...space,
    threads: space.threads.filter((row) => (space.personal && row.projectId === WORKSPACE_ID) || space.projects.some((project) => project.key === row.projectId)),
  }));
  const key = `openorc.spaces.v1:${encodeURIComponent(coreIdentity)}:${encodeURIComponent(status.apiOrigin)}:${encodeURIComponent(status.userId)}`;
  if (spaceNavigation.getState().key === key) purgeSpaceAccess(spaceNavigation.getState().inventory, inventory);
  spaceNavigation.getState().initialize(key, status.personalSpaceId, inventory);
}
