import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { git } from "./exec.js";
import { GhError, GitHubPulls, pullRequestSummary, reviewPayload, type GhRunner } from "./github.js";
import { fetchPullRequest, pullRequestSource, remoteRepository } from "./pull-request-source.js";
import { GitHubUnreachable, type GitHubApi, type GitHubRequest } from "./github-api.js";
import { searchQuery } from "./pull-request-search.js";
import { commitAll } from "./publish.js";
import * as worktree from "./worktree.js";

const raw = {
  number: 7,
  title: "Add retries",
  url: "https://github.com/acme/app/pull/7",
  author: { login: "ada" },
  state: "OPEN",
  isDraft: false,
  headRefName: "feat/retries",
  baseRefName: "main",
  createdAt: "2026-09-01T10:00:00Z",
  updatedAt: "2026-09-02T10:00:00Z",
  additions: 12,
  deletions: 3,
  changedFiles: 2,
  reviewDecision: "CHANGES_REQUESTED",
  labels: [{ name: "bug", color: "d73a4a", description: null }],
};

/** What `gh repo view --json url --jq .url` prints in a checkout of acme/app. */
const REPO_URL = "https://github.com/acme/app\n";

const EMPTY_LIST = JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } });

const HEAD = "h".repeat(40);
const BASE = "b".repeat(40);

/** The pull request as a GraphQL list gives it. */
const node = { ...raw, author: { __typename: "User", login: "ada" }, labels: { nodes: [] }, totalCommentsCount: 4, headRefOid: HEAD, baseRefOid: BASE };

/** GitHub's answer to the read of one pull request. */
const detail = (pull: object = {}) => ({
  data: { viewer: { login: "ada" }, repository: { pullRequest: { ...node, body: null, isCrossRepository: false, headRepository: { nameWithOwner: "acme/app" }, ...pull } } },
});

/** Records each request made of GitHub directly and answers it, at once or in time: an object as GitHub's JSON, an error by rejecting. */
function fakeApi(answer: (request: GitHubRequest) => unknown) {
  const requests: GitHubRequest[] = [];
  const api: GitHubApi = async (request) => {
    requests.push(request);
    const sent = await answer(request);
    if (sent instanceof Error) throw sent;
    return typeof sent === "string" ? sent : JSON.stringify(sent);
  };
  return { api, requests };
}

/** What a GraphQL request asked, and with which variables. */
const asked = (request: { body?: unknown }) => request.body as { query: string; variables: Record<string, unknown> };

/** The direct connection where nothing answers it, which leaves every request to gh. */
const unreachable: GitHubApi = async () => {
  throw new GitHubUnreachable(new Error("connect ECONNREFUSED"));
};

/** A gh that only knows which repository the folder holds. */
const inRepo = () => fakeGh({ "repo view": REPO_URL }).gh;

/** Records each gh call and answers from a table keyed by the first two arguments. */
function fakeGh(answers: Record<string, string | GhError>) {
  const calls: { args: string[]; input?: string }[] = [];
  const gh: GhRunner = async (_cwd, args, input) => {
    calls.push({ args, ...(input === undefined ? {} : { input }) });
    const answer = answers[args.slice(0, 2).join(" ")];
    if (answer instanceof GhError) throw answer;
    if (answer === undefined) throw new GhError(`unexpected gh ${args.join(" ")}`);
    return answer;
  };
  return { gh, calls };
}

describe("pull request records", () => {
  it("reads gh's JSON in the app's terms", () => {
    expect(pullRequestSummary(raw)).toEqual({
      number: 7,
      title: "Add retries",
      url: "https://github.com/acme/app/pull/7",
      author: "ada",
      state: "open",
      isDraft: false,
      headRefName: "feat/retries",
      baseRefName: "main",
      createdAt: Date.parse("2026-09-01T10:00:00Z"),
      updatedAt: Date.parse("2026-09-02T10:00:00Z"),
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      reviewDecision: "changes_requested",
      labels: [{ name: "bug", color: "d73a4a", description: "" }],
    });
    expect(pullRequestSummary({ ...raw, author: null, reviewDecision: "", labels: null, state: "MERGED" })).toMatchObject({ author: "ghost", reviewDecision: null, labels: [], state: "merged" });
  });

  it("reduces every remote URL form to host and owner/repo", () => {
    expect(remoteRepository("https://github.com/Acme/App.git")).toEqual({ host: "github.com", path: "acme/app" });
    expect(remoteRepository("git@github.com:acme/app.git")).toEqual({ host: "github.com", path: "acme/app" });
    expect(remoteRepository("ssh://git@github.example.com:2222/acme/app/")).toEqual({ host: "github.example.com", path: "acme/app" });
    expect(remoteRepository("/tmp/remote.git")).toBeNull();
  });

  it("builds one review request with GitHub's sides and optional ranges", () => {
    const payload = reviewPayload({
      commitId: "a".repeat(40),
      event: "request_changes",
      body: "  ",
      comments: [
        { path: "src/a.ts", startLine: null, startSide: null, line: 4, side: "new", body: "Handle the error." },
        { path: "src/b.ts", startLine: 2, startSide: "old", line: 5, side: "new", body: "Keep the guard." },
      ],
    });
    expect(payload).toEqual({
      commit_id: "a".repeat(40),
      event: "REQUEST_CHANGES",
      comments: [
        { path: "src/a.ts", line: 4, side: "RIGHT", body: "Handle the error." },
        { path: "src/b.ts", line: 5, side: "RIGHT", start_line: 2, start_side: "LEFT", body: "Keep the guard." },
      ],
    });
  });
});

