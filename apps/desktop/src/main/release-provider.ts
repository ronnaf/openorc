import type { AppUpdater } from "electron-updater";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { releaseFeedConfig, type ReleaseFeedConfig } from "./release-feed";

type CustomOptions = Extract<Parameters<AppUpdater["setFeedURL"]>[0], { provider: "custom" }>;
type RuntimeOptions = ConstructorParameters<typeof GitHubProvider>[2];

/** Release eligibility follows GitHub; metadata always follows the installed architecture. */
export class ReleaseFeed extends GitHubProvider {
  private readonly metadataChannel: string;

  constructor(options: CustomOptions, updater: AppUpdater, runtime: RuntimeOptions) {
    const { owner, repo, channel } = releaseFeedConfig({ ...options });
    super({ provider: "github", owner, repo, channel }, updater, runtime);
    this.metadataChannel = channel;
  }

  // electron-updater otherwise replaces latest-arm64 with beta for prereleases,
  // then falls back to latest. Neither filename identifies the Mac architecture.
  protected override getCustomChannelName(): string {
    return super.getCustomChannelName(this.metadataChannel);
  }

  protected override getDefaultChannelName(): string {
    return this.getCustomChannelName();
  }
}

/** Points the updater at the feed, keeping electron-builder's repository, signing metadata and cache configuration. */
export function useReleaseFeed(updater: Pick<AppUpdater, "setFeedURL">, config: ReleaseFeedConfig): void {
  updater.setFeedURL({ ...config, provider: "custom", updateProvider: ReleaseFeed });
}
