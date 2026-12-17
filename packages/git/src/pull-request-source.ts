import { git } from "./exec.js";

/** Where a pull request lives, read from its URL: `https://<host>/<owner>/<repo>/pull/<number>`. */
export function pullRequestRepository(url: string): { host: string; owner: string; repo: string } {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url);
  if (!match) throw new Error(`Not a pull request URL: ${url}`);
  return { host: match[1]!.toLowerCase(), owner: match[2]!, repo: match[3]! };
}

/** A remote URL reduced to host and owner/repo, whichever of the https, ssh or scp forms it uses. Null for a local path. */
export function remoteRepository(url: string): { host: string; path: string } | null {
  const trimmed = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(trimmed);
  const standard = /^[a-z+]+:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
  const match = standard ?? scp;
  if (!match) return null;
  return { host: match[1]!.toLowerCase(), path: match[2]!.toLowerCase() };
}

/** A commit's page on GitHub, for a remote that is there. Null for a remote anywhere else. */
export function commitPage(remote: string, sha: string): string | null {
  const repository = remoteRepository(remote);
  return repository?.host === "github.com" ? `https://github.com/${repository.path}/commit/${sha}` : null;
}

/**
 * Where to fetch a pull request from: the local remote that points at its
 * repository, so the user's own transport and credentials apply, or else the
 * repository's URL. An ssh host alias matches on owner/repo alone.
 */
export async function pullRequestSource(cwd: string, url: string): Promise<string> {
  const target = pullRequestRepository(url);
  const path = `${target.owner}/${target.repo}`.toLowerCase();
  // The URLs as configured: `git remote -v` would show them after any insteadOf rewrite.
  const configured = await git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"], { okCodes: [0, 1] });
  const remotes = configured.stdout.split("\n").flatMap((line) => {
    const [key, remoteUrl] = line.split(/\s+/);
    const parsed = key && remoteUrl ? remoteRepository(remoteUrl) : null;
    return parsed && parsed.path === path ? [{ name: key!.slice("remote.".length, -".url".length), host: parsed.host }] : [];
  });
  const remote = remotes.find((candidate) => candidate.host === target.host) ?? remotes[0];
  return remote?.name ?? `https://${target.host}/${target.owner}/${target.repo}.git`;
}

/**
 * Brings a pull request's head and its base branch into the repository. No
 * branch, checkout or FETCH_HEAD changes; a named remote may refresh its own
 * tracking ref for the base branch, as any fetch does.
 */
export async function fetchPullRequest(cwd: string, options: { source: string; number: number; baseRefName: string; commits: string[] }): Promise<void> {
  await git(cwd, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", options.source, `refs/pull/${options.number}/head`, `refs/heads/${options.baseRefName}`], { timeoutMs: 180_000 });
  for (const commit of options.commits) {
    const found = await git(cwd, ["cat-file", "-e", `${commit}^{commit}`], { okCodes: [0, 1, 128] });
    if (found.code !== 0) throw new Error("The pull request changed while it was loading. Try again.");
  }
}
