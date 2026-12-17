import { CANVAS_FONT, fontFamiliesUsed, type DocStore } from "@openorc/canvas";
import type { CanvasNode } from "@openorc/protocol";
import { core } from "../rpc";

/** Typefaces this window draws, each asked of the core once. One that failed, offline say, is asked again when next used. */
const families = new Map<string, Promise<void>>();

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** Draws a typeface on this window's canvases: its faces, sent by the core from this computer or Google Fonts. */
export function loadFontFamily(family: string): Promise<void> {
  const key = family.toLowerCase();
  let pending = families.get(key);
  if (!pending) {
    pending = core.call("canvas.loadFont", { family }).then(async (faces) => {
      const added = faces.map(({ family: name, data, weight, style, unicodeRange }) => {
        const face = new FontFace(name, bytesOf(data), unicodeRange ? { weight, style, unicodeRange } : { weight, style });
        document.fonts.add(face);
        return face;
      });
      await Promise.all(added.map((face) => face.loaded));
    });
    pending.catch(() => families.delete(key));
    families.set(key, pending);
  }
  return pending;
}

function loadFamilies(nodes: Iterable<CanvasNode>): void {
  for (const family of fontFamiliesUsed(nodes)) void loadFontFamily(family).catch(() => undefined);
}

/** Draws a canvas's text in the typefaces it names, as layers come to name them, and in the canvas's default. */
export function watchCanvasFonts(store: DocStore): () => void {
  void loadFontFamily(CANVAS_FONT).catch(() => undefined);
  loadFamilies(store.all());
  return store.onChange((change) => loadFamilies([...change.after.values()].filter((node) => node !== null)));
}

/**
 * Readies a family's name drawn in its own typeface, for the font list, and gives the name it draws under: a name of its
 * own, since the file holds only the letters of the family's name.
 */
export async function drawPreview(family: string): Promise<string> {
  const preview = await core.call("canvas.fontPreview", { family });
  if (!preview) throw new Error(`${family} has no preview.`);
  const name = `OpenOrc preview ${family}`;
  const face = new FontFace(name, bytesOf(preview.data));
  document.fonts.add(face);
  await face.loaded;
  return name;
}
