import { readFileSync } from "node:fs";
import { load } from "js-yaml";

/** The packaged GitHub feed electron-builder writes to app-update.yml, with its signing and cache settings. */
export type ReleaseFeedConfig = Record<string, unknown> & { owner: string; repo: string; channel: string };

/** Release eligibility follows GitHub; metadata always follows the installed architecture, so the channel names it. */
export function releaseFeedConfig(options: Record<string, unknown>): ReleaseFeedConfig {
  const { owner, repo, channel } = options;
  if (typeof owner !== "string" || typeof repo !== "string" || typeof channel !== "string" || !/^latest-(arm64|x64)$/.test(channel)) {
    throw new Error("Invalid packaged GitHub update feed.");
  }
  return { ...options, owner, repo, channel };
}

/** The feed in app-update.yml. Throws why updates cannot use it. */
export function readReleaseFeed(configPath: string): ReleaseFeedConfig {
  const config = load(readFileSync(configPath, "utf8"));
  if (!config || typeof config !== "object" || !("provider" in config) || config.provider !== "github") throw new Error("Expected a packaged GitHub update feed.");
  return releaseFeedConfig(config as Record<string, unknown>);
}

/** Why the packaged feed cannot be used, or null when it can. */
export function releaseFeedProblem(configPath: string): string | null {
  try {
    readReleaseFeed(configPath);
    return null;
  } catch (error) {
    return `Updates are unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}
