import { z } from "zod";
import { ClaudeAccountId } from "./claude-accounts.js";
import type { AgentKind } from "./events.js";
import { ModelExecutionSettings } from "./execution-target.js";
import type { SignedFileUrl } from "./files.js";

/**
 * Which pull requests a list shows by state: open ones (drafts among them), drafts alone, merged ones, ones closed
 * without merging, or any.
 */
export const PullRequestStateFilter = z.enum(["open", "draft", "merged", "closed", "any"]);
export type PullRequestStateFilter = z.infer<typeof PullRequestStateFilter>;

/** How many pull requests each state holds under the same filters. */
export type PullRequestCounts = Record<PullRequestStateFilter, number>;

/** Why a project only OpenOrc Cloud has can't be reviewed here: a review drafts on a checkout of the project on this Mac. */
export const PULL_REVIEW_NEEDS_FOLDER = "Reviewing with an agent needs this project's folder on this Mac.";

export type PullRequestState = "open" | "closed" | "merged";
export type PullRequestReviewDecision = "approved" | "changes_requested" | "review_required";

/**
 * GitHub's Reviews filter: no review yet, a review still required, approved, changes requested, reviewed or not yet
 * reviewed by you, and waiting on your review alone or on you or a team you're in.
 */
export const PullRequestReviewFilter = z.enum(["none", "required", "approved", "changes_requested", "reviewed_by_you", "not_reviewed_by_you", "awaiting_you", "awaiting_you_or_team"]);
export type PullRequestReviewFilter = z.infer<typeof PullRequestReviewFilter>;

/** GitHub's Sort menu, the reactions included. Newest is how every list starts. */
export const PullRequestSort = z.enum([
  "newest",
  "oldest",
  "most_commented",
  "least_commented",
  "recently_updated",
  "least_recently_updated",
  "best_match",
  "reactions_thumbs_up",
  "reactions_thumbs_down",
  "reactions_laugh",
  "reactions_hooray",
  "reactions_confused",
  "reactions_heart",
  "reactions_rocket",
  "reactions_eyes",
]);
export type PullRequestSort = z.infer<typeof PullRequestSort>;

/** What GitHub's `no:` qualifier asks to be missing: any label, any assignee, a milestone. */
export const PullRequestMissing = z.enum(["label", "assignee", "milestone"]);
export type PullRequestMissing = z.infer<typeof PullRequestMissing>;

export const PULL_REQUEST_AUTHOR_LIMIT = 10;
export const PULL_REQUEST_LABEL_LIMIT = 10;

/**
 * A GitHub login as gh names a pull request's author, an app's as `app/<slug>`. Managed users' logins end in
 * `_<shortcode>`.
 */
export const GitHubLogin = z
  .string()
  .max(64)
  .regex(/^(?:app\/)?[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/, "Not a GitHub login.");

/** A person a filter names: a GitHub login, or `@me` for the gh account. */
const Person = z.union([GitHubLogin, z.literal("@me")]);

/**
 * A label or milestone name a search can quote: one line, with no quote of its own to end the quoting early and no
 * backslash, which GitHub reads as escaping the closing quote and so lets what follows out of the quotes, and out of
 * the search's `repo:`.
 */
export const SearchName = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\r\n"\\]+$/, "GitHub can't search for that name.");

/** A project as GitHub's `project:` qualifier names it: its owner, a login a managed user's `_` included, and number. */
export const PullRequestProjectRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*\/\d+$/, "Not a project.");

/**
 * What narrows a list the way GitHub's filter bar does: any of these authors, every one of these labels, one assignee,
 * milestone, project and review state, what must be missing, and the order. `@me` is you, as on GitHub.
 */
export const PullRequestNarrowing = z
  .object({
    authors: z.array(Person).min(1).max(PULL_REQUEST_AUTHOR_LIMIT).optional(),
    labels: z.array(SearchName).min(1).max(PULL_REQUEST_LABEL_LIMIT).optional(),
    assignee: Person.optional(),
    milestone: SearchName.optional(),
    project: PullRequestProjectRef.optional(),
    review: PullRequestReviewFilter.optional(),
    missing: z.array(PullRequestMissing).min(1).max(3).optional(),
    sort: PullRequestSort.optional(),
  })
  .strict();
