import type {
  PullRequestActivity,
  PullRequestBranches,
  PullRequestCounts,
  PullRequestDetail,
  PullRequestChoice,
  PullRequestChoiceKind,
  PullRequestLabel,
  PullRequestNarrowing,
  PullRequestReviewDecision,
  PullRequestReviewEvent,
  PullRequestSide,
  PullRequestState,
  PullRequestStateFilter,
  PullRequestSummary,
  PullRequestThreads,
} from "@openorc/protocol";
import { PullRequestProjectRef, SearchName } from "@openorc/protocol";
import os from "node:os";
import { GitError } from "./exec.js";
import { GhError, githubErrorReason, hostname, runGh, type GhRunner } from "./gh.js";
import { directApi, orThroughGh, type GitHubApi } from "./github-api.js";
import { openPullsQuery, openPullsVariables, repositoryOpenPulls, type RawOpenPulls, type RepositoryOpenPulls } from "./open-pulls.js";
import { pullRequestRepository } from "./pull-request-source.js";
import { ACTIVITY_LISTS, ACTIVITY_QUERY, pullRequestActivity, type PagedLists, type RawActivity } from "./pull-request-activity.js";
import { STATES, isNarrowed, searchQuery } from "./pull-request-search.js";
import { THREAD_LISTS, THREADS_QUERY, pullRequestThreads, type RawThreads } from "./pull-request-threads.js";

export { GhError, githubErrorReason, type GhRunner } from "./gh.js";

const LIST_LIMIT = "50";
/** Labels a filter offers, by name. GitHub's own picker pages; few repositories come near this. */
const LABEL_LIMIT = "500";
/** Open issues read at once: enough to see what a repository's people are asking for. */
const ISSUE_LIMIT = "20";
/** Comparisons kept, newest last. One is its two commits' whole diff, and never changes. */
const KEPT_COMPARISONS = 12;
/** Pages of a hundred a pull request's comments, reviews, checks or conversations are read to. */
const LIST_PAGES = 10;
/** Pages of 100 branches a target picker reads before it stops. */
const BRANCH_PAGES = 10;
/**
 * gh processes the list page's reads run at once in one GitHubPulls. A page of many projects asks for lists, counts and
 * filter choices for each at the same moment; the rest wait their turn rather than all reaching GitHub, and its limits,
 * together.
 */
const GH_PROCESSES = 8;

/** `gh`, with at most `most` of its processes running at once and the rest started in the order they were asked for. */
function limitedGh(gh: GhRunner, most: number): GhRunner {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (cwd, args, input) => {
    if (running >= most) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await gh(cwd, args, input);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/**
 * Where gh finds a repository's pull requests: a clone's folder on this Mac, or, for a project with no folder here, its
 * `owner/name` on GitHub, which gh is told with `--repo`.
 */
export type PullsAt = string | { repo: string };
const cwdOf = (at: PullsAt): string => (typeof at === "string" ? at : os.homedir());
const repoFlag = (at: PullsAt): string[] => (typeof at === "string" ? [] : ["--repo", at.repo]);

/** A checkout's repository as gh resolves it: `owner/name`, and the host it is on. */
interface Repository {
  name: string;
  host: string;
}

/** The repository in the URL `gh repo view` prints, such as https://github.example.com/acme/app. */
function repositoryAt(url: string): Repository {
  const match = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+?)\/?$/.exec(url.trim());
  if (!match) throw new Error(`gh named no repository here: ${url.trim()}`);
  return { host: match[1]!.toLowerCase(), name: match[2]! };
}

/**
 * The repository's branches by name, a page at a time, with its default branch and, when asked, whether `prefer`
 * exists. GitHub can't sort branches by activity. `{owner}` and `{repo}` are the repository gh opens pull requests in.
 */
const BRANCHES_QUERY = `query($owner: String!, $repo: String!, $after: String, $prefer: String!, $checkPrefer: Boolean!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    preferred: ref(qualifiedName: $prefer) @include(if: $checkPrefer) { name }
    refs(refPrefix: "refs/heads/", first: 100, after: $after, orderBy: { field: ALPHABETICAL, direction: ASC }) {
      nodes { name }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface RawBranchPage {
  data: {
    repository: {
      defaultBranchRef: { name: string } | null;
      preferred?: { name: string } | null;
      refs: { nodes: { name: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
    };
  };
}

/** The states the repository's own list shows unfiltered, as GitHub names them. It has no drafts alone, so those are a search. */
const plainStates: Partial<Record<PullRequestStateFilter, string>> = { open: "[OPEN]", merged: "[MERGED]", closed: "[CLOSED]", any: "[OPEN, CLOSED, MERGED]" };

/**
 * The fields a list shows, and the two commits a pull request's changes run between, so its page can ask for them
 * the moment it opens. gh's own list can't count comments: it reads every one, and only the conversation's.
 */
const LIST_FIELDS = `number title url author { __typename login } state isDraft headRefName baseRefName headRefOid baseRefOid createdAt updatedAt
        additions deletions changedFiles reviewDecision totalCommentsCount labels(first: 20) { nodes { name color description } }`;

/**
 * The repository's own pull requests in some states. `states` is written into the query as it is, so it is only ever
 * one of `plainStates`, never anything a user typed.
 */
const repositoryQuery = (states: string) => `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: ${states}, first: ${LIST_LIMIT}, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { ${LIST_FIELDS} }
    }
  }
}`;

/**
 * GitHub's advanced search, which takes OR and parentheses, for the fields a list shows. gh's own list can't ask for
 * one author or another: two `author:` terms there mean both.
 */
const SEARCH_QUERY = `query($q: String!) {
  search(query: $q, type: ISSUE_ADVANCED, first: ${LIST_LIMIT}) {
    nodes {
      ... on PullRequest {
        ${LIST_FIELDS}
      }
    }
  }
}`;

/** How many pull requests each state holds, every count its own search in one request. */
const COUNTS_QUERY = `query(${STATES.map((state) => `$${state}: String!`).join(", ")}) {
  ${STATES.map((state) => `${state}: search(query: $${state}, type: ISSUE_ADVANCED, first: 0) { issueCount }`).join("\n  ")}
}`;

/** One pull request with what its page leads with, and the account gh is signed in as, which posts its reviews. */
const DETAIL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { ${LIST_FIELDS} body isCrossRepository headRepository { nameWithOwner } }
  }
}`;

