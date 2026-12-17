import { expect, test } from "vitest";
import { GitError } from "./exec.js";
import { GhError, GitHubPulls, type GhRunner } from "./github.js";
import type { GitHubApi, GitHubRequest } from "./github-api.js";

/** gh in three checkouts: two of acme/app, one of acme/site, and a folder it names no repository for. */
const gh: GhRunner = async (cwd, args) => {
  if (args[0] !== "repo") throw new GhError(`unexpected gh ${args.join(" ")}`);
  if (cwd === "/elsewhere") throw new GhError("no git remotes found");
  return `https://github.com/acme/${cwd === "/site" ? "site" : "app"}\n`;
};

const check = (conclusion: string | null) => ({ __typename: "CheckRun", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion });
const pull = (number: number, fields: object = {}) => ({
  number,
  title: `Pull ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  isDraft: false,
  updatedAt: "2026-12-08T10:00:00Z",
  reviewDecision: null,
  mergeable: "MERGEABLE",
  author: { login: "ada" },
  reviewRequests: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
  ...fields,
});

function github(data: object | null, errors?: object[]) {
  const requests: GitHubRequest[] = [];
  const api: GitHubApi = async (request) => {
    requests.push(request);
    return JSON.stringify({ data, errors });
  };
  return { requests, pulls: new GitHubPulls(gh, api) };
}

test("several repositories' open pull requests are one request, each told where it was asked", async () => {
  const rollup = { contexts: { nodes: [check("SUCCESS"), check(null), check("FAILURE"), { __typename: "StatusContext", state: "SUCCESS" }] } };
  const { pulls, requests } = github({
    viewer: { login: "ada" },
    r0: { pullRequests: { totalCount: 31, nodes: [pull(7, { commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] }, reviewDecision: "APPROVED" })] } },
    r1: {
      pullRequests: {
        totalCount: 1,
        nodes: [pull(2, { author: { login: "grace" }, isDraft: true, mergeable: "CONFLICTING", reviewRequests: { nodes: [{ requestedReviewer: {} }, { requestedReviewer: { login: "ada" } }] } })],
      },
    },
  });
  const [app, site, again] = await pulls.openPulls(["/app", "/site", "/app-copy"]);
  expect(requests).toHaveLength(1);
  expect((requests[0]!.body as { variables: object }).variables).toEqual({ o0: "acme", n0: "app", o1: "acme", n1: "site" });
  expect(app).toMatchObject({ repository: "github.com/acme/app", total: 31 });
  expect(app!.pulls[0]).toMatchObject({
    number: 7,
    yours: true,
    askedOfYou: false,
    reviewDecision: "approved",
    mergeable: true,
    checks: ["passed", "running", "failed", "passed"],
    updatedAt: Date.parse("2026-12-08T10:00:00Z"),
  });
  expect(site!.pulls[0]).toMatchObject({ number: 2, yours: false, askedOfYou: true, isDraft: true, mergeable: false, checks: [] });
  expect(again).toEqual(app);
});

test("a repository GitHub won't show, or a folder with none, leaves the others told", async () => {
  const { pulls } = github({ viewer: { login: "ada" }, r0: null, r1: { pullRequests: { totalCount: 0, nodes: [] } } }, [{ message: "Could not resolve to a Repository" }]);
  expect(await pulls.openPulls(["/app", "/elsewhere", "/site"])).toEqual([null, null, { repository: "github.com/acme/site", total: 0, pulls: [] }]);
});

test("what gh reports as a failure is still read for the repositories it answered", async () => {
  const answer = JSON.stringify({ data: { viewer: null, r0: { pullRequests: { totalCount: 1, nodes: [pull(7)] } } }, errors: [{ message: "Resource not accessible" }] });
  const pulls = new GitHubPulls(gh, async () => Promise.reject(new GhError("gh: Resource not accessible", answer)));
  const [app] = await pulls.openPulls(["/app"]);
  expect(app).toMatchObject({ total: 1, pulls: [{ number: 7, yours: false, askedOfYou: false }] });
  await expect(new GitHubPulls(gh, async () => Promise.reject(new GhError("HTTP 502"))).openPulls(["/app"])).rejects.toThrow();
});

test("a host that can't be asked leaves its repositories untold and the other hosts' as they are", async () => {
  const twoHosts: GhRunner = async (cwd) => (cwd === "/internal" ? "https://git.example.com/acme/internal\n" : "https://github.com/acme/app\n");
  const api: GitHubApi = async ({ host }) => {
    if (host !== "github.com") throw new GhError("HTTP 502");
    return JSON.stringify({ data: { viewer: { login: "ada" }, r0: { pullRequests: { totalCount: 1, nodes: [pull(7)] } } } });
  };
  const [internal, app] = await new GitHubPulls(twoHosts, api).openPulls(["/internal", "/app"]);
  expect(internal).toBeNull();
  expect(app).toMatchObject({ repository: "github.com/acme/app", total: 1 });
});

test("gh signed out says so in place of an empty answer, while a folder with no repository, or a folder that is gone, has none to tell", async () => {
  // Signed out, gh exits with 4, which its runner reports as a command that failed.
  const signedOut: GhRunner = async (cwd, args) => Promise.reject(new GitError(["gh", ...args], cwd, 4, "To get started with GitHub CLI, please run:  gh auth login\n"));
  const gone: GhRunner = async (cwd, args) => Promise.reject(new GitError(["gh", ...args], cwd, null, ""));
  const unasked: GitHubApi = async () => Promise.reject(new Error("GitHub was asked"));
  await expect(new GitHubPulls(signedOut, unasked).openPulls(["/app", "/site"])).rejects.toThrow("Sign in to GitHub first: run gh auth login in a terminal.");
  expect(await new GitHubPulls(gh, unasked).openPulls(["/elsewhere"])).toEqual([null]);
  expect(await new GitHubPulls(gone, unasked).openPulls(["/deleted"])).toEqual([null]);
});

test("GitHub refusing the whole request says why, rather than that nothing is open", async () => {
  const limited = '{"message":"API rate limit exceeded for user ID 1.","documentation_url":"https://docs.github.com/rest"}';
  const refused = new GitHubPulls(gh, async () => Promise.reject(new GhError("API rate limit exceeded for user ID 1. (HTTP 403)", limited)));
  await expect(refused.openPulls(["/app", "/site"])).rejects.toThrow("GitHub: API rate limit exceeded for user ID 1.");
  // GitHub's GraphQL API can say the same with no data in an answer it otherwise sends as fine.
  await expect(github(null, [{ type: "RATE_LIMITED", message: "API rate limit already exceeded for user ID 1." }]).pulls.openPulls(["/app"])).rejects.toThrow(
    "GitHub: API rate limit already exceeded for user ID 1.",
  );
});