export type PullRequestNarrowing = z.infer<typeof PullRequestNarrowing>;

/** The lists GitHub's filters choose from: the repository's labels, the people it can assign, its milestones and projects. */
export const PullRequestChoiceKind = z.enum(["labels", "assignees", "milestones", "projects"]);
export type PullRequestChoiceKind = z.infer<typeof PullRequestChoiceKind>;

/**
 * One entry in a filter's list. `value` is what the filter sends: a label or milestone's name, a login, a project's
 * `owner/number`. `color` is a label's, `detail` a label's description, a project's owner or a milestone being closed.
 */
export interface PullRequestChoice {
  value: string;
  name: string;
  color?: string;
  detail?: string;
}

/** A label as GitHub draws it, on a pull request or in the label filter. `color` is six hex digits without the hash. */
export interface PullRequestLabel {
  name: string;
  color: string;
  description: string;
}

/** A pull request as a list shows it, read from GitHub through the user's own gh. */
export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  /** The author's GitHub login. */
  author: string;
  state: PullRequestState;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  createdAt: number;
  updatedAt: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: PullRequestReviewDecision | null;
  labels: PullRequestLabel[];
  /** Comments on the conversation and in reviews, as GitHub's own list counts them. */
  comments: number;
}

/** gh's view of one pull request can't count its review comments, so its page carries no count. */
export interface PullRequestDetail extends Omit<PullRequestSummary, "comments"> {
  body: string;
  headSha: string;
  baseSha: string;
  /**
   * The fork its branch is in, by `owner/name`, whose owner may let anyone push there; null when the branch is in this
   * repository. A fork deleted since has no name.
   */
  fork: { repository: string | null } | null;
  /** The gh account that posts reviews; null when gh could not say. */
  viewer: string | null;
}

/** A commit on a pull request's branch. `author` is a GitHub login, or the commit's own name when no account wrote it. */
export interface PullRequestCommit {
  sha: string;
  headline: string;
  author: string;
  committedAt: number;
}

/** What a review posted on GitHub said of the pull request. */
export type PullRequestVerdict = "approved" | "changes_requested" | "commented" | "dismissed";

/** A review posted on GitHub: who gave it, their verdict, and what they wrote above its line comments. */
export interface PullRequestPostedReview {
  id: string;
  author: string;
  verdict: PullRequestVerdict;
  body: string;
  submittedAt: number;
}

/** A comment on a pull request's conversation. */
export interface PullRequestComment {
  id: string;
  author: string;
  body: string;
  createdAt: number;
}

/** Someone who reviewed or was asked to: their latest verdict, or null while their review is awaited. */
export interface PullRequestReviewerVerdict {
  login: string;
  verdict: PullRequestVerdict | null;
}

export type PullRequestCheckState = "passed" | "failed" | "running" | "skipped" | "cancelled";

/** One check on the newest commit: a workflow's run, or a status another service set. */
export interface PullRequestCheck {
  name: string;
  /** The workflow a run belongs to; null for a status. */
  workflow: string | null;
  state: PullRequestCheckState;
  /** Its page, where it has one. */
  url: string | null;
  /** How long a finished run took; null for one still running, and for a status. */
  durationMs: number | null;
}

/**
 * GitHub's own addresses for pictures and films: what people attach to a comment, a file read raw from a repository,
 * and its content hosts. The host ends at the first slash, so nothing can be tucked in before it.
 */
const GITHUB_MEDIA_URL = /^https:\/\/(?:github\.com\/(?:user-attachments\/assets\/|[\w.-]+\/[\w.-]+\/(?:assets|raw)\/)|(?:[a-z0-9-]+\.)+githubusercontent\.com\/)/i;

/**
 * Whether a URL in a pull request's text is on GitHub's own hosts for pictures and films. Only these are ever fetched:
 * a description is written by anyone, and any other address could be one that watches who opens it.
 */
export const isPullRequestMediaUrl = (url: string): boolean => GITHUB_MEDIA_URL.test(url);

/** A picture or a film from a pull request's text, kept on this computer once fetched. `url` is how the window loads it. */
export interface PullRequestMedia {
  kind: "image" | "video";
  url: SignedFileUrl;
}

