import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CANVAS_FONT, fontFamiliesUsed, isFontFace } from "@openorc/canvas";
import type { CanvasFontCategory, CanvasFontData, CanvasFontFace, CanvasFontFamily, CanvasNode } from "@openorc/protocol";
import catalog from "./font-catalog.json";
import { css2Family, latinFaces, parseStylesheet, previewFamily, type GoogleFamily } from "./google-fonts.js";

// Google Fonts serves WOFF2, the smallest format, only to browsers it recognizes.
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const CSS2 = "https://fonts.googleapis.com/css2";
/** Where Google keeps its font files. A stylesheet that names anywhere else is not followed. */
const FILES = "https://fonts.gstatic.com/";
const REQUEST_TIMEOUT_MS = 20_000;
/** The most one typeface file may weigh, from Google or from a canvas file. */
const MAX_FONT_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 256 * 1024;

/** [family, category index, upright weights, italic weights, wght min?, wght max?], as scripts/update-font-catalog.mjs writes them. */
type Row = [string, number, number[], number[], number?, number?];

/** A kept family: its faces, and whether Google sent them or a canvas file brought them. */
interface Manifest {
  family: string;
  source: "google" | "file";
  faces: CanvasFontFace[];
}

/** The folder canvases keep their typefaces in: each file named by the SHA-256 of its bytes, and a list of faces per family. */
export function canvasFontsDir(dataDir: string): string {
  return path.join(dataDir, "canvas-fonts");
}

const isWoff2 = (bytes: Buffer) => bytes.subarray(0, 4).toString("latin1") === "wOF2";

/** A promise's value, or `fallback` when it fails or takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/**
 * The typefaces canvases draw in: every Google Fonts family, by name. A family downloads the first time a canvas uses it
 * and stays in `dir`, so it draws offline from then on. A canvas file's own typefaces fill in families this computer has
 * not downloaded, until Google's copy replaces them.
 */
export class CanvasFonts {
  private readonly families = (catalog.families as unknown as Row[]).map(([family, category, weights, italics, min, max]): GoogleFamily => ({
    family,
    category: catalog.categories[category] as CanvasFontCategory,
    weights,
    italics,
    variable: min !== undefined && max !== undefined ? [min, max] : null,
  }));
  private readonly byName = new Map(this.families.map((font) => [font.family.toLowerCase(), font]));
  private readonly loading = new Map<string, Promise<CanvasFontFace[]>>();
  private readonly previews = new Map<string, Promise<string | null>>();

