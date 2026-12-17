import { layersPicture } from "@openorc/canvas";
import type { CanvasPictureRequest, CanvasToolResult } from "@openorc/protocol";
import type { CanvasFonts } from "./fonts.js";
import type { CanvasService } from "./service.js";

export type CanvasImage = NonNullable<CanvasToolResult["image"]>;
export type CanvasPicture = (request: CanvasPictureRequest) => Promise<CanvasImage>;

/** How long a picture waits for a typeface still downloading. One that takes longer draws in the next picture. */
const FONT_WAIT_MS = 8_000;

/** Pictures of canvases, which the host draws: what an agent looks at, and layers a person copies as an image. */
export class CanvasPictures {
  constructor(private readonly deps: { service: CanvasService; fonts: CanvasFonts; draw?: CanvasPicture | undefined }) {}

  /** The whole canvas, or one layer and what is inside it, with room around it. */
  look(canvasId: string, focus: string | null): Promise<CanvasImage> {
    return this.draw({ canvasId, nodes: [...this.deps.service.store(canvasId).all()], focus: focus ? [focus] : [], purpose: "look" });
  }

  /** Layers as a person copies them, each with what is inside it and nothing else from the canvas: a PNG, base64. */
  async png(canvasId: string, ids: readonly string[]): Promise<string> {
    const picture = layersPicture(this.deps.service.store(canvasId), ids);
    if (!picture.focus.length) throw new Error("Those layers aren't on the canvas any more.");
    return (await this.draw({ canvasId, ...picture, purpose: "copy" })).data;
  }

  private async draw(request: Omit<CanvasPictureRequest, "fonts">): Promise<CanvasImage> {
    if (!this.deps.draw) throw new Error("Pictures of canvases aren't available here.");
    return this.deps.draw({ ...request, fonts: await this.deps.fonts.fontsFor(request.nodes, FONT_WAIT_MS) });
  }
}