/** What has happened on a pull request and how it stands, as its page on GitHub tells it. */
export interface PullRequestActivity {
  commits: PullRequestCommit[];
  comments: PullRequestComment[];
  reviews: PullRequestPostedReview[];
  /** Everyone but the author who reviewed or was asked to, those still awaited last. */
  reviewers: PullRequestReviewerVerdict[];
  checks: PullRequestCheck[];
  /** Whether it merges into its base without conflicts; null while GitHub is still working that out. */
  mergeable: boolean | null;
  assignees: string[];
  milestone: string | null;
  /** Where GitHub serves each person's picture, by the name they go by here. Someone GitHub named no picture for is left out. */
  faces: Record<string, string>;
  /** When it was merged and by whom; null while it isn't. */
  merged: { at: number; by: string | null } | null;
}

export type PullRequestSide = "old" | "new";

/** One thing said in a conversation on a pull request's changes. `url` is its place on GitHub. */
export interface PullRequestThreadComment {
  id: string;
  author: string;
  body: string;
  createdAt: number;
  url: string;
}

/** A conversation on GitHub about a line of a pull request's changes, a range of lines, or a whole file. */
export interface PullRequestThread {
  id: string;
  path: string;
  /** The line it is on in the changes as they are now, a range's last. Null for one about a whole file, and for an outdated one. */
  line: number | null;
  side: PullRequestSide;
  startLine: number | null;
  startSide: PullRequestSide | null;
  /** The line it was written on, which an outdated one is told by. */
  originalLine: number | null;
  /** Whether its lines have changed since it began. */
  outdated: boolean;
  resolved: boolean;
  comments: PullRequestThreadComment[];
}

/** The conversations on a pull request's changes, oldest first, and where GitHub serves the picture of each person in them. */
export interface PullRequestThreads {
  threads: PullRequestThread[];
  faces: Record<string, string>;
}

/** A comment in a draft review, on one line or a range of lines in a single hunk, as GitHub's review comments are. */
export interface PullRequestDraftComment {
  id: string;
  path: string;
  startLine: number | null;
  startSide: PullRequestSide | null;
  line: number;
  side: PullRequestSide;
  /** What the commented lines said when the comment was written, so a later push shows it as outdated. */
  lineText: string | null;
  body: string;
  /** The agent and model that wrote it, and the Orcling when one reviewed; null for your own comments. */
  author: { agent: AgentKind; model: string | null; orclingId?: string | null } | null;
  createdAt: number;
}

/**
 * A pull request's review in OpenOrc: the draft, which reaches GitHub only when
 * submitted, and the conversation that reviews it round after round.
 */
export interface PullRequestReview {
  projectId: string;
  number: number;
  /** The pull request commit the comments were written against. The review posts against it. */
  commitId: string;
  summary: string;
  /** The reviewing model's latest summary. It fills `summary` until the user writes their own, then waits beside it. */
  modelSummary: string | null;
  /** The verdict the reviewing model gave with its summary, which the review posts with unless the user picks another. */
  modelVerdict: PullRequestReviewEvent | null;
  /** Whether it posts by itself once its model finishes, as the reviewer app, for one an automation started. The user posts any other. */
  postsItself: boolean;
  /** The conversation where a model reviews this pull request, once one was started. */
  threadId: string | null;
  /** Where that model's checkout says the changes start: the commit the pull request left its base branch at. */
  baseCommit: string | null;
  comments: PullRequestDraftComment[];
  updatedAt: number;
}

export function reviewDrafted(review: Pick<PullRequestReview, "comments" | "summary" | "modelSummary">): boolean {
  return review.comments.length > 0 || review.summary.trim() !== "" || Boolean(review.modelSummary?.trim());
}

export const PullRequestReviewEvent = z.enum(["comment", "approve", "request_changes"]);
export type PullRequestReviewEvent = z.infer<typeof PullRequestReviewEvent>;

/** An open pull request at a glance: what it is, whose move it is, and where its checks leave it. */
export interface OpenPull {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: number;
  reviewDecision: PullRequestReviewDecision | null;
  /** Whether the account gh is signed in as opened it. */
  yours: boolean;
  /** Whether GitHub asks that account to review it. */
  askedOfYou: boolean;
  /** How each check of its latest commit stands. */
  checks: PullRequestCheckState[];
  /** Whether GitHub can merge it; null while GitHub is still working that out. */
  mergeable: boolean | null;
}

