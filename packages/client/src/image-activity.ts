import type { Block } from "./transcript.js";

/** Existing ledgers retain the original provider item in detail. */
export function isImageView(block: Block): boolean {
  return block.kind === "activity" && (block.detail as { type?: unknown } | undefined)?.type === "imageView";
}

/** The file a viewed picture came from, when its provider kept it; empty otherwise. */
export function imageViewPath(block: Block): string {
  const path = block.kind === "activity" ? (block.detail as { path?: unknown } | undefined)?.path : undefined;
  return typeof path === "string" ? path : "";
}

export function isImageGeneration(block: Block): boolean {
  return block.kind === "activity" && (block.activityKind === "image_generation" || (block.detail as { type?: unknown } | undefined)?.type === "imageGeneration");
}

/** What a picture the agent looked at says of itself: under way, looked at, failed or cut short. */
export function imageViewWords(status: string): string {
  if (status === "running") return "Viewing image";
  if (status === "success") return "Viewed image";
  if (status === "error") return "Image viewing failed";
  return "Image viewing interrupted";
}

/** What a picture the agent made says of itself, in the words its provider uses. */
/** The words a generated picture was drawn from, when its provider kept them; empty otherwise. */
export function imagePrompt(block: Block): string {
  const prompt = block.kind === "activity" ? (block.detail as { revisedPrompt?: unknown } | undefined)?.revisedPrompt : undefined;
  return typeof prompt === "string" ? prompt.trim() : "";
}

export function imageGenerationWords(status: string): string {
  if (status === "running") return "Generating image";
  if (status === "success") return "Generated image";
  if (status === "error") return "Image generation failed";
  return "Image generation interrupted";
}
