import os from "node:os";
import { describe, expect, it } from "vitest";
import { GhError, type GhRunner } from "./gh.js";
import { GitHubUnreachable, directApi, ghApi, type HttpAnswer, type HttpSend } from "./github-api.js";

/** A gh that hands out a new token each time it is asked for one, and records what it was asked. */
function tokenGh() {
  const calls: { cwd: string; args: string[] }[] = [];
  const gh: GhRunner = async (cwd, args) => {
    calls.push({ cwd, args });
    return `token-${calls.length}\n`;
  };
  return { gh, calls };
}

/** Records each request and answers with the next of `answers`, the last one from then on. */
function fakeSend(...answers: (HttpAnswer | Error)[]) {
  const sent: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const send: HttpSend = async (url, request) => {
    sent.push({ url, ...request });
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { send, sent };
}

const ok = (body: string): HttpAnswer => ({ status: 200, body });

describe("directApi", () => {
  it("asks github.com's API signed with gh's token, read once", async () => {
    const { gh, calls } = tokenGh();
    const { send, sent } = fakeSend(ok("{}"));
    const api = directApi(gh, send);
    expect(await api({ host: "github.com", path: "graphql", body: { query: "{ viewer { login } }" } })).toBe("{}");
    await api({ host: "github.com", path: "repos/acme/app/compare/a...b", accept: "application/vnd.github.diff" });
    expect(calls).toEqual([{ cwd: os.homedir(), args: ["auth", "token", "--hostname", "github.com"] }]);
    expect(sent[0]).toMatchObject({ url: "https://api.github.com/graphql", method: "POST", body: '{"query":"{ viewer { login } }"}' });
    expect(sent[0]!.headers).toMatchObject({ authorization: "Bearer token-1", "content-type": "application/json" });
    expect(sent[1]).toMatchObject({ url: "https://api.github.com/repos/acme/app/compare/a...b", method: "GET" });
    expect(sent[1]!.headers).toMatchObject({ authorization: "Bearer token-1", accept: "application/vnd.github.diff" });
    expect(sent[1]).not.toHaveProperty("body");
  });

  it("asks a GitHub Enterprise Server under its own host, with that host's token", async () => {
    const { gh, calls } = tokenGh();
    const { send, sent } = fakeSend(ok("{}"));
    const api = directApi(gh, send);
    await api({ host: "github.example.com", path: "graphql", body: {} });
    await api({ host: "github.example.com", path: "repos/acme/app/compare/a...b" });
    expect(calls[0]!.args).toEqual(["auth", "token", "--hostname", "github.example.com"]);
    expect(sent.map((request) => request.url)).toEqual(["https://github.example.com/api/graphql", "https://github.example.com/api/v3/repos/acme/app/compare/a...b"]);
  });

  it("asks a GitHub Enterprise Cloud tenant on ghe.com at the API host of its own", async () => {
    const { gh } = tokenGh();
    const { send, sent } = fakeSend(ok("{}"));
    const api = directApi(gh, send);
    await api({ host: "acme.ghe.com", path: "graphql", body: {} });
    await api({ host: "acme.ghe.com", path: "repos/acme/app/compare/a...b" });
    expect(sent.map((request) => request.url)).toEqual(["https://api.acme.ghe.com/graphql", "https://api.acme.ghe.com/repos/acme/app/compare/a...b"]);
  });

  it("leaves to gh an address that answers as something other than GitHub's API", async () => {
    const { gh } = tokenGh();
    const page = fakeSend({ status: 404, body: "<!DOCTYPE html><title>Page not found</title>" });
    await expect(directApi(gh, page.send)({ host: "github.example.com", path: "graphql", body: {} })).rejects.toBeInstanceOf(GitHubUnreachable);
  });

  it("follows a renamed repository to where GitHub says it is now, on the API's own host only", async () => {
    const { gh } = tokenGh();
    const moved = fakeSend({ status: 301, body: '{"message":"Moved Permanently"}', location: "/repositories/42/compare/a...b" }, ok("the diff"));
    expect(await directApi(gh, moved.send)({ host: "github.com", path: "repos/acme/old/compare/a...b", accept: "application/vnd.github.diff" })).toBe("the diff");
    expect(moved.sent[1]).toMatchObject({ url: "https://api.github.com/repositories/42/compare/a...b", method: "GET" });
    expect(moved.sent[1]!.headers).toMatchObject({ authorization: "Bearer token-1", accept: "application/vnd.github.diff" });
    // The token goes to the host's API and nowhere else.
    const away = fakeSend({ status: 302, body: '{"message":"Found"}', location: "https://elsewhere.example.com/repositories/42" });
    await expect(directApi(gh, away.send)({ host: "github.com", path: "repos/acme/app" })).rejects.toThrow("Found (HTTP 302)");
    expect(away.sent).toHaveLength(1);
  });

  it("asks gh for the token again after a short while, so a switched account is the one asked as", async () => {
    const { gh } = tokenGh();
    const { send, sent } = fakeSend(ok("{}"));
    let now = 1_000;
    const api = directApi(gh, send, () => now);
    await api({ host: "github.com", path: "user" });
    now += 9_000;
    await api({ host: "github.com", path: "user" });
    now += 2_000;
    await api({ host: "github.com", path: "user" });
    expect(sent.map((request) => request.headers.authorization)).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
  });

  it("reads the token again when GitHub stops accepting it, once", async () => {
    const { gh } = tokenGh();
    const renewed = fakeSend({ status: 401, body: '{"message":"Bad credentials"}' }, ok("fine"));
    expect(await directApi(gh, renewed.send)({ host: "github.com", path: "user" })).toBe("fine");
    expect(renewed.sent.map((request) => request.headers.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    const refused = fakeSend({ status: 401, body: '{"message":"Bad credentials"}' });
    await expect(directApi(gh, refused.send)({ host: "github.com", path: "user" })).rejects.toThrow("Bad credentials (HTTP 401)");
    expect(refused.sent).toHaveLength(2);
  });

  it("says what GitHub refused, and that gh is signed out", async () => {
    const { gh } = tokenGh();
    const large = fakeSend({ status: 406, body: '{"message":"Sorry, the diff exceeded the maximum number of lines (20000)"}' });
    const failure = await directApi(gh, large.send)({ host: "github.com", path: "repos/acme/app/compare/a...b" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GhError);
    expect((failure as GhError).stderr).toBe("Sorry, the diff exceeded the maximum number of lines (20000) (HTTP 406)");
    const signedOut: GhRunner = async () => {
      throw new GhError("no oauth token found for github.com");
    };
    await expect(directApi(signedOut, large.send)({ host: "github.com", path: "user" })).rejects.toThrow("gh auth login");
  });

  it("asks once more on a connection GitHub closed, and says so when nothing answers", async () => {
    const { gh } = tokenGh();
    const closed = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const again = fakeSend(closed, ok("fine"));
    expect(await directApi(gh, again.send)({ host: "github.com", path: "user" })).toBe("fine");
    const down = fakeSend(Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }));
    await expect(directApi(gh, down.send)({ host: "github.com", path: "user" })).rejects.toBeInstanceOf(GitHubUnreachable);
    expect(down.sent).toHaveLength(1);
  });
});

describe("ghApi", () => {
  it("makes the same request through gh, naming a host that isn't github.com", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const gh: GhRunner = async (_cwd, args, input) => {
      calls.push({ args, ...(input === undefined ? {} : { input }) });
      return "answer";
    };
    const api = ghApi(gh);
    expect(await api({ host: "github.com", path: "graphql", body: { query: "q" } })).toBe("answer");
    await api({ host: "github.example.com", path: "repos/acme/app/compare/a...b", accept: "application/vnd.github.diff" });
    expect(calls).toEqual([
      { args: ["api", "graphql", "--method", "POST", "--input", "-"], input: '{"query":"q"}' },
      { args: ["api", "repos/acme/app/compare/a...b", "-H", "Accept: application/vnd.github.diff", "--hostname", "github.example.com"] },
    ]);
  });
});