/** A project's open pull requests at a glance: how many there are, and the latest changed among them. */
export interface ProjectOpenPulls {
  projectId: string;
  /** The repository they were read from, host and all. Two projects on one repository tell the same pull requests. */
  repository: string;
  /** Every open pull request of its repository, listed here or not. */
  total: number;
  pulls: OpenPull[];
}

/** Who a review the user posts is posted as on GitHub: their gh account, or their reviewer app. One that posts by itself is the app's. */
export const PullRequestReviewAuthor = z.enum(["you", "app"]);
export type PullRequestReviewAuthor = z.infer<typeof PullRequestReviewAuthor>;

/**
 * Why GitHub, or the user's own setting, rules out a verdict for this author; null when it is allowed. Nobody approves
 * or requests changes on their own pull request, and the reviewer app approves only once the user lets it.
 */
export function verdictBlocked(event: PullRequestReviewEvent, author: PullRequestReviewAuthor, own: boolean, allowApprove: boolean): string | null {
  if (event === "comment") return null;
  if (author === "you" && own) return event === "approve" ? "You can’t approve your own pull request." : "You can’t request changes on your own pull request.";
  if (author === "app" && event === "approve" && !allowApprove) return "Turn on approvals for the reviewer app in Settings.";
  return null;
}

/** Why a review that is to post by itself cannot: it posts as the reviewer app and never as the user, so it needs one set up. */
export const REVIEWER_APP_NEEDED = "Set up a reviewer app in Settings to post its reviews.";

/** The GitHub App reviews can post as, and how setting one up stands. */
export interface ReviewerAppStatus {
  app: {
    name: string;
    slug: string;
    /** The account that owns the app. */
    owner: string;
    /** How the app's reviews are signed on GitHub. */
    login: string;
    /** Where to choose the repositories it can review. */
    installUrl: string;
    /** Whether it may approve pull requests, which can satisfy required reviews. */
    allowApprove: boolean;
  } | null;
  /** The page that continues setup, while OpenOrc waits for GitHub to create the app. */
  setupUrl: string | null;
  /** Why the last setup failed. */
  error: string | null;
}

/** The branches of the repository gh opens pull requests in, as a new pull request's target picker lists them. */
export interface PullRequestBranches {
  /** GitHub's default branch first, then the rest by name. A long list stops after the first thousand. */
  branches: string[];
  defaultBranch: string | null;
}