describe("GitHubPulls", () => {
  it("reads open, merged, closed and every pull request from the repository's own list, and drafts from a search", async () => {
    const { api, requests } = fakeApi((request) => ("q" in asked(request).variables ? { data: { search: { nodes: [] } } } : { data: { repository: { pullRequests: { nodes: [node] } } } }));
    const { gh, calls } = fakeGh({ "repo view": REPO_URL });
    const pulls = new GitHubPulls(gh, api);
    expect(await pulls.list("/repo", "open")).toEqual([expect.objectContaining({ number: 7, author: "ada", comments: 4 })]);
    await pulls.list("/repo", "merged");
    await pulls.list("/repo", "any");
    await pulls.list("/repo", "draft");
    await pulls.list("/repo", "closed");
    // The repository is read once for the checkout, and nothing else goes through gh.
    expect(calls).toHaveLength(1);
    expect(requests[0]).toMatchObject({ host: "github.com", path: "graphql" });
    expect(asked(requests[0]!).variables).toEqual({ owner: "acme", repo: "app" });
    const listed = requests.filter((request) => !("q" in asked(request).variables));
    expect(listed.map((request) => /states: (\[[A-Z, ]+\])/.exec(asked(request).query)?.[1])).toEqual(["[OPEN]", "[MERGED]", "[OPEN, CLOSED, MERGED]", "[CLOSED]"]);
    expect(asked(requests[0]!).query).toContain("orderBy: { field: CREATED_AT, direction: DESC }");
    expect(asked(requests[0]!).query).toContain("totalCommentsCount");
    // The repository's list has no drafts alone, so drafts are a search.
    expect(asked(requests[3]!).variables).toEqual({ q: "repo:acme/app is:pr is:open draft:true sort:created-desc" });
  });

  it("counts every state under the same filters in one request", async () => {
    const counts = { open: { issueCount: 6 }, draft: { issueCount: 1 }, merged: { issueCount: 12 }, closed: { issueCount: 3 }, any: { issueCount: 21 } };
    const { api, requests } = fakeApi(() => ({ data: counts }));
    expect(await new GitHubPulls(inRepo(), api).counts("/repo", { labels: ["area:repo"], sort: "oldest" })).toEqual({ open: 6, draft: 1, merged: 12, closed: 3, any: 21 });
    expect(requests).toHaveLength(1);
    expect(asked(requests[0]!).variables).toMatchObject({
      merged: 'repo:acme/app is:pr is:merged label:"area:repo" sort:created-desc',
      any: 'repo:acme/app is:pr label:"area:repo" sort:created-desc',
    });
  });

  it("keeps a list with nothing but the newest-first order on the repository's own list", async () => {
    const { api, requests } = fakeApi(() => EMPTY_LIST);
    await new GitHubPulls(inRepo(), api).list("/repo", "open", { sort: "newest" });
    expect(asked(requests[0]!).variables).not.toHaveProperty("q");
  });

  it("asks for a filtered list as one advanced search and reads its pull requests", async () => {
    const labelled = { ...node, labels: { nodes: [{ name: "bug", color: "d73a4a", description: "Broken" }] }, totalCommentsCount: 2 };
    const { api, requests } = fakeApi(() => ({ data: { search: { nodes: [labelled, {}] } } }));
    const pulls = await new GitHubPulls(inRepo(), api).list("/repo", "open", { authors: ["ada", "linus"], sort: "oldest" });
    expect(pulls).toEqual([expect.objectContaining({ number: 7, author: "ada", comments: 2, labels: [{ name: "bug", color: "d73a4a", description: "Broken" }] })]);
    expect(asked(requests[0]!).variables).toEqual({ q: "repo:acme/app is:pr is:open (author:ada OR author:linus) sort:created-asc" });
    expect(asked(requests[0]!).query).toContain("type: ISSUE_ADVANCED");
    expect(asked(requests[0]!).query).toContain("totalCommentsCount");
  });

  it("names an app's pull requests as gh's own list does, so its author filter finds them", async () => {
    const { api } = fakeApi(() => ({ data: { search: { nodes: [{ ...node, author: { __typename: "Bot", login: "dependabot" } }] } } }));
    expect((await new GitHubPulls(inRepo(), api).list("/repo", "draft"))[0]!.author).toBe("app/dependabot");
  });

  it("reads a pull request GitHub sends no comment count for as having none", async () => {
    const { api } = fakeApi(() => ({ data: { repository: { pullRequests: { nodes: [{ ...node, totalCommentsCount: null }] } } } }));
    expect((await new GitHubPulls(inRepo(), api).list("/repo", "open"))[0]!.comments).toBe(0);
  });

  it("reads the repository again after a failed read", async () => {
    let reads = 0;
    const gh: GhRunner = async () => {
      reads += 1;
      if (reads === 1) throw new GhError("could not resolve");
      return REPO_URL;
    };
    const pulls = new GitHubPulls(gh, fakeApi(() => ({ data: { search: { nodes: [] } } })).api);
    await expect(pulls.list("/repo", "draft")).rejects.toThrow("could not resolve");
    await pulls.list("/repo", "draft");
    await pulls.list("/repo", "draft");
    expect(reads).toBe(2);
  });

  it("asks through gh where the direct connection gets no answer, and keeps to gh for that host", async () => {
    let tries = 0;
    const direct: GitHubApi = (request) => {
      tries += 1;
      return unreachable(request);
    };
    const { gh, calls } = fakeGh({ "repo view": REPO_URL, "api graphql": EMPTY_LIST });
    const pulls = new GitHubPulls(gh, direct);
    expect(await pulls.list("/repo", "open")).toEqual([]);
    await pulls.list("/repo", "open");
    expect(tries).toBe(1);
    expect(calls[1]!.args).toEqual(["api", "graphql", "--method", "POST", "--input", "-"]);
    expect(asked({ body: JSON.parse(calls[1]!.input!) }).variables).toEqual({ owner: "acme", repo: "app" });
  });
});