/** A pull request as a GraphQL list gives it: its author with their kind, its labels one page of a connection. */
type RawListNode = Omit<RawPullRequest, "author" | "labels"> & {
  author: { __typename: string; login: string } | null;
  labels?: { nodes: RawLabel[] } | null;
  /** GitHub's schema lets this be null; a list shows none then. */
  totalCommentsCount: number | null;
  headRefOid: string;
  baseRefOid: string;
};

interface RawDetail {
  viewer: { login: string } | null;
  repository: { pullRequest: RawListNode & { body: string | null; isCrossRepository: boolean; headRepository: { nameWithOwner: string } | null } };
}

/** One change GitHub recorded to a branch: who made it, if they still have an account, and the commits it moved the branch between. */
interface BranchChange {
  actor: string | null;
  before: string;
  after: string;
}

/** Where a branch stood before GitHub's record of its creation. */
const NO_COMMIT = "0".repeat(40);

/** The two commits a pull request's changes run between. */
interface Ends {
  baseSha: string;
  headSha: string;
}

/** The author as gh names them: anyone but a user, such as an app, is `app/<login>`, as a search asks for them. */
const listedAuthor = (author: RawListNode["author"]) => (author && author.__typename !== "User" ? { login: `app/${author.login}` } : author);

/** Anything the search finds that isn't a pull request comes back without its fields. */
interface RawSearch {
  search: { nodes: Partial<RawListNode>[] };
}

interface RawRepositoryPulls {
  repository: { pullRequests: { nodes: RawListNode[] } };
}

/** A repository's `owner/name` as the two variables a query of it takes. */
function named(repository: string): { owner: string; repo: string } {
  const [owner = "", repo = ""] = repository.split("/");
  return { owner, repo };
}

const listedPullRequest = (node: RawListNode): PullRequestSummary => ({
  ...pullRequestSummary({ ...node, author: listedAuthor(node.author), labels: node.labels?.nodes ?? [] }),
  comments: node.totalCommentsCount ?? 0,
});