/** Whether Git accepts `name` as a branch, following `git check-ref-format --branch`. */
function isBranchName(name: string): boolean {
  if (name === "@" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (/[\s~^:?*[\\\p{Cc}]|\.\.|@\{|\/\//u.test(name)) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

export const BranchName = z.string().min(1).max(255).refine(isBranchName, "Not a branch name.");

const PullRequestRef = { projectId: z.string().min(1), number: z.number().int().positive() };
const CommitId = z.string().regex(/^[0-9a-f]{40}$/);
const Side = z.enum(["old", "new"]);
const REVIEW_TEXT_LIMIT = 65_536;

export const pullRequestRpcParams = {
  "pulls.list": z.object({ projectId: z.string().min(1), state: PullRequestStateFilter, ...PullRequestNarrowing.shape }).strict(),
  /** How many pull requests each state holds under these filters, every count read in one GitHub request. */
  "pulls.counts": z.object({ projectId: z.string().min(1), ...PullRequestNarrowing.shape }).strict(),
  /** What one of GitHub's filters offers for the project's repository. */
  "pulls.choices": z.object({ projectId: z.string().min(1), kind: PullRequestChoiceKind }).strict(),
  /** The branches a new pull request can target, with `prefer` among them when GitHub has it. */
  "pulls.branches": z.object({ projectId: z.string().min(1), prefer: BranchName.optional() }).strict(),
  /**
   * The open pull requests of one project, or of every project with a repository, read from GitHub together. Two
   * projects on one repository each tell its pull requests: a screen lists them once. Empty with no gh installed; a
   * read GitHub did not answer fails with why.
   */
  "pulls.open": z.object({ projectId: z.string().min(1).optional() }).strict(),
  "pulls.get": z.object(PullRequestRef).strict(),
  /** The pull request's changes as one unified diff, as GitHub shows them, and the head commit they are for. */
  "pulls.diff": z.object(PullRequestRef).strict(),
  /** Its commits, checks, reviewers, posted reviews and comments. */
  "pulls.activity": z.object(PullRequestRef).strict(),
  "pulls.threads": z.object(PullRequestRef).strict(),
  "pulls.media": z.object({ projectId: z.string().min(1), url: z.string().max(2048) }).strict(),
  /** The local draft review, or null when there is none. */
  "pulls.review.get": z.object(PullRequestRef).strict(),
  /** Adds your comment to the draft. `commitId` is the commit whose diff you commented on. */
  "pulls.review.comment": z
    .object({
      ...PullRequestRef,
      commitId: CommitId,
      path: z.string().min(1),
      startLine: z.number().int().positive().nullable(),
      startSide: Side.nullable(),
      line: z.number().int().positive(),
      side: Side,
      lineText: z.string().nullable(),
      body: z.string().trim().min(1).max(REVIEW_TEXT_LIMIT),
    })
    .strict()
    .refine((input) => (input.startLine === null) === (input.startSide === null), "A range needs a start line and its side."),
  "pulls.review.editComment": z.object({ ...PullRequestRef, id: z.string().min(1), body: z.string().trim().min(1).max(REVIEW_TEXT_LIMIT) }).strict(),
  "pulls.review.removeComment": z.object({ ...PullRequestRef, id: z.string().min(1) }).strict(),
  /** Saves the draft's summary; a draft that does not exist yet starts at `commitId`. */
  "pulls.review.summary": z.object({ ...PullRequestRef, commitId: CommitId, summary: z.string().max(REVIEW_TEXT_LIMIT) }).strict(),
  "pulls.review.discard": z.object(PullRequestRef).strict(),
  /** Starts a model reviewing the pull request in a conversation of its own, on a copy it can run. A fork's is read-only. */
  /** With `orclingId`, that Orcling reviews with its own model, instructions and memory. */
  /** With `claudeAccountId`, a Claude model reviews on that account; a later round on another one starts a fresh conversation there. */
  "pulls.review.start": z.object({ ...PullRequestRef, reviewer: ModelExecutionSettings, orclingId: z.string().min(1).optional(), claudeAccountId: ClaudeAccountId.optional() }).strict(),
  /** Posts the draft as one GitHub review, as you or as your reviewer app, then clears it. */
  "pulls.review.submit": z.object({ ...PullRequestRef, event: PullRequestReviewEvent, summary: z.string().max(REVIEW_TEXT_LIMIT), as: PullRequestReviewAuthor.default("you") }).strict(),
  "reviewerApp.get": z.object({}).strict(),
  /** Starts creating the app on GitHub. Open the returned page in the browser to continue. */
  "reviewerApp.setup": z.object({}).strict(),
  "reviewerApp.cancelSetup": z.object({}).strict(),
  "reviewerApp.configure": z.object({ allowApprove: z.boolean() }).strict(),
  /** Forgets the app and its key on this device. The app stays on GitHub until it is deleted there. */
  "reviewerApp.remove": z.object({}).strict(),
};

export interface PullRequestRpcResults {
  "pulls.list": PullRequestSummary[];
  "pulls.counts": PullRequestCounts;
  "pulls.choices": PullRequestChoice[];
  "pulls.branches": PullRequestBranches;
  "pulls.open": ProjectOpenPulls[];
  "pulls.get": PullRequestDetail;
  "pulls.diff": { patch: string; headSha: string };
  "pulls.activity": PullRequestActivity;
  "pulls.threads": PullRequestThreads;
  "pulls.media": PullRequestMedia;
  "pulls.review.get": PullRequestReview | null;
  "pulls.review.comment": PullRequestDraftComment;
  "pulls.review.editComment": PullRequestDraftComment;
  "pulls.review.removeComment": null;
  "pulls.review.summary": null;
  "pulls.review.discard": null;
  "pulls.review.start": { threadId: string };
  "pulls.review.submit": { url: string | null };
  "reviewerApp.get": ReviewerAppStatus;
  "reviewerApp.setup": { url: string };
  "reviewerApp.cancelSetup": null;
  "reviewerApp.configure": null;
  "reviewerApp.remove": null;
}
