import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { canvases, type Db } from "@openorc/db";
import { ASSET_PREFIX, assetFileOf, canvasFileName, imagesShown, readCanvasFile, renameImages, writeCanvasFile } from "@openorc/canvas";
import { CANVAS_LIMITS, type CanvasImageType, type CanvasSummary } from "@openorc/protocol";
import { MAX_IMAGE_FILE_BYTES } from "../services/profile-assets.js";
import type { CanvasFonts } from "./fonts.js";
import type { CanvasService } from "./service.js";

const extensions: Record<CanvasImageType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const types: Record<string, CanvasImageType> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** A kept image nothing shows is removed once it is this old, so an undo soon after a delete still finds it. */
const UNUSED_IMAGE_AGE_MS = 24 * 60 * 60 * 1000;
/** How long an export waits for a typeface still downloading. One that takes longer is left out of the file. */
const EXPORT_FONT_WAIT_MS = 15_000;

/** The folder canvases keep their images in, each named by the SHA-256 of its bytes. */
export function canvasImagesDir(dataDir: string): string {
  return path.join(dataDir, "canvas-assets");
}

/** Images, export and import for canvases: everything that reads or writes a file. */
export class CanvasFiles {
  constructor(private readonly deps: { db: Db; dataDir: string; service: CanvasService; fonts: CanvasFonts; chooseDownload?: (name: string) => Promise<string | null> }) {}

  /** Keeps an image for a canvas and returns the source image layers show it by. The same image is kept once. */
  async addImage(canvasId: string, type: CanvasImageType, base64: string): Promise<{ src: string }> {
    this.deps.service.get(canvasId);
    const file = await this.keep(Buffer.from(base64, "base64"), type);
    if (!file) throw new Error("This image can't be added. Use a PNG, JPEG, GIF or WebP up to 32 MB.");
    return { src: ASSET_PREFIX + file };
  }

  /** Writes the canvas as one file where the person chooses. Null when they cancel. */
  async export(canvasId: string): Promise<{ path: string } | null> {
    if (!this.deps.chooseDownload) throw new Error("Saving files isn't available here.");
    const canvas = this.deps.service.get(canvasId);
    const nodes = [...this.deps.service.store(canvasId).all()];
    const images: Record<string, string> = {};
    for (const file of imagesShown(nodes)) {
      const bytes = await readFile(path.join(canvasImagesDir(this.deps.dataDir), file)).catch(() => null);
      if (bytes) images[file] = bytes.toString("base64");
    }
    const target = await this.deps.chooseDownload(canvasFileName(canvas.name));
    if (!target) return null;
    const fonts = await this.deps.fonts.fontsFor(nodes, EXPORT_FONT_WAIT_MS);
    await writeFile(target, writeCanvasFile(canvas.name, canvasId, nodes, images, fonts));
    return { path: target };
  }

  /** A canvas file as a new canvas of the project: an independent copy, with only what passes every check. */
  async import(projectId: string, fileName: string, content: string): Promise<CanvasSummary> {
    const id = randomUUID();
    const opened = readCanvasFile(content, id);
    const names = new Map<string, string | null>();
    for (const [file, data] of Object.entries(opened.images)) {
      const type = types[file.split(".").pop() ?? ""];
      names.set(file, type ? await this.keep(Buffer.from(data, "base64"), type) : null);
    }
    await this.deps.fonts.adopt(opened.fonts);
    const canvas = this.deps.service.create(projectId, opened.name ?? path.parse(fileName).name.slice(0, CANVAS_LIMITS.name), id);
    canvases.save(this.deps.db, id, renameImages(opened.nodes, names), []);
    return canvas;
  }

  /** Removes kept images no canvas shows any more, once they are old enough that no undo would want them back. */
  async sweep(now: number = Date.now()): Promise<void> {
    const dir = canvasImagesDir(this.deps.dataDir);
    const files = await readdir(dir).catch(() => [] as string[]);
    if (!files.length) return;
    const shown = new Set(canvases.imageSources(this.deps.db).flatMap((src) => assetFileOf(src) ?? []));
    for (const file of files) {
      if (shown.has(file)) continue;
      const info = await stat(path.join(dir, file)).catch(() => null);
      if (info && now - info.mtimeMs > UNUSED_IMAGE_AGE_MS) await unlink(path.join(dir, file)).catch(() => undefined);
    }
  }

  /** Writes image bytes once under their hash and returns the file name, or null when they are not an image of `type`. */
  private async keep(bytes: Buffer, type: CanvasImageType): Promise<string | null> {
    if (!bytes.length || bytes.length > MAX_IMAGE_FILE_BYTES || !isImage(bytes, type)) return null;
    const file = `${createHash("sha256").update(bytes).digest("hex")}.${extensions[type]}`;
    const dir = canvasImagesDir(this.deps.dataDir);
    const target = path.join(dir, file);
    if (await stat(target).catch(() => null)) return file;
    await mkdir(dir, { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes);
    await rename(temporary, target);
    return file;
  }
}

/** Whether the bytes start the way an image of this type does. */
function isImage(bytes: Buffer, type: CanvasImageType): boolean {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (type === "image/png") return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === "image/jpeg") return starts(0xff, 0xd8, 0xff);
  if (type === "image/gif") return starts(0x47, 0x49, 0x46, 0x38);
  return starts(0x52, 0x49, 0x46, 0x46) && bytes.subarray(8, 12).toString("latin1") === "WEBP";
}