  constructor(
    private readonly dir: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** Every family, most used first. */
  catalog(): CanvasFontFamily[] {
    return this.families.map(({ family, category }) => ({ family, category }));
  }

  /** A typeface's faces, kept on this computer or downloaded once. Empty for a family Google Fonts doesn't have. */
  load(name: string): Promise<CanvasFontFace[]> {
    const font = this.byName.get(name.trim().toLowerCase());
    if (!font) return Promise.resolve([]);
    let pending = this.loading.get(font.family);
    if (!pending) {
      pending = this.kept(font).then((manifest) => {
        // A canvas file's copy draws now; Google's replaces it for next time.
        if (manifest?.source === "file") void this.download(font).catch(() => undefined);
        return manifest?.faces ?? this.download(font);
      });
      // A failed download, offline say, is tried again next time.
      pending.catch(() => this.loading.delete(font.family));
      this.loading.set(font.family, pending);
    }
    return pending;
  }

  /** A typeface's faces with their bytes, for a page to draw in. */
  async loadData(name: string): Promise<CanvasFontData[]> {
    return this.withData(await this.load(name));
  }

  /**
   * The faces of every typeface the layers draw in, the canvas's default among them, with their bytes. A family that
   * can't be had within `waitMs` is left out, and keeps downloading for next time.
   */
  async fontsFor(nodes: Iterable<CanvasNode>, waitMs: number): Promise<CanvasFontData[]> {
    const loaded = await Promise.all([CANVAS_FONT, ...fontFamiliesUsed(nodes)].map((name) => within(this.load(name), waitMs, [])));
    return this.withData(loaded.flat());
  }

  /**
   * Keeps a canvas file's typefaces that this computer has not downloaded, so its canvas draws as it did for whoever
   * saved it, with nothing to download. Only Google Fonts families are kept, and only files that are fonts.
   */
  async adopt(fonts: readonly CanvasFontData[]): Promise<void> {
    const families = new Map<GoogleFamily, CanvasFontData[]>();
    for (const face of fonts) {
      const font = this.byName.get(face.family.toLowerCase());
      if (font) families.set(font, [...(families.get(font) ?? []), face]);
    }
    for (const [font, faces] of families) {
      if (this.loading.has(font.family) || (await this.kept(font))) continue;
      const kept: CanvasFontFace[] = [];
      for (const { data, ...face } of faces) {
        const bytes = Buffer.from(data, "base64");
        if (isWoff2(bytes) && bytes.length <= MAX_FONT_BYTES) kept.push({ ...face, family: font.family, file: await this.keep(bytes) });
      }
      if (kept.length) await this.writeManifest({ family: font.family, source: "file", faces: kept });
    }
  }

  /** A small file that draws only the family's name in its regular style, base64. Null when it can't be had. */
  preview(name: string): Promise<string | null> {
    const font = this.byName.get(name.trim().toLowerCase());
    if (!font) return Promise.resolve(null);
    let pending = this.previews.get(font.family);
    if (!pending) {
      pending = this.fetchPreview(font).catch(() => {
        this.previews.delete(font.family);
        return null;
      });
      this.previews.set(font.family, pending);
    }
    return pending;
  }

  private async fetchPreview(font: GoogleFamily): Promise<string | null> {
    const face = parseStylesheet(await (await this.request(`${CSS2}?family=${previewFamily(font)}`)).text())[0];
    if (!face?.url.startsWith(FILES)) return null;
    const bytes = Buffer.from(await (await this.request(face.url)).arrayBuffer());
    return bytes.length <= MAX_PREVIEW_BYTES ? bytes.toString("base64") : null;
  }

  /** Faces with their bytes, each file once. A face whose file is gone is left out. */
  private async withData(faces: readonly CanvasFontFace[]): Promise<CanvasFontData[]> {
    const unique = [...new Map(faces.map((face) => [face.file, face])).values()];
    const read = await Promise.all(
      unique.map(async (face) => {
        const bytes = await readFile(path.join(this.dir, face.file)).catch(() => null);
        return bytes ? { ...face, data: bytes.toString("base64") } : null;
      }),
    );
    return read.filter((face) => face !== null);
  }

  /** The family as this computer keeps it, when every file it lists is still here. */
  private async kept(font: GoogleFamily): Promise<Manifest | null> {
    try {
      const manifest = JSON.parse(await readFile(this.manifestPath(font), "utf8")) as Manifest;
      if (!Array.isArray(manifest.faces) || !manifest.faces.length || !manifest.faces.every(isFontFace)) return null;
      await Promise.all(manifest.faces.map((face) => stat(path.join(this.dir, face.file))));
      return manifest;
    } catch {
      return null;
    }
  }

  private async download(font: GoogleFamily): Promise<CanvasFontFace[]> {
    const stylesheet = await (await this.request(`${CSS2}?family=${css2Family(font)}&display=swap`)).text();
    const faces = latinFaces(parseStylesheet(stylesheet)).filter((face) => face.url.startsWith(FILES));
    if (!faces.length) throw new Error(`Google Fonts sent no files for ${font.family}.`);
    const kept = await Promise.all(
      faces.map(async ({ url, weight, style, unicodeRange }): Promise<CanvasFontFace> => {
        const bytes = Buffer.from(await (await this.request(url)).arrayBuffer());
        if (!isWoff2(bytes) || bytes.length > MAX_FONT_BYTES) throw new Error(`Google Fonts sent ${font.family} in a form a canvas can't keep.`);
        return { family: font.family, file: await this.keep(bytes), weight, style, unicodeRange };
      }),
    );
    if (!kept.every(isFontFace)) throw new Error(`Google Fonts described ${font.family} in a way a canvas can't draw.`);
    await this.writeManifest({ family: font.family, source: "google", faces: kept });
    return kept;
  }

  /** Writes a font file once under its hash and returns its name. */
  private async keep(bytes: Buffer): Promise<string> {
    const file = `${createHash("sha256").update(bytes).digest("hex")}.woff2`;
    const target = path.join(this.dir, file);
    if (!(await stat(target).catch(() => null))) await this.writeAtomically(target, bytes);
    return file;
  }

  private writeManifest(manifest: Manifest): Promise<void> {
    return this.writeAtomically(this.manifestPath(manifest), JSON.stringify(manifest));
  }

  private async writeAtomically(target: string, content: Buffer | string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, target);
  }

  private manifestPath(font: { family: string }): string {
    return path.join(this.dir, `${font.family.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.json`);
  }

  /** One retry covers a dropped connection, so a picture rarely falls back to another typeface. */
  private async request(url: string, retries = 1): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      if (retries > 0) return this.request(url, retries - 1);
      throw error;
    }
    if (!response.ok) throw new Error(`Google Fonts answered ${response.status}.`);
    return response;
  }
}
