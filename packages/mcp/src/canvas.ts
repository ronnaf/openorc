import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CanvasToolInput, type CanvasToolResult } from "@openorc/protocol";

const description = [
  "Draw on this project's canvases, which the person sees in OpenOrc's side panel and edits alongside you and other threads.",
  "Every layer is one HTML element with inline CSS; arrows between layers are connectors that stay attached when layers move.",
  'Text draws in Inter unless font-family names another; any Google Fonts family works by name, such as font-family: "DM Sans", sans-serif.',
  "list shows the canvases. create makes one. read returns a canvas, or one layer by id, as HTML with data-id on every element, plus its connectors.",
  "write adds HTML as new layers: on the canvas at x and y (right of everything when left out), or inside parentId, and gives back every new layer's id.",
  "update changes the layer id: style (camelCase CSS, values as strings, an empty string removes one), text, name, label for a connector, or html that replaces it.",
  "delete removes layers by ids. diagram lays out boxes and the links between them, top to bottom or left to right, as connected boxes; prefer it for flowcharts and architecture.",
  "connect joins layers from and to with an arrow. picture returns an image of the canvas, or of the layer id, to check your work.",
  "canvasId can be left out when the project has one canvas; write and diagram make one when it has none.",
  "A link such as [Hero](openorc://canvas/<canvasId>#<id>) in a message points at one layer: read or picture it with that canvasId and id.",
  "Point the person at a layer the same way; the link opens the canvas beside the thread, on that layer.",
].join(" ");

export function registerCanvasTool(mcp: McpServer, execute: (input: CanvasToolInput) => Promise<CanvasToolResult>): void {
  mcp.registerTool("canvas", { description, inputSchema: CanvasToolInput }, async (input) => {
    const result = await execute(CanvasToolInput.parse(input));
    return { content: [{ type: "text" as const, text: result.text }, ...(result.image ? [{ type: "image" as const, ...result.image }] : [])] };
  });
}
