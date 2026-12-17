import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { PullRequestActivity, PullRequestDetail, PullRequestThread, PullRequestThreads, RpcMethod, RpcParams, RpcResults } from "@openorc/protocol";
import type { CommentDraft, CommentLocation, DiffNote } from "../components/DiffView";
import { PullRequestFace } from "../components/PullRequestFace";
import { core } from "../lib/rpc";
import { invalidateTags, queryClient } from "../lib/client";
import { PullRequestView } from "./PullRequestView";

/** The diff viewer's own rendering is covered elsewhere; this test drives the comment it asks for. */
const viewer = vi.hoisted(() => ({
  props: null as null | {
    patch: string;
    lead?: ReactNode;
    notes?: DiffNote[];
    arrive?: "folded" | "open";
    draft: CommentDraft | null;
    onRequestComment?: (location: CommentLocation) => void;
    onSubmitDraft?: (body: string) => void;
  },
}));
vi.mock("../components/DiffView", () => ({
  DiffView: (props: NonNullable<typeof viewer.props>) => {
    viewer.props = props;
    return (
      <div>
        {props.lead}
        {props.patch ? <div data-testid="diff" /> : null}
      </div>
    );
  },
}));
const reviewer = vi.hoisted(() => ({ shown: false }));
vi.mock("../components/PullRequestReviewer", () => ({
  PullRequestReviewer: () => {
    reviewer.shown = true;
    return null;
  },
}));
vi.mock("../components/PullRequestReviewBar", () => ({ PullRequestReviewBar: () => null }));
vi.mock("../components/TopBar", () => ({ TopBar: ({ actions }: { actions: ReactNode }) => actions }));

const commit = (letter: string) => letter.repeat(40);
const patchAt = (letter: string) => ["diff --git a/app.ts b/app.ts", "--- a/app.ts", "+++ b/app.ts", "@@ -1,1 +1,1 @@", "-const a = 0;", `+const a = "${letter}";`].join("\n");
const pull = {
  number: 7,
  title: "Add retries",
  url: "https://github.com/acme/app/pull/7",
  author: "ada",
  headRefName: "retries",
  baseRefName: "main",
  headSha: commit("c"),
  body: "",
  labels: [],
} as unknown as PullRequestDetail;
const activity: PullRequestActivity = { commits: [], comments: [], reviews: [], reviewers: [], checks: [], mergeable: true, assignees: [], milestone: null, faces: {}, merged: null };
const conversation = (id: string, where: Partial<PullRequestThread>): PullRequestThread => ({
  id,
  path: "app.ts",
  line: 1,
  side: "new",
  startLine: null,
  startSide: null,
  originalLine: 1,
  outdated: false,
  resolved: false,
  comments: [{ id: `${id}-first`, author: "rini", body: `Said in ${id}.`, createdAt: 0, url: `https://github.com/acme/app/pull/7#${id}` }],
  ...where,
});

