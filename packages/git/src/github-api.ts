import https from "node:https";
import os from "node:os";
import zlib from "node:zlib";
import { GhError, githubErrorReason, hostname, type GhRunner } from "./gh.js";

/** One request of a host's GitHub API. With a `body` it is posted as JSON; without one it is a read. */
export interface GitHubRequest {
  /** The host the repository is on: github.com, or a GitHub Enterprise Server. */
  host: string;
  /** Under the API's root, such as `graphql` or `repos/acme/app/compare/a...b`. */
  path: string;
  /** The form to answer in, when it isn't GitHub's JSON. */
  accept?: string;
  body?: unknown;
}

/** Answers with what GitHub sent. An error from GitHub rejects with a GhError; no answer at all, with GitHubUnreachable. */
export type GitHubApi = (request: GitHubRequest) => Promise<string>;

/**
 * GitHub's API gave no answer over the direct connection: nothing came back, or something other than the API did. gh,
 * which knows this computer's proxies and certificates and where each host keeps its API, may still get through.
 */
export class GitHubUnreachable extends Error {
  constructor(cause: unknown) {
    super("GitHub could not be reached.", { cause });
    this.name = "GitHubUnreachable";
  }
}

export interface HttpAnswer {
  status: number;
  body: string;
  /** Where a redirect sends the request. */
  location?: string;
}

/** One HTTPS request, answered whatever its status. Rejects only when no answer came. */
export type HttpSend = (url: string, request: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => Promise<HttpAnswer>;

/** How long a connection may stay silent before the request is given up. GitHub ends its own work after ten seconds. */
const SILENCE_MS = 20_000;
/** How long a token read from gh is used before gh is asked again. After `gh auth switch`, requests go out as the new account within this long. */
const TOKEN_MS = 10_000;
/** How long a host only gh could reach is asked through gh alone, before the direct connection is tried again. */
const AVOID_MS = 5 * 60_000;
/** The answers by which GitHub sends a request elsewhere, as it does for a renamed repository. */
const REDIRECTS = new Set([301, 302, 307, 308]);
/** How many redirects one request follows. */
const MAX_REDIRECTS = 3;

/**
 * Connections to GitHub are kept between requests: opening one costs as much as the request it carries, and a pull
 * request's page asks for several things at once.
 */
const connections = new https.Agent({ keepAlive: true, maxSockets: 8 });

const httpsSend: HttpSend = (url, { method, headers, body }) =>
  new Promise((resolve, reject) => {
    const request = https.request(url, { method, headers: { ...headers, "accept-encoding": "gzip" }, agent: connections, timeout: SILENCE_MS }, (response) => {
      const stream = response.headers["content-encoding"] === "gzip" ? response.pipe(zlib.createGunzip()) : response;
      const parts: Buffer[] = [];
      stream.on("data", (part: Buffer) => parts.push(part));
      const { location } = response.headers;
      stream.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8"), ...(location ? { location } : {}) }));
      stream.on("error", reject);
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("GitHub took too long to answer.")));
    request.on("error", reject);
    request.end(body);
  });

/**
 * github.com and a GitHub Enterprise Cloud tenant on ghe.com serve their API from a host of its own; a GitHub
 * Enterprise Server serves it under /api.
 */
function apiUrl(host: string, path: string): string {
  if (host === "github.com" || host.endsWith(".ghe.com")) return `https://api.${host}/${path}`;
  return `https://${host}/api/${path === "graphql" ? path : `v3/${path}`}`;
}

/** GitHub closed a kept connection just as it was used again. Nothing was read, so asking again is safe. */
const dropped = (error: unknown): boolean => ["ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Whether a body is JSON, as every answer of GitHub's API is but a diff. */
function isJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

/**
 * GitHub's API asked directly, signed with the token gh holds for the host. The token goes to that host's API and
 * nowhere else, and is read from gh again after a short while and when GitHub stops accepting it.
 */
export function directApi(gh: GhRunner, send: HttpSend = httpsSend, now: () => number = Date.now): GitHubApi {
  const tokens = new Map<string, { read: Promise<string>; until: number }>();
  const token = (host: string): Promise<string> => {
    const known = tokens.get(host);
    if (known && known.until > now()) return known.read;
    const read = gh(os.homedir(), ["auth", "token", "--hostname", host]).then(
      (out) => out.trim(),
      (error: unknown) => {
        throw error instanceof GhError ? new GhError("Not signed in to GitHub: run gh auth login.") : error;
      },
    );
    const kept = { read, until: now() + TOKEN_MS };
    tokens.set(host, kept);
    read.catch(() => {
      if (tokens.get(host) === kept) tokens.delete(host);
    });
    return read;
  };
  const ask = async ({ host, path, accept, body }: GitHubRequest): Promise<HttpAnswer> => {
    const headers = { authorization: `Bearer ${await token(host)}`, accept: accept ?? "application/vnd.github+json", "user-agent": "OpenOrc" };
    const request = body === undefined ? ({ method: "GET", headers } as const) : ({ method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) } as const);
    const reach = (url: string) =>
      send(url, request)
        .catch((error: unknown) => (dropped(error) ? send(url, request) : Promise.reject(error)))
        .catch((error: unknown) => {
          throw new GitHubUnreachable(error);
        });
    let url = apiUrl(host, path);
    let answer = await reach(url);
    // GitHub answers for a renamed repository where it is now, and asks for the same request again there. It is followed
    // only on the API's own host, where the token may go.
    for (let followed = 0; followed < MAX_REDIRECTS && REDIRECTS.has(answer.status) && answer.location; followed += 1) {
      const next = new URL(answer.location, url);
      if (next.origin !== new URL(url).origin) break;
      url = next.href;
      answer = await reach(url);
    }
    return answer;
  };
  return async (request) => {
    let answer = await ask(request);
    if (answer.status === 401) {
      tokens.delete(request.host);
      answer = await ask(request);
    }
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    // Something other than GitHub's API answered at the address asked: gh knows where the host keeps it.
    if (!isJson(answer.body)) throw new GitHubUnreachable(new Error(`HTTP ${answer.status} from ${request.host} was not GitHub's API`));
    throw new GhError(`${githubErrorReason(answer.body) ?? "GitHub refused the request"} (HTTP ${answer.status})`, answer.body);
  };
}

/** The same request through the user's own gh. */
export function ghApi(gh: GhRunner): GitHubApi {
  return ({ host, path, accept, body }) => {
    const form = accept ? ["-H", `Accept: ${accept}`] : [];
    const posted = body === undefined ? [] : ["--method", "POST", "--input", "-"];
    return gh(os.homedir(), ["api", path, ...form, ...posted, ...hostname(host)], body === undefined ? undefined : JSON.stringify(body));
  };
}

/**
 * GitHub's API asked directly, and through gh where the direct connection gets no answer: behind a proxy only gh is
 * set up for, say. A host gh had to answer for is asked through gh for a while, so nothing waits on a dead connection.
 */
export function orThroughGh(direct: GitHubApi, gh: GhRunner): GitHubApi {
  const viaGh = ghApi(gh);
  const avoided = new Map<string, number>();
  return async (request) => {
    if ((avoided.get(request.host) ?? 0) > Date.now()) return viaGh(request);
    try {
      return await direct(request);
    } catch (error) {
      if (!(error instanceof GitHubUnreachable)) throw error;
      const answer = await viaGh(request);
      avoided.set(request.host, Date.now() + AVOID_MS);
      return answer;
    }
  };
}