describe("searchQuery", () => {
  it("writes every filter as GitHub's filter bar does, each author once and every label quoted", () => {
    expect(
      searchQuery("acme/app", "open", {
        authors: ["ada", "linus", "Ada"],
        labels: ["bug", "good first issue"],
        assignee: "@me",
        milestone: "v2 launch",
        project: "acme/7",
        review: "not_reviewed_by_you",
        missing: ["milestone"],
        sort: "reactions_thumbs_up",
      }),
    ).toBe(
      'repo:acme/app is:pr is:open (author:ada OR author:linus) label:"bug" label:"good first issue" assignee:@me milestone:"v2 launch" project:acme/7 -reviewed-by:@me no:milestone sort:reactions-+1-desc',
    );
  });

  it("names you as @me, asks for what is missing, and leaves the state out when any will do", () => {
    expect(searchQuery("acme/app", "open", { authors: ["@me"], missing: ["label", "assignee"] })).toBe("repo:acme/app is:pr is:open (author:@me) no:label no:assignee sort:created-desc");
    expect(searchQuery("acme/app", "any", { review: "awaiting_you_or_team", sort: "least_recently_updated" })).toBe("repo:acme/app is:pr review-requested:@me sort:updated-asc");
  });
});

describe("GitHubPulls choices", () => {
  it("lists the repository's labels by name, with their colors and descriptions, leaving out names a search can't quote", async () => {
    const { gh, calls } = fakeGh({
      "label list": JSON.stringify([
        { name: "bug", color: "d73a4a", description: "Broken" },
        { name: 'say "hi"', color: "0e8a16", description: null },
        { name: "x\\", color: "0e8a16", description: null },
        { name: "wip", color: "ededed", description: null },
      ]),
    });
    expect(await new GitHubPulls(gh).choices("/repo", "labels")).toEqual([
      { value: "bug", name: "bug", color: "d73a4a", detail: "Broken" },
      { value: "wip", name: "wip", color: "ededed" },
    ]);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--sort", "name", "--json", "name,color,description"]));
  });

  it("lists the repository's open issues by number, title and label names, from a folder or by the repository's name", async () => {
    const { gh, calls } = fakeGh({
      "issue list": JSON.stringify([
        {
          number: 45,
          title: "Retry gives up after a reconnect",
          url: "https://github.com/acme/app/issues/45",
          labels: [{ name: "bug", color: "d73a4a" }, { name: "sync" }],
          updatedAt: "2026-09-02T10:00:00Z",
        },
        { number: 12, title: "Document the export format", url: "https://github.com/acme/app/issues/12", labels: null, updatedAt: "2026-08-20T08:30:00Z" },
      ]),
    });
    const pulls = new GitHubPulls(gh);
    expect(await pulls.openIssues("/repo")).toEqual([
      { number: 45, title: "Retry gives up after a reconnect", url: "https://github.com/acme/app/issues/45", labels: ["bug", "sync"], updatedAt: Date.parse("2026-09-02T10:00:00Z") },
      { number: 12, title: "Document the export format", url: "https://github.com/acme/app/issues/12", labels: [], updatedAt: Date.parse("2026-08-20T08:30:00Z") },
    ]);
    expect(calls[0]!.args).toEqual(["issue", "list", "--state", "open", "--limit", "20", "--json", "number,title,url,labels,updatedAt"]);
    await pulls.openIssues({ repo: "acme/app" });
    expect(calls[1]!.args).toEqual(expect.arrayContaining(["--repo", "acme/app"]));
    const signedOut = fakeGh({ "issue list": new GhError("To get started with GitHub CLI, please run:  gh auth login") });
    await expect(new GitHubPulls(signedOut.gh).openIssues("/repo")).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
  });

  it("lists assignees by login and open milestones before closed ones, leaving out titles a search can't quote", async () => {
    const { gh } = fakeGh({
      "repo view": REPO_URL,
      "api repos/{owner}/{repo}/assignees?per_page=100": JSON.stringify([{ login: "zed" }, { login: "Ada" }]),
      "api repos/{owner}/{repo}/milestones?state=all&sort=due_on&per_page=100": JSON.stringify([
        { title: "v1", state: "closed" },
        { title: 'The "big" one', state: "open" },
        { title: "v2", state: "open" },
      ]),
    });
    const pulls = new GitHubPulls(gh);
    expect(await pulls.choices("/repo", "assignees")).toEqual([
      { value: "Ada", name: "Ada" },
      { value: "zed", name: "zed" },
    ]);
    expect(await pulls.choices("/repo", "milestones")).toEqual([
      { value: "v2", name: "v2" },
      { value: "v1", name: "v1", detail: "Closed" },
    ]);
  });

  it("names projects by owner and number, and says how to grant the scope they need", async () => {
    const nodes = [
      { number: 7, title: "Roadmap", owner: { login: "acme" } },
      { number: 3, title: "Mine", owner: { login: "jdoe_acme" } },
      // An owner the project filter couldn't send isn't offered, so picking it can't fail the list.
      { number: 4, title: "Odd", owner: { login: "acme.io" } },
    ];
    const { gh } = fakeGh({ "repo view": REPO_URL, "api graphql": JSON.stringify({ data: { repository: { projectsV2: { nodes } } } }) });
    expect(await new GitHubPulls(gh).choices("/repo", "projects")).toEqual([
      { value: "acme/7", name: "Roadmap", detail: "acme" },
      { value: "jdoe_acme/3", name: "Mine", detail: "jdoe_acme" },
    ]);
    const scopeless = fakeGh({
      "repo view": REPO_URL,
      "api graphql": new GhError("gh: Your token has not been granted the required scopes", '{"errors":[{"type":"INSUFFICIENT_SCOPES","message":"requires read:project"}]}'),
    });
    await expect(new GitHubPulls(scopeless.gh).choices("/repo", "projects")).rejects.toThrow("gh auth refresh -s read:project");
  });

  it("reads a pull request with the commits its changes run between and the posting account", async () => {
    const { api, requests } = fakeApi(() => detail());
    const pull = await new GitHubPulls(inRepo(), api).get("/repo", 7);
    expect(pull).toMatchObject({ number: 7, author: "ada", body: "", headSha: HEAD, baseSha: BASE, viewer: "ada" });
    expect(pull).not.toHaveProperty("comments");
    expect(asked(requests[0]!).variables).toEqual({ owner: "acme", repo: "app", number: 7 });
  });

  it("names the fork a pull request comes from", async () => {
    const from = (head: object) => new GitHubPulls(inRepo(), fakeApi(() => detail(head)).api).get("/repo", 7);
    expect(await from({ isCrossRepository: false, headRepository: { nameWithOwner: "acme/app" } })).toMatchObject({ fork: null });
    expect(await from({ isCrossRepository: true, headRepository: { nameWithOwner: "grace/app-fork" } })).toMatchObject({ fork: { repository: "grace/app-fork" } });
    // The fork was deleted after the pull request opened.
    expect(await from({ isCrossRepository: true, headRepository: null })).toMatchObject({ fork: { repository: null } });
  });

  it("trusts a fork's branch only as far as GitHub's record shows everyone who changed it can write to the repository", async () => {
    const NONE = "0".repeat(40);
    const MIDDLE = "m".repeat(40);
    const change = (actor: string | null, before: string, after: string) => JSON.stringify({ actor, before, after });
    const fork = { fork: { repository: "grace/app-fork" }, headRefName: "feat/retries", headSha: HEAD };
    const permissions: Record<string, string> = { grace: "write", ada: "admin" };
    const pulls = (record: string[] | GhError) => {
      const calls: string[][] = [];
      const gh: GhRunner = async (_cwd, args) => {
        calls.push(args);
        if (args[0] === "repo") return REPO_URL;
        if (args[1] === "--paginate") {
          if (record instanceof GhError) throw record;
          return record.map((line) => `${line}\n`).join("");
        }
        const login = /collaborators\/(.+)\/permission$/.exec(args[1] ?? "")?.[1];
        if (login) return `${permissions[login] ?? "read"}\n`;
        throw new GhError(`unexpected gh ${args.join(" ")}`);
      };
      return { pulls: new GitHubPulls(gh), calls };
    };
    // A branch in the repository itself only takes pushes from those who can write to it.
    expect(await pulls([]).pulls.fromWriters("/repo", { ...fork, fork: null })).toBe(true);
    const owned = pulls([change("grace", MIDDLE, HEAD), change("grace", NONE, MIDDLE)]);
    expect(await owned.pulls.fromWriters("/repo", fork)).toBe(true);
    expect(owned.calls).toContainEqual(["api", "--paginate", "repos/grace/app-fork/activity?ref=feat%2Fretries&direction=desc&per_page=100", "--jq", ".[] | {actor: .actor.login, before, after}"]);
    // A maintainer may push to a fork's branch, and is someone who can write.
    expect(await pulls([change("ada", MIDDLE, HEAD), change("grace", NONE, MIDDLE)]).pulls.fromWriters("/repo", fork)).toBe(true);
    // Someone the fork's owner let push there, a bot or a deleted account changed it.
    expect(await pulls([change("mallory", MIDDLE, HEAD), change("grace", NONE, MIDDLE)]).pulls.fromWriters("/repo", fork)).toBe(false);
    expect(await pulls([change("grace", MIDDLE, HEAD), change("mallory", NONE, MIDDLE)]).pulls.fromWriters("/repo", fork)).toBe(false);
    expect(await pulls([change(null, NONE, HEAD)]).pulls.fromWriters("/repo", fork)).toBe(false);
    // The record doesn't reach the head under review yet, or doesn't go back to the branch's creation.
    expect(await pulls([change("grace", NONE, MIDDLE)]).pulls.fromWriters("/repo", fork)).toBe(false);
    expect(await pulls([change("grace", MIDDLE, HEAD)]).pulls.fromWriters("/repo", fork)).toBe(false);
    // GitHub keeps no record to show, or the fork is gone.
    expect(await pulls([]).pulls.fromWriters("/repo", fork)).toBe(false);
    expect(await pulls(new GhError("gh: Not Found (HTTP 404)")).pulls.fromWriters("/repo", fork)).toBe(false);
    expect(await pulls([]).pulls.fromWriters("/repo", { ...fork, fork: { repository: null } })).toBe(false);
  });

  it("says a pull request GitHub doesn't have was not found", async () => {
    const { api } = fakeApi(() => ({ data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest with the number of 9." }] }));
    const pulls = new GitHubPulls(inRepo(), api);
    await expect(pulls.get("/repo", 9)).rejects.toThrow("Pull request #9 was not found on GitHub.");
    await expect(pulls.threads("/repo", 9)).rejects.toThrow("Pull request #9 was not found on GitHub.");
  });

  it("says who can push to the repository, and no when GitHub won't answer", async () => {
    const pulls = (answer: string | GhError) => new GitHubPulls(fakeGh({ "repo view": REPO_URL, "api repos/{owner}/{repo}/collaborators/grace/permission": answer }).gh);
    expect(await pulls("admin\n").canWrite("/repo", "grace")).toBe(true);
    expect(await pulls("write\n").canWrite("/repo", "grace")).toBe(true);
    expect(await pulls("read\n").canWrite("/repo", "grace")).toBe(false);
    expect(await pulls(new GhError("gh: Must have push access to view collaborator permission. (HTTP 403)")).canWrite("/repo", "grace")).toBe(false);
  });

  it("reads the changes as the comparison of the two commits the pull request names, and keeps it", async () => {
    const { api, requests } = fakeApi((request) => (request.path === "graphql" ? detail() : "the diff"));
    const pulls = new GitHubPulls(inRepo(), api);
    expect(await pulls.diff("/repo", 7)).toEqual({ patch: "the diff", headSha: HEAD });
    expect(requests[1]).toEqual({ host: "github.com", path: `repos/acme/app/compare/${BASE}...${HEAD}`, accept: "application/vnd.github.diff" });
    // Asked again, the pull request says where it stands and the comparison is the one already read.
    expect(await pulls.diff("/repo", 7)).toEqual({ patch: "the diff", headSha: HEAD });
    expect(requests.map((request) => request.path === "graphql")).toEqual([true, false, true]);
  });

  it("shares one read of the pull request between its page and its changes", async () => {
    const { api, requests } = fakeApi((request) => (request.path === "graphql" ? detail() : "the diff"));
    const pulls = new GitHubPulls(inRepo(), api);
    const [pull, diff] = await Promise.all([pulls.get("/repo", 7), pulls.diff("/repo", 7)]);
    expect(diff.headSha).toBe(pull.headSha);
    expect(requests.filter((request) => request.path === "graphql")).toHaveLength(1);
  });

  it("starts on the changes a list last saw, and reads them again once the pull request has moved on", async () => {
    const pushed = "n".repeat(40);
    const held: (() => void)[] = [];
    const { api, requests } = fakeApi((request) => {
      if (request.path !== "graphql") return `the diff to ${request.path.slice(-40, -39)}`;
      return "number" in asked(request).variables ? new Promise((resolve) => held.push(() => resolve(detail({ headRefOid: pushed })))) : { data: { repository: { pullRequests: { nodes: [node] } } } };
    });
    const pulls = new GitHubPulls(inRepo(), api);
    await pulls.list("/repo", "open");
    const diff = pulls.diff("/repo", 7);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The comparison the list knew of is asked for while the pull request has yet to answer.
    expect(requests.map((request) => request.path)).toEqual(["graphql", `repos/acme/app/compare/${BASE}...${HEAD}`, "graphql"]);
    held.splice(0).forEach((release) => release());
    expect(await diff).toEqual({ patch: "the diff to n", headSha: pushed });
  });

  it("reads conversations past the first hundred, a page at a time", async () => {
    const said = (id: string) => ({
      id,
      author: { login: "grace", avatarUrl: "https://avatars.githubusercontent.com/u/2?s=64" },
      body: "Why?",
      createdAt: "2026-09-02T10:00:00Z",
      url: `${raw.url}#${id}`,
      state: "SUBMITTED",
    });
    const thread = (id: string) => ({
      id,
      path: "src/retry.ts",
      line: 12,
      startLine: null,
      originalLine: 12,
      diffSide: "RIGHT",
      startDiffSide: null,
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [said(`${id}-1`)] },
    });
    const page = (ids: string[], endCursor: string | null) => ({
      data: { repository: { pullRequest: { reviewThreads: { nodes: ids.map(thread), pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } },
    });
    const pages = [page(["t1"], "cursor-1"), page(["t2"], null)];
    const { api, requests } = fakeApi(() => pages.shift());
    const { threads, faces } = await new GitHubPulls(inRepo(), api).threads("/repo", 7);
    expect(threads.map((conversation) => conversation.id)).toEqual(["t1", "t2"]);
    expect(faces).toEqual({ grace: "https://avatars.githubusercontent.com/u/2?s=64" });
    expect(asked(requests[0]!).variables).toEqual({ owner: "acme", repo: "app", number: 7 });
    expect(asked(requests[1]!).variables).toEqual({ owner: "acme", repo: "app", number: 7, threads: "cursor-1" });
  });

  it("reads a pull request's commits past the first hundred", async () => {
    const whole = { hasNextPage: false, endCursor: null };
    const commit = (oid: string) => ({ commit: { oid, messageHeadline: oid, committedDate: "2026-01-01T00:00:00Z", authors: { nodes: [] } } });
    const page = (oids: string[], endCursor: string | null) => ({
      data: {
        repository: {
          pullRequest: {
            author: null,
            commits: { nodes: oids.map(commit), pageInfo: { hasNextPage: endCursor !== null, endCursor } },
            comments: { nodes: [], pageInfo: whole },
            reviews: { nodes: [], pageInfo: whole },
            latestReviews: null,
            reviewRequests: null,
            statusCheckRollup: null,
            mergeable: null,
            assignees: { nodes: [] },
            milestone: null,
            mergedAt: null,
            mergedBy: null,
          },
        },
      },
    });
    const pages = [page(["a", "b"], "cursor-1"), page(["c"], null)];
    const { api, requests } = fakeApi(() => pages.shift());
    const activity = await new GitHubPulls(inRepo(), api).activity("/repo", 7);
    expect(activity.commits.map((each) => each.sha)).toEqual(["a", "b", "c"]);
    expect(asked(requests[1]!).variables).toEqual({ owner: "acme", repo: "app", number: 7, commits: "cursor-1" });
  });

  it("reads a repository with no clone on this Mac by its name, outside any folder of the project", async () => {
    const at = { repo: "acme/app" };
    const calls: { cwd: string; args: string[] }[] = [];
    const branchPage = JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, refs: { nodes: [{ name: "main" }], pageInfo: { hasNextPage: false, endCursor: null } } } } });
    const gh: GhRunner = async (cwd, args) => {
      calls.push({ cwd, args });
      return branchPage;
    };
    const { api, requests } = fakeApi((request) => {
      if (request.path !== "graphql") return "diff";
      return "number" in asked(request).variables ? detail() : { data: { repository: { pullRequests: { nodes: [node] } } } };
    });
    const pulls = new GitHubPulls(gh, api);
    expect(await pulls.list(at, "open")).toHaveLength(1);
    expect(await pulls.get(at, 7)).toMatchObject({ number: 7, viewer: "ada" });
    expect(await pulls.diff(at, 7)).toEqual({ patch: "diff", headSha: HEAD });
    expect(await pulls.branches(at)).toEqual({ branches: ["main"], defaultBranch: "main" });
    for (const request of requests) expect(request.host).toBe("github.com");
    for (const request of requests.filter((request) => request.path === "graphql")) expect(asked(request).variables).toMatchObject({ owner: "acme", repo: "app" });
    expect(requests.map((request) => request.path)).toContain(`repos/acme/app/compare/${BASE}...${HEAD}`);
    for (const { args } of calls) expect(args).toEqual(expect.arrayContaining(["owner=acme", "repo=app"]));
    // gh is never asked which repository a folder holds: there is none.
    expect(calls.some((call) => call.args[0] === "repo")).toBe(false);
    expect(new Set(calls.map((call) => call.cwd))).toEqual(new Set([os.homedir()]));
  });

  it("lists the branches a pull request can target: the default, the preferred one, then the rest by name", async () => {
    const page = (nodes: string[], endCursor: string | null, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        data: { repository: { defaultBranchRef: { name: "main" }, ...extra, refs: { nodes: nodes.map((name) => ({ name })), pageInfo: { hasNextPage: endCursor !== null, endCursor } } } },
      });
    const pages = [page(["alpha", "dev", "main"], "cursor-1", { preferred: { name: "dev" } }), page(["zeta"], null)];
    const calls: string[][] = [];
    const gh: GhRunner = async (_cwd, args) => {
      if (args[0] === "repo") return REPO_URL;
      calls.push(args);
      return pages.shift()!;
    };
    expect(await new GitHubPulls(gh).branches("/repo", "dev")).toEqual({ branches: ["main", "dev", "alpha", "zeta"], defaultBranch: "main" });
    expect(calls[0]).toEqual(expect.arrayContaining(["owner={owner}", "repo={repo}", "prefer=refs/heads/dev", "checkPrefer=true"]));
    expect(calls[0]!.some((arg) => arg.startsWith("after="))).toBe(false);
    expect(calls[1]).toEqual(expect.arrayContaining(["checkPrefer=false", "after=cursor-1"]));
  });

  it("tells a missing branch from a failure to check", async () => {
    const pulls = (answer: string | GhError) => new GitHubPulls(fakeGh({ "repo view": REPO_URL, [`api repos/{owner}/{repo}/branches/${encodeURIComponent("release/2.x")}`]: answer }).gh);
    expect(await pulls("").hasBranch("/repo", "release/2.x")).toBe(true);
    expect(await pulls(new GhError("gh: Branch not found (HTTP 404)")).hasBranch("/repo", "release/2.x")).toBe(false);
    await expect(pulls(new GhError("To get started with GitHub CLI, please run:  gh auth login")).hasBranch("/repo", "release/2.x")).rejects.toThrow("Sign in to GitHub first");
  });

  it("posts a review to the pull request's own repository", async () => {
    const { gh, calls } = fakeGh({ "api --method": JSON.stringify({ html_url: "https://github.com/acme/app/pull/7#pullrequestreview-1" }) });
    const posted = await new GitHubPulls(gh).submitReview("/repo", raw.url, { commitId: "c".repeat(40), event: "comment", body: "Looks close.", comments: [] });
    expect(posted.url).toBe("https://github.com/acme/app/pull/7#pullrequestreview-1");
    expect(calls[0]!.args).toEqual(["api", "--method", "POST", "repos/acme/app/pulls/7/reviews", "--input", "-"]);
    expect(JSON.parse(calls[0]!.input!)).toEqual({ commit_id: "c".repeat(40), event: "COMMENT", body: "Looks close.", comments: [] });
  });

  it("asks a GitHub Enterprise checkout's own host, and github.com's without naming it", async () => {
    const answers = {
      "repo view": "https://github.example.com/acme/app\n",
      "api graphql": JSON.stringify({ data: { search: { nodes: [] } } }),
      "api repos/{owner}/{repo}/assignees?per_page=100": "[]",
      "api user": "ada\n",
    };
    const enterprise = fakeGh(answers);
    const direct = fakeApi(() => ({ data: { search: { nodes: [] } } }));
    const pulls = new GitHubPulls(enterprise.gh, direct.api);
    await pulls.list("/repo", "draft");
    expect(direct.requests[0]).toMatchObject({ host: "github.example.com", path: "graphql" });
    await pulls.choices("/repo", "assignees");
    expect(await pulls.viewer("/repo")).toBe("ada");
    // Where only gh gets through, it is told the host too.
    await new GitHubPulls(enterprise.gh, unreachable).list("/repo", "draft");
    const api = enterprise.calls.filter((call) => call.args[0] === "api");
    expect(api).toHaveLength(3);
    for (const call of api) expect(call.args.slice(-2)).toEqual(["--hostname", "github.example.com"]);
    const dotcom = fakeGh({ ...answers, "repo view": REPO_URL });
    await new GitHubPulls(dotcom.gh, unreachable).list("/repo", "draft");
    expect(asked({ body: JSON.parse(dotcom.calls.at(-1)!.input!) }).variables).toEqual({ q: "repo:acme/app is:pr is:open draft:true sort:created-desc" });
    expect(dotcom.calls.flatMap((call) => call.args)).not.toContain("--hostname");
    // Outside a checkout there is no repository to ask about; the login is gh's own host's.
    const home = fakeGh({ "api user": "ada\n" });
    expect(await new GitHubPulls(home.gh).viewer("/home/ada")).toBe("ada");
    expect(home.calls.at(-1)!.args).toEqual(["api", "user", "--jq", ".login"]);
  });

  it("runs at most eight gh processes at once, starting the rest in turn", async () => {
    let running = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const gh: GhRunner = async (_cwd, args) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return args[0] === "repo" ? REPO_URL : EMPTY_LIST;
    };
    const pulls = new GitHubPulls(gh, unreachable);
    const lists = Array.from({ length: 20 }, () => pulls.list("/repo", "open"));
    while (releases.length > 0 || running > 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      releases.splice(0).forEach((release) => release());
    }
    expect(await Promise.all(lists)).toHaveLength(20);
    expect(most).toBe(8);
  });

  it("reads a pull request without waiting behind the list page's reads", async () => {
    const held: (() => void)[] = [];
    const gh: GhRunner = async (_cwd, args, input) => {
      if (args[0] === "repo") return REPO_URL;
      if ("number" in asked({ body: JSON.parse(input!) }).variables) return JSON.stringify(detail());
      await new Promise<void>((resolve) => held.push(resolve));
      return EMPTY_LIST;
    };
    const pulls = new GitHubPulls(gh, unreachable);
    const lists = Array.from({ length: 20 }, () => pulls.list("/repo", "open"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(held).toHaveLength(8);
    // Twelve lists still wait their turn, and the pull request comes back all the same.
    expect(await pulls.get("/repo", 7)).toMatchObject({ number: 7, viewer: "ada" });
    while (held.length > 0) {
      held.splice(0).forEach((release) => release());
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(await Promise.all(lists)).toHaveLength(20);
  });

  it("says what to do instead of repeating gh's output", async () => {
    const signedOut = fakeGh({ "repo view": new GhError("To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.") });
    await expect(new GitHubPulls(signedOut.gh, unreachable).list("/repo", "open")).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
    await expect(new GitHubPulls(signedOut.gh, unreachable).get("/repo", 7)).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
    await expect(new GitHubPulls(signedOut.gh, unreachable).diff("/repo", 7)).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
    const refused = fakeApi(() => new GhError("Bad credentials (HTTP 401)", JSON.stringify({ message: "Bad credentials" })));
    await expect(new GitHubPulls(inRepo(), refused.api).get("/repo", 7)).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
    const large = fakeApi((request) => (request.path === "graphql" ? detail() : new GhError("Sorry, the diff exceeded the maximum number of lines (20000) (HTTP 406)")));
    await expect(new GitHubPulls(inRepo(), large.api).diff("/repo", 7)).rejects.toThrow("Pull request #7 is too large for GitHub to send as one diff. Review it on GitHub.");
    const own = fakeGh({ "api --method": new GhError("gh: Unprocessable Entity (HTTP 422)", JSON.stringify({ message: "Unprocessable Entity", errors: ["Can not approve your own pull request"] })) });
    await expect(new GitHubPulls(own.gh).submitReview("/repo", raw.url, { commitId: "c".repeat(40), event: "approve", body: "", comments: [] })).rejects.toThrow(
      "GitHub: Can not approve your own pull request",
    );
  });
});

describe("pull request checkout", () => {
  let root: string;
  let upstream: string;
  let head: string;
  let base: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "openorc-pull-"));
    upstream = path.join(root, "upstream");
    const clone = path.join(root, "clone");
    await git(root, ["init", "-q", "-b", "main", upstream]);
    await git(upstream, ["config", "user.email", "test@example.com"]);
    await git(upstream, ["config", "user.name", "Test"]);
    await writeFile(path.join(upstream, "app.ts"), "export const retries = 0;\n");
    base = await commitAll(upstream, "init");
    await git(upstream, ["checkout", "-q", "-b", "feat/retries"]);
    await writeFile(path.join(upstream, "app.ts"), "export const retries = 3;\n");
    head = await commitAll(upstream, "retries");
    await git(upstream, ["checkout", "-q", "main"]);
    // GitHub publishes every pull request's head under refs/pull/<number>/head.
    await git(upstream, ["update-ref", "refs/pull/7/head", head]);
    await git(root, ["clone", "-q", "--single-branch", "--branch", "main", upstream, clone]);
    // The clone knows the upstream by its GitHub address; fetches go to the local copy.
    await git(clone, ["remote", "set-url", "origin", "https://github.com/acme/app.git"]);
    await git(clone, ["config", "url." + upstream + ".insteadOf", "https://github.com/acme/app.git"]);
    await git(clone, ["remote", "add", "fork", "git@github.com:ada/app.git"]);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("fetches from the remote that points at the pull request's repository", async () => {
    const clone = path.join(root, "clone");
    expect(await pullRequestSource(clone, "https://github.com/acme/app/pull/7")).toBe("origin");
    expect(await pullRequestSource(clone, "https://github.com/other/app/pull/1")).toBe("https://github.com/other/app.git");
  });

  it("checks the head out detached, leaving branches and the checkout alone", async () => {
    const clone = path.join(root, "clone");
    const branchesBefore = (await git(clone, ["branch", "--list"])).stdout;
    await fetchPullRequest(clone, { source: "origin", number: 7, baseRefName: "main", commits: [head, base] });
    const copy = path.join(root, "review-7");
    await worktree.addDetached(clone, { path: copy, commit: head });
    expect((await git(copy, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
    expect((await git(copy, ["symbolic-ref", "--quiet", "HEAD"], { okCodes: [0, 1] })).code).toBe(1);
    expect((await git(clone, ["branch", "--list"])).stdout).toBe(branchesBefore);
    expect((await git(clone, ["rev-parse", "HEAD"])).stdout.trim()).toBe(base);
  });

  it("refuses a head that moved after gh described it", async () => {
    const clone = path.join(root, "clone");
    await expect(fetchPullRequest(clone, { source: "origin", number: 7, baseRefName: "main", commits: ["f".repeat(40)] })).rejects.toThrow("The pull request changed while it was loading.");
  });
});