let head: string;
let threads: PullRequestThreads;
beforeEach(() => {
  head = "a";
  threads = { threads: [], faces: {} };
  viewer.props = null;
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  vi.spyOn(core, "call").mockImplementation(async <M extends RpcMethod>(method: M): Promise<RpcResults[M]> => {
    if (method === "pulls.get") return pull as RpcResults[M];
    if (method === "pulls.diff") return { patch: patchAt(head), headSha: commit(head) } as RpcResults[M];
    if (method === "pulls.activity") return activity as RpcResults[M];
    if (method === "pulls.threads") return threads as RpcResults[M];
    if (method === "pulls.review.get" || method === "projects.get") return null as RpcResults[M];
    return [] as unknown as RpcResults[M];
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

it("retries a failed avatar on Refresh pull request and keeps successful downloads cached", async () => {
  const ada = "https://avatars.githubusercontent.com/u/1?s=64";
  const rini = "https://avatars.githubusercontent.com/u/2?s=64";
  const readAda = vi.fn(async () => ({ kind: "image", url: "openorc-file://ada.png" })).mockRejectedValueOnce(new Error("Download failed"));
  const readRini = vi.fn(async () => ({ kind: "image", url: "openorc-file://rini.png" }));
  const otherProject = vi.fn().mockRejectedValue(new Error("Download failed"));
  const usualCall = vi.mocked(core.call).getMockImplementation()!;
  vi.mocked(core.call).mockImplementation(async (method, params) => {
    if (method === "pulls.activity") return { ...activity, assignees: ["ada", "rini"], faces: { ada, rini } } satisfies PullRequestActivity;
    if (method === "pulls.media" && "projectId" in params && "url" in params) {
      if (params.projectId === "other") return otherProject();
      return params.url === ada ? readAda() : readRini();
    }
    return usualCall(method, params);
  });
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="project" number={7} />
      <PullRequestFace projectId="other" login="theo" picture={ada} size={18} />
    </QueryClientProvider>,
  );
  const pictures = (src: string) => container.querySelectorAll(`.pull-face img[src="${src}"]`);
  await waitFor(() => expect(pictures("openorc-file://rini.png")).toHaveLength(1));
  expect(screen.getAllByText("A", { selector: ".pull-face" })).toHaveLength(2);
  expect(readAda).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Refresh pull request" }));
  await waitFor(() => expect(pictures("openorc-file://ada.png")).toHaveLength(2));
  expect(readAda).toHaveBeenCalledTimes(2);
  expect(readRini).toHaveBeenCalledTimes(1);
  expect(otherProject).toHaveBeenCalledTimes(1);
});

it("comments on the commit whose diff the comment was started on, after the diff refreshes", async () => {
  render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="project" number={7} />
    </QueryClientProvider>,
  );
  await screen.findByTestId("diff");
  const location: CommentLocation = { path: "app.ts", startLine: null, startSide: null, line: 1, side: "new", lineText: 'const a = "a";' };
  act(() => viewer.props!.onRequestComment!(location));

  // A push lands while the comment is being written, and the diff refreshes beneath it.
  head = "b";
  act(() => invalidateTags(["pulls"], { immediate: true }));
  await waitFor(() => expect(viewer.props!.patch).toBe(patchAt("b")));
  expect(viewer.props!.draft).toEqual(location);
  act(() => viewer.props!.onSubmitDraft!("Name this constant."));

  await waitFor(() =>
    expect(core.call).toHaveBeenCalledWith("pulls.review.comment", {
      projectId: "project",
      number: 7,
      commitId: commit("a"),
      ...location,
      body: "Name this constant.",
    } satisfies RpcParams<"pulls.review.comment">),
  );
});

it("reviews a pull request of a project only the cloud has as any other: its diff, Review, and comments on its lines", async () => {
  vi.mocked(core.call).mockImplementation(async <M extends RpcMethod>(method: M): Promise<RpcResults[M]> => {
    if (method === "pulls.get") return pull as RpcResults[M];
    if (method === "pulls.diff") return { patch: patchAt("a"), headSha: commit("a") } as RpcResults[M];
    if (method === "pulls.activity") return activity as RpcResults[M];
    if (method === "pulls.threads") return threads as RpcResults[M];
    if (method === "projects.get") return { id: "cloud-project", name: "openorc-cloud-test", rootPath: "", gitRemote: "https://github.com/acme/app" } as RpcResults[M];
    if (method === "pulls.review.get") return null as RpcResults[M];
    return [] as unknown as RpcResults[M];
  });
  render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="cloud-project" number={7} />
    </QueryClientProvider>,
  );
  await screen.findByTestId("diff");
  await waitFor(() => expect(reviewer.shown).toBe(true));
  expect(viewer.props!.onRequestComment).toBeTypeOf("function");
});

it("heads a merged pull request with its state's mark and leaves out the review decision it closed with", async () => {
  vi.mocked(core.call).mockImplementation((async (method: RpcMethod) => {
    if (method === "pulls.get") return { ...pull, state: "merged", isDraft: false, reviewDecision: "changes_requested" };
    if (method === "pulls.diff") return { patch: patchAt(head), headSha: commit(head) };
    if (method === "pulls.activity") return activity;
    if (method === "pulls.threads") return threads;
    if (method === "pulls.review.get" || method === "projects.get") return null;
    return [];
  }) as typeof core.call);
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="project" number={7} />
    </QueryClientProvider>,
  );
  await screen.findByText("Merged");
  expect(container.querySelector(".pull-glyph-merged")).not.toBeNull();
  expect(screen.queryByText("Changes requested")).toBeNull();
});

it("opens every file and hands GitHub's conversations to the changes: under their line, over the file once outdated, and listed apart when the file is no longer changed", async () => {
  threads = { threads: [conversation("current", { line: 1 }), conversation("stale", { outdated: true, line: null }), conversation("gone", { path: "removed.ts" })], faces: {} };
  render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="project" number={7} />
    </QueryClientProvider>,
  );
  await screen.findByTestId("diff");
  await waitFor(() => expect(viewer.props!.notes).toHaveLength(3));
  expect(viewer.props!.arrive).toBe("open");
  expect(viewer.props!.notes!.map(({ id, path, line, side }) => ({ id, path, line, side }))).toEqual([
    { id: "current", path: "app.ts", line: 1, side: "new" },
    { id: "stale", path: "app.ts", line: null, side: "new" },
    { id: "gone", path: "removed.ts", line: 1, side: "new" },
  ]);
  // The one on a file the changes leave out is read above them, under its file's name.
  const apart = screen.getByText("removed.ts").closest(".pull-thread")!;
  expect(apart.textContent).toContain("Said in gone.");
  expect(screen.queryByText("Said in current.")).toBeNull();
});

it("lists GitHub's conversations apart, each under its file's name, when the changes couldn't load", async () => {
  threads = { threads: [conversation("current", { line: 1 }), conversation("gone", { path: "removed.ts" })], faces: {} };
  const answer = vi.mocked(core.call).getMockImplementation()!;
  vi.mocked(core.call).mockImplementation(async (method, ...rest) => {
    if (method === "pulls.diff") throw new Error("GitHub refused the request (HTTP 404)");
    return answer(method, ...rest);
  });
  render(
    <QueryClientProvider client={queryClient}>
      <PullRequestView projectId="project" number={7} />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("The changes couldn’t load.");
  const apart = await screen.findByRole("region", { name: "Conversations" });
  expect(apart.textContent).toContain("Said in current.");
  expect(apart.textContent).toContain("Said in gone.");
  expect(screen.getByText("app.ts")).toBeTruthy();
});
