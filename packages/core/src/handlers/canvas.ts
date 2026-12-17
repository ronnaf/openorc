import type { CanvasFiles } from "../canvas/files.js";
import type { CanvasFonts } from "../canvas/fonts.js";
import type { CanvasPictures } from "../canvas/pictures.js";
import type { CanvasService } from "../canvas/service.js";
import type { Handlers } from "./types.js";

type CanvasMethod =
  | "canvas.list"
  | "canvas.create"
  | "canvas.rename"
  | "canvas.delete"
  | "canvas.open"
  | "canvas.apply"
  | "canvas.export"
  | "canvas.import"
  | "canvas.addImage"
  | "canvas.fonts"
  | "canvas.loadFont"
  | "canvas.fontPreview"
  | "canvas.png";

export function createCanvasHandlers({
  canvases,
  files,
  fonts,
  pictures,
}: {
  canvases: CanvasService;
  files: CanvasFiles;
  fonts: CanvasFonts;
  pictures: CanvasPictures;
}): Pick<Handlers, CanvasMethod> {
  return {
    "canvas.list": ({ projectId }) => canvases.list(projectId),
    "canvas.create": ({ projectId, name }) => canvases.create(projectId, name),
    "canvas.rename": ({ canvasId, name }) => canvases.rename(canvasId, name),
    "canvas.delete": ({ canvasId }) => {
      canvases.delete(canvasId);
      return null;
    },
    "canvas.open": ({ canvasId }) => canvases.document(canvasId),
    "canvas.apply": ({ canvasId, client, seq, ops }) => {
      canvases.apply(canvasId, ops, { client, seq });
      return null;
    },
    "canvas.export": ({ canvasId }) => files.export(canvasId),
    "canvas.import": ({ projectId, fileName, content }) => files.import(projectId, fileName, content),
    "canvas.addImage": ({ canvasId, type, data }) => files.addImage(canvasId, type, data),
    "canvas.fonts": () => fonts.catalog(),
    "canvas.loadFont": ({ family }) => fonts.loadData(family),
    "canvas.fontPreview": async ({ family }) => {
      const data = await fonts.preview(family);
      return data ? { data } : null;
    },
    "canvas.png": async ({ canvasId, ids }) => ({ data: await pictures.png(canvasId, ids) }),
  };
}