/** The projects linked to the repository, which GitHub's Projects filter offers. Reading them needs gh's read:project scope. */
const PROJECTS_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    projectsV2(first: 50, orderBy: { field: TITLE, direction: ASC }) {
      nodes { number title owner { ... on Organization { login } ... on User { login } } }
    }
  }
}`;

interface RawProjects {
  data: { repository: { projectsV2: { nodes: { number: number; title: string; owner: { login?: string } }[] } } };
}

const byName = (a: PullRequestChoice, b: PullRequestChoice) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

interface RawPullRequest {
  number: number;
  title: string;
  url: string;
  author: { login: string } | null;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: string | null;
  labels: RawLabel[] | null;
}

interface RawLabel {
  name: string;
  color?: string | null;
  description?: string | null;
}

const label = (raw: RawLabel): PullRequestLabel => ({ name: raw.name, color: raw.color ?? "", description: raw.description ?? "" });

/** An open issue as a list names it: what it is about, where its page is and when it last changed, never what was written in it. */
export interface OpenIssue {
  number: number;
  title: string;
  /** Its page on GitHub. */
  url: string;
  labels: string[];
  updatedAt: number;
}

interface RawIssue {
  number: number;
  title: string;
  url: string;
  labels: RawLabel[] | null;
  updatedAt: string;
}

const decisions: Record<string, PullRequestReviewDecision> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" };

/** A pull request as gh's JSON describes it, in the app's own terms. A deleted account reads as GitHub's "ghost". */
export function pullRequestSummary(raw: RawPullRequest): Omit<PullRequestSummary, "comments"> {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: raw.author?.login ?? "ghost",
    state: raw.state.toLowerCase() as PullRequestState,
    isDraft: raw.isDraft,
    headRefName: raw.headRefName,
    baseRefName: raw.baseRefName,
    createdAt: Date.parse(raw.createdAt),
    updatedAt: Date.parse(raw.updatedAt),
    additions: raw.additions,
    deletions: raw.deletions,
    changedFiles: raw.changedFiles,
    reviewDecision: decisions[raw.reviewDecision ?? ""] ?? null,
    labels: (raw.labels ?? []).map(label),
  };
}

/**
 * The data of a GraphQL answer, which may come with errors about part of it. An answer with none, such as GitHub's
 * refusal of the token or of a spent rate limit, rejects with `failure`.
 */
function graphqlData<T>(answer: string, failure: unknown): T {
  let data: T | null | undefined;
  try {
    data = (JSON.parse(answer) as { data?: T | null }).data;
  } catch {
    data = null;
  }
  if (!data) throw failure;
  return data;
}

/** gh's words for a folder that is no checkout of a GitHub repository. */
const NO_REPOSITORY = /none of the git remotes|no git remotes found|not a git repository/i;

/**
 * Turns gh's failures into what the user can do about them. gh prints several
 * paragraphs for a missing login; the remedy is one sentence.
 */
function ghFailure(error: unknown, subject: string): Error {
  if (!(error instanceof GhError || error instanceof GitError)) return error instanceof Error ? error : new Error(String(error));
  const text = error.stderr.trim();
  if (/gh auth login|HTTP 401/.test(text)) return new Error("Sign in to GitHub first: run gh auth login in a terminal.");
  if (NO_REPOSITORY.test(text)) return new Error("This project has no GitHub remote.");
  if (/could not resolve to a pullrequest/i.test(text)) return new Error(`${subject} was not found on GitHub.`);
  if (/HTTP 406|diff exceeded|too large|too long to generate/i.test(text)) return new Error(`${subject} is too large for GitHub to send as one diff. Review it on GitHub.`);
  const reason = error instanceof GhError ? githubErrorReason(error.stdout) : null;
  if (reason) return new Error(`GitHub: ${reason}`);
  if (!text) return new Error(`gh could not read ${subject.toLowerCase()}. Check that the GitHub CLI is installed and signed in.`);
  return new Error(text.split("\n").find((line) => line.trim().length > 0)!);
}

export interface ReviewSubmission {
  commitId: string;
  event: PullRequestReviewEvent;
  body: string;
  comments: { path: string; startLine: number | null; startSide: PullRequestSide | null; line: number; side: PullRequestSide; body: string }[];
}

const reviewEvents: Record<PullRequestReviewEvent, string> = { comment: "COMMENT", approve: "APPROVE", request_changes: "REQUEST_CHANGES" };
const githubSide = (side: PullRequestSide) => (side === "old" ? "LEFT" : "RIGHT");

/** The review GitHub's API takes: one request carries the verdict, the summary and every line comment. */
export function reviewPayload(review: ReviewSubmission): Record<string, unknown> {
  return {
    commit_id: review.commitId,
    event: reviewEvents[review.event],
    ...(review.body.trim() ? { body: review.body } : {}),
    comments: review.comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: githubSide(comment.side),
      ...(comment.startLine !== null && comment.startSide !== null ? { start_line: comment.startLine, start_side: githubSide(comment.startSide) } : {}),
      body: comment.body,
    })),
  };
}

/**
 * One repository's pull requests on GitHub, as the user's own gh sees them. What a page waits on is asked of GitHub's
 * API directly, signed with gh's token; everything else, and anything the direct way can't reach, goes through gh.
 */
export class GitHubPulls {
  /** Each checkout's repository, by path. */
  private readonly repositories = new Map<string, Promise<Repository>>();
  /** gh for what someone is waiting on: a review to post, the branches to open a pull request against. */
  private readonly gh: GhRunner;
  /**
   * gh for the list page's reads, many projects at a time: lists, counts and filter choices. Only `GH_PROCESSES` run at
   * once, and the rest queue among themselves, never in front of `gh`.
   */
  private readonly listing: GhRunner;
  /** GitHub's API for one pull request's page, and for the list page; each falls back to its own gh. */
  private readonly ask: GitHubApi;
  private readonly askListing: GitHubApi;
  /** Reads of one pull request under way, so its page and its diff share one. */
  private readonly reading = new Map<string, Promise<PullRequestDetail>>();
  /** The two commits each pull request was last seen between, in a list or on its own. */
  private readonly ends = new Map<string, Ends>();
  /** Comparisons by repository and commits, the most recently used last. */
  private readonly comparisons = new Map<string, Promise<string>>();

  constructor(gh: GhRunner = runGh, direct: GitHubApi = directApi(gh)) {
    this.gh = gh;
    this.listing = limitedGh(gh, GH_PROCESSES);
    this.ask = orThroughGh(direct, gh);
    this.askListing = orThroughGh(direct, this.listing);
  }

  /**
   * One list. Open, merged, closed or every pull request with nothing else asked is the repository's own list, which
   * shows a pull request the moment it changes. Drafts, any filter or another order make it one GitHub search, which can
   * take a few seconds to see a new one.
   */
  async list(at: PullsAt, state: PullRequestStateFilter, narrowing: PullRequestNarrowing = {}): Promise<PullRequestSummary[]> {
    const plain = plainStates[state];
    const read =
      plain && !isNarrowed(narrowing)
        ? this.graphql<RawRepositoryPulls>(at, repositoryQuery(plain), named, "list").then((data) => data.repository.pullRequests.nodes)
        : this.graphql<RawSearch>(at, SEARCH_QUERY, (repository) => ({ q: searchQuery(repository, state, narrowing) }), "list").then((data) =>
            data.search.nodes.filter((node): node is RawListNode => typeof node.number === "number"),
          );
    const nodes = await read.catch((error: unknown) => {
      throw ghFailure(error, "Pull requests");
    });
    const { host, name } = await this.repository(at, this.listing);
    for (const node of nodes) this.ends.set(`${host}/${name}#${node.number}`, { baseSha: node.baseRefOid, headSha: node.headRefOid });
    return nodes.map(listedPullRequest);
  }

  /** How many pull requests each state holds under the same filters. The order searched for changes no count. */
  async counts(at: PullsAt, narrowing: PullRequestNarrowing = {}): Promise<PullRequestCounts> {
    const { sort: _sort, ...filters } = narrowing;
    const queries = (repository: string) => Object.fromEntries(STATES.map((state) => [state, searchQuery(repository, state, filters)]));
    const data = await this.graphql<Record<PullRequestStateFilter, { issueCount: number }>>(at, COUNTS_QUERY, queries, "list").catch((error: unknown) => {
      throw ghFailure(error, "Pull request counts");
    });
    return Object.fromEntries(STATES.map((state) => [state, data[state].issueCount])) as PullRequestCounts;
  }

  /**
   * One GraphQL request on the checkout's repository, whose `owner/name` its variables are made from. Answers with the
   * request's data. gh fails a request GitHub answered with errors; asked directly, GitHub says so in the answer.
   */
  private async graphql<T>(at: PullsAt, query: string, variables: (repository: string) => Record<string, unknown>, page: "list" | "pull" = "pull"): Promise<T> {
    const { name, host } = await this.repository(at, page === "list" ? this.listing : this.gh);
    const ask = page === "list" ? this.askListing : this.ask;
    const answer = JSON.parse(await ask({ host, path: "graphql", body: { query, variables: variables(name) } })) as { data: T; errors?: { message: string }[] };
    if (answer.errors?.length) throw new GhError(answer.errors.map((error) => error.message).join(" "), JSON.stringify(answer));
    return answer.data;
  }

  /**
   * A pull request read with `query`, each of its `lists` to its end: a list's cursor is the query's variable of the
   * same name, and a page past a list's end is empty.
   */
  private async pull<T>(at: PullsAt, number: number, query: string, lists: PagedLists<T>): Promise<T> {
    const cursors: Record<string, string> = {};
    let whole: T | null = null;
    for (let page = 0; page < LIST_PAGES; page += 1) {
      const data = await this.graphql<{ repository: { pullRequest: T } }>(at, query, (repository) => ({ ...named(repository), number, ...cursors })).catch((error: unknown) => {
        throw ghFailure(error, `Pull request #${number}`);
      });
      const read = data.repository.pullRequest;
      const first = whole === null;
      whole ??= read;
      let more = false;
      for (const [name, list] of Object.entries(lists)) {
        const part = list(read);
        if (!first) list(whole)?.nodes.push(...(part?.nodes ?? []));
        if (part?.pageInfo.endCursor) cursors[name] = part.pageInfo.endCursor;
        more ||= part?.pageInfo.hasNextPage === true;
      }
      if (!more) break;
    }
    return whole!;
  }

  /**
   * `gh api` about the repository, asked of the host it is on, through `gh` unless told otherwise. gh fills `{owner}` and
   * `{repo}` only inside a clone, so for a repository named by `owner/name` they are filled here.
   */
  private async api(at: PullsAt, args: string[], gh: GhRunner = this.gh): Promise<string> {
    const { name, host } = await this.repository(at, gh);
    const [owner = "", repo = ""] = name.split("/");
    const filled = typeof at === "string" ? args : args.map((arg) => arg.replaceAll("{owner}", owner).replaceAll("{repo}", repo));
    return gh(cwdOf(at), ["api", ...filled, ...hostname(host)]);
  }

  /**
   * The repository gh works with in a checkout, read once through whichever gh asks first. A failed read is tried
   * again the next time.
   */
  private repository(at: PullsAt, gh: GhRunner = this.gh): Promise<Repository> {
    // A repository named on its own is on github.com, where a project with no folder here comes from.
    if (typeof at !== "string") return Promise.resolve({ name: at.repo, host: "github.com" });
    const cwd = at;
    const known = this.repositories.get(cwd);
    if (known) return known;
    const read = gh(cwd, ["repo", "view", "--json", "url", "--jq", ".url"]).then(repositoryAt);
    this.repositories.set(cwd, read);
    read.catch(() => this.repositories.delete(cwd));
    return read;
  }

  /** What one of GitHub's filters offers for the repository. */
  async choices(at: PullsAt, kind: PullRequestChoiceKind): Promise<PullRequestChoice[]> {
    if (kind === "labels") return this.labels(at);
    if (kind === "assignees") return this.assignees(at);
    if (kind === "milestones") return this.milestones(at);
    return this.projects(at);
  }

  private async labels(at: PullsAt): Promise<PullRequestChoice[]> {
    const out = await this.listing(cwdOf(at), ["label", "list", ...repoFlag(at), "--sort", "name", "--order", "asc", "--limit", LABEL_LIMIT, "--json", "name,color,description"]).catch(
      (error: unknown) => {
        throw ghFailure(error, "The repository's labels");
      },
    );
    return (JSON.parse(out) as RawLabel[])
      .filter((raw) => SearchName.safeParse(raw.name).success)
      .map(label)
      .map(({ name, color, description }) => ({ value: name, name, color, ...(description ? { detail: description } : {}) }));
  }

  /**
   * What is open in several repositories, asked in one request a host: each one's count and its latest changed pull
   * requests with their checks, in the order asked, under the repository it was read from. Null for a checkout gh
   * names no repository for, for a repository GitHub won't show this account, and for one that could not be asked
   * while another was. Rejects with why when nothing was read and something could not be asked, as with gh signed out.
   */
  async openPulls(ats: PullsAt[]): Promise<((RepositoryOpenPulls & { repository: string }) | null)[]> {
    const unasked: unknown[] = [];
    const found = await Promise.all(
      ats.map((at) =>
        this.repository(at, this.listing).catch((error: unknown) => {
          // A folder that is no checkout of a GitHub repository has none to tell. Any other word from gh is GitHub not asked.
          const said = error instanceof GhError || error instanceof GitError ? error.stderr.trim() : "";
          if (said && !NO_REPOSITORY.test(said)) unasked.push(ghFailure(error, "Pull requests"));
          return null;
        }),
      ),
    );
    const hosts = new Map<string, Set<string>>();
    for (const repository of found) if (repository) hosts.set(repository.host, (hosts.get(repository.host) ?? new Set()).add(repository.name));
    const read = new Map<string, RepositoryOpenPulls | null>();
    const answers = await Promise.allSettled(
      [...hosts].map(async ([host, asked]) => {
        const names = [...asked];
        const data = await this.askListing({ host, path: "graphql", body: { query: openPullsQuery(names.length), variables: openPullsVariables(names) } })
          .then(
            (answer) => graphqlData<RawOpenPulls>(answer, new GhError("", answer)),
            // GitHub answers for the repositories it can show and names the rest as errors, which gh reports as a failure.
            (error: unknown) => graphqlData<RawOpenPulls>(error instanceof GhError ? error.stdout : "", error),
          )
          .catch((error: unknown) => {
            throw ghFailure(error, "Pull requests");
          });
        repositoryOpenPulls(data, names.length).forEach((open, index) => read.set(`${host}/${names[index]}`, open));
      }),
    );
    for (const answer of answers) if (answer.status === "rejected") unasked.push(answer.reason);
    if (unasked.length > 0 && read.size === 0) throw unasked[0];
    return found.map((repository) => {
      const key = repository && `${repository.host}/${repository.name}`;
      const open = key ? read.get(key) : null;
      return key && open ? { ...open, repository: key } : null;
    });
  }

  /** The repository's open issues as gh lists them, the newest first. It waits its turn among the list page's reads. */
  async openIssues(at: PullsAt): Promise<OpenIssue[]> {
    const out = await this.listing(cwdOf(at), ["issue", "list", ...repoFlag(at), "--state", "open", "--limit", ISSUE_LIMIT, "--json", "number,title,url,labels,updatedAt"]).catch((error: unknown) => {
      throw ghFailure(error, "The repository's issues");
    });
    return (JSON.parse(out) as RawIssue[]).map((raw) => ({
      number: raw.number,
      title: raw.title,
      url: raw.url,
      labels: (raw.labels ?? []).map(({ name }) => name),
      updatedAt: Date.parse(raw.updatedAt),
    }));
  }

  /** The people GitHub can assign in the repository, as its Assignee filter lists them: the first hundred, by login. */
  private async assignees(at: PullsAt): Promise<PullRequestChoice[]> {
    const out = await this.api(at, ["repos/{owner}/{repo}/assignees?per_page=100"], this.listing).catch((error: unknown) => {
      throw ghFailure(error, "The people GitHub can assign");
    });
    return (JSON.parse(out) as { login: string }[]).map(({ login }) => ({ value: login, name: login })).sort(byName);
  }

  /** Open milestones by due date, then closed ones. A title a search can't quote isn't offered. */
  private async milestones(at: PullsAt): Promise<PullRequestChoice[]> {
    const out = await this.api(at, ["repos/{owner}/{repo}/milestones?state=all&sort=due_on&per_page=100"], this.listing).catch((error: unknown) => {
      throw ghFailure(error, "The repository's milestones");
    });
    const milestones = (JSON.parse(out) as { title: string; state: string }[]).filter((milestone) => SearchName.safeParse(milestone.title).success);
    const open = milestones.filter((milestone) => milestone.state === "open").map(({ title }) => ({ value: title, name: title }));
    const closed = milestones.filter((milestone) => milestone.state !== "open").map(({ title }) => ({ value: title, name: title, detail: "Closed" }));
    return [...open, ...closed];
  }

  private async projects(at: PullsAt): Promise<PullRequestChoice[]> {
    const out = await this.api(at, ["graphql", "-F", "owner={owner}", "-F", "repo={repo}", "-f", `query=${PROJECTS_QUERY}`], this.listing).catch((error: unknown) => {
      if (error instanceof GhError && /read:project/.test(error.stdout + error.stderr)) {
        throw new Error("Projects need gh's read:project scope. Run gh auth refresh -s read:project, then try again.");
      }
      throw ghFailure(error, "The repository's projects");
    });
    // Only a project the list can be asked for: one a filter couldn't send would fail the list it was picked for.
    return (JSON.parse(out) as RawProjects).data.repository.projectsV2.nodes
      .filter((project) => project.owner.login && PullRequestProjectRef.safeParse(`${project.owner.login}/${project.number}`).success)
      .map((project) => ({ value: `${project.owner.login}/${project.number}`, name: project.title, detail: project.owner.login! }));
  }

  /** One pull request as its page leads with it. Asked for again while a read is under way, it shares that read. */
  async get(at: PullsAt, number: number): Promise<PullRequestDetail> {
    const key = await this.key(at, number);
    const under = this.reading.get(key);
    if (under) return under;
    const read = this.graphql<RawDetail>(at, DETAIL_QUERY, (repository) => ({ ...named(repository), number }))
      .then(({ viewer, repository }) => {
        const raw = repository.pullRequest;
        const fork = raw.isCrossRepository ? { repository: raw.headRepository?.nameWithOwner ?? null } : null;
        const { comments: _comments, ...summary } = listedPullRequest(raw);
        this.ends.set(key, { baseSha: raw.baseRefOid, headSha: raw.headRefOid });
        return { ...summary, body: raw.body ?? "", headSha: raw.headRefOid, baseSha: raw.baseRefOid, fork, viewer: viewer?.login ?? null };
      })
      .catch((error: unknown) => {
        throw ghFailure(error, `Pull request #${number}`);
      })
      .finally(() => this.reading.delete(key));
    this.reading.set(key, read);
    return read;
  }

  /** A pull request by the repository it is in, wherever that repository is asked from. */
  private async key(at: PullsAt, number: number): Promise<string> {
    const { host, name } = await this.repository(at).catch((error: unknown) => {
      throw ghFailure(error, `Pull request #${number}`);
    });
    return `${host}/${name}#${number}`;
  }

  /** The token gh signs in to github.com with, or null when it is signed out. GitHub wants it for a private repository's attachments. */
  async token(at: PullsAt): Promise<string | null> {
    return this.gh(cwdOf(at), ["auth", "token", "--hostname", "github.com"]).then(
      (out) => out.trim() || null,
      () => null,
    );
  }

  /** Its commits, checks, reviewers, posted reviews and comments. */
  async activity(at: PullsAt, number: number): Promise<PullRequestActivity> {
    return pullRequestActivity(await this.pull<RawActivity>(at, number, ACTIVITY_QUERY, ACTIVITY_LISTS));
  }

  /** The conversations on its changes: what reviewers wrote on a line, and what was answered. */
  async threads(at: PullsAt, number: number): Promise<PullRequestThreads> {
    return pullRequestThreads(await this.pull<RawThreads>(at, number, THREADS_QUERY, THREAD_LISTS));
  }

  /**
   * The changes as GitHub shows them, the head against where it left its base branch, and the head they are for: the
   * comparison of the two commits the pull request names. The commits it was last seen between are compared before it
   * answers, so the changes are on their way while it says whether those are still its own.
   */
  async diff(at: PullsAt, number: number): Promise<{ patch: string; headSha: string }> {
    const seen = this.ends.get(await this.key(at, number));
    if (seen) void this.comparison(at, seen).catch(() => undefined);
    const { baseSha, headSha } = await this.get(at, number);
    const patch = await this.comparison(at, { baseSha, headSha }).catch((error: unknown) => {
      throw ghFailure(error, `Pull request #${number}`);
    });
    return { patch, headSha };
  }

  /** Everything between two commits as one diff. It never changes, so the last few are kept. */
  private async comparison(at: PullsAt, { baseSha, headSha }: Ends): Promise<string> {
    const { host, name } = await this.repository(at);
    const key = `${host}/${name}@${baseSha}...${headSha}`;
    const kept = this.comparisons.get(key);
    const read = kept ?? this.ask({ host, path: `repos/${name}/compare/${baseSha}...${headSha}`, accept: "application/vnd.github.diff" });
    // Asked for again, it becomes the newest; the oldest makes room.
    this.comparisons.delete(key);
    this.comparisons.set(key, read);
    if (!kept) read.catch(() => this.comparisons.delete(key));
    if (this.comparisons.size > KEPT_COMPARISONS) this.comparisons.delete(this.comparisons.keys().next().value!);
    return read;
  }

  /**
   * The branches a new pull request can target in the repository gh opens pull requests in: the default branch first,
   * `prefer` next when it exists, then the rest by name.
   */
  async branches(at: PullsAt, prefer?: string): Promise<PullRequestBranches> {
    const names: string[] = [];
    let defaultBranch: string | null = null;
    let preferred: string | null = null;
    let after: string | null = null;
    for (let page = 0; page < BRANCH_PAGES; page += 1) {
      const args = [
        "graphql",
        "-F",
        "owner={owner}",
        "-F",
        "repo={repo}",
        "-f",
        `query=${BRANCHES_QUERY}`,
        "-f",
        `prefer=refs/heads/${prefer ?? ""}`,
        "-F",
        `checkPrefer=${page === 0 && prefer !== undefined}`,
      ];
      const out: string = await this.api(at, after === null ? args : [...args, "-f", `after=${after}`]).catch((error: unknown) => {
        throw ghFailure(error, "The repository's branches");
      });
      const { repository }: RawBranchPage["data"] = (JSON.parse(out) as RawBranchPage).data;
      if (page === 0) {
        defaultBranch = repository.defaultBranchRef?.name ?? null;
        preferred = repository.preferred?.name ?? null;
      }
      names.push(...repository.refs.nodes.map((node) => node.name));
      if (!repository.refs.pageInfo.hasNextPage) break;
      after = repository.refs.pageInfo.endCursor;
    }
    const first = [defaultBranch, preferred].filter((name): name is string => name !== null);
    return { branches: [...new Set([...first, ...names])], defaultBranch };
  }

  /** Whether `branch` is a branch of the repository gh opens pull requests in. */
  async hasBranch(at: PullsAt, branch: string): Promise<boolean> {
    try {
      await this.api(at, [`repos/{owner}/{repo}/branches/${encodeURIComponent(branch)}`, "--silent"]);
      return true;
    } catch (error) {
      if (error instanceof GhError && /HTTP 404/.test(error.stderr)) return false;
      throw ghFailure(error, `The branch ${branch}`);
    }
  }

  /**
   * Whether `login` can push to the repository. GitHub answers only an account that can push itself, and knows no
   * app or organization by this name, so a question it won't answer reads as no.
   */
  async canWrite(at: PullsAt, login: string): Promise<boolean> {
    try {
      const permission = (await this.api(at, [`repos/{owner}/{repo}/collaborators/${encodeURIComponent(login)}/permission`, "--jq", ".permission"])).trim();
      return permission === "admin" || permission === "write";
    } catch {
      return false;
    }
  }

  /**
   * Whether everyone who put the pull request's head where it is can write to the repository, so running its code
   * trusts nobody new. Only they can push to a branch in the repository. A fork's branch takes pushes from whoever the
   * fork's owner lets, whom GitHub won't list, so its record of the branch is read instead: every change to it, from
   * its creation to the head, by someone who can write here. A record that shows less, or none, is a no.
   */
  async fromWriters(at: PullsAt, pull: Pick<PullRequestDetail, "fork" | "headRefName" | "headSha">): Promise<boolean> {
    if (!pull.fork) return true;
    if (!pull.fork.repository) return false;
    const changes = await this.branchChanges(at, pull.fork.repository, pull.headRefName).catch(() => []);
    if (changes[0]?.after !== pull.headSha || changes.at(-1)?.before !== NO_COMMIT) return false;
    const actors = new Set(changes.map((change) => change.actor));
    const writers = await Promise.all([...actors].map((login) => login !== null && this.canWrite(at, login)));
    return writers.every(Boolean);
  }

  /** Every change GitHub recorded to a branch of `repository`, the newest first. */
  private async branchChanges(at: PullsAt, repository: string, branch: string): Promise<BranchChange[]> {
    const path = `repos/${repository}/activity?ref=${encodeURIComponent(branch)}&direction=desc&per_page=100`;
    const out = await this.api(at, ["--paginate", path, "--jq", ".[] | {actor: .actor.login, before, after}"]);
    return out
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as BranchChange);
  }

  /** The signed-in account's login on the checkout's host, or null when gh cannot say. Outside a checkout, gh's own host. */
  async viewer(at: PullsAt): Promise<string | null> {
    const host = await this.repository(at).then(
      (repository) => repository.host,
      () => "github.com",
    );
    try {
      return (await this.gh(cwdOf(at), ["api", "user", "--jq", ".login", ...hostname(host)])).trim() || null;
    } catch {
      return null;
    }
  }

  /** Posts one review with its line comments. Returns the review's page on GitHub when GitHub names one. */
  async submitReview(cwd: string, url: string, review: ReviewSubmission): Promise<{ url: string | null }> {
    const { host, owner, repo } = pullRequestRepository(url);
    const number = /\/pull\/(\d+)/.exec(url)![1];
    const args = ["api", "--method", "POST", `repos/${owner}/${repo}/pulls/${number}/reviews`, "--input", "-", ...hostname(host)];
    const out = await this.gh(cwd, args, JSON.stringify(reviewPayload(review))).catch((error: unknown) => {
      throw ghFailure(error, `Pull request #${number}`);
    });
    const posted = JSON.parse(out) as { html_url?: string };
    return { url: posted.html_url ?? null };
  }
}
