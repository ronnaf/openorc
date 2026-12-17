import type { CanvasNode, CanvasNodePatch } from "@openorc/protocol";
import { tagOf } from "./model.js";

export const tagNames: Record<string, string> = { div: "Frame", a: "Link", ul: "List", ol: "List", li: "List item", hr: "Divider", img: "Image", svg: "Vector" };

export function textName(text: string): string {
  const line = text.split("\n")[0]!.trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line || "Text";
}

export function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function connectorName(label: string | undefined): string {
  return label ? textName(label) : "Connector";
}

/** The name a layer has when nobody named it: its words for text and a labelled connector, otherwise what it is. */
export function defaultName(node: CanvasNode): string {
  if (node.type === "text") return textName(node.text ?? "");
  if (node.type === "connector") return connectorName(node.text);
  if (node.type === "image") return node.attrs?.["alt"] ?? tagNames["img"]!;
  const tag = tagOf(node);
  return tagNames[tag] ?? capitalize(tag);
}

/** New words for a text layer or a connector's label. A name that came from the old words follows them; a chosen one stays. */
export function wordsPatch(node: CanvasNode, text: string | null): CanvasNodePatch {
  if (node.name !== defaultName(node)) return { text };
  return { text, name: defaultName({ ...node, text: text ?? "" }) };
}
