import type { CanvasFontData, CanvasNode } from "@openorc/protocol";
import { describe, expect, it } from "vitest";
import { readCanvasFile, writeCanvasFile } from "./file.js";
import { familiesIn, fontFamiliesUsed, fontOps, layerFamily } from "./fonts.js";
import { DocStore } from "./store.js";

const CANVAS = "11111111-1111-4111-8111-111111111111";

function layer(id: string, parentId: string, extra: Partial<CanvasNode> = {}): CanvasNode {
  return { id, type: "frame", parentId, index: `a${id}`, name: id, style: {}, ...extra };
}

describe("canvas typefaces", () => {
  it("finds every typeface the layers name, in font-family, the font shorthand and text runs, generic names left out", () => {
    const nodes = [
      layer("a", CANVAS, { style: { fontFamily: '"DM Sans", Inter, sans-serif' } }),
      layer("b", CANVAS, { style: { font: "italic 600 14px/1.4 'Playfair Display', serif" } }),
      layer("c", CANVAS, {
        type: "text",
        text: "Hi",
        spans: [
          { text: "Hi", style: { fontFamily: "dm sans, monospace" } },
          { text: "!", style: { fontFamily: "Lora" } },
        ],
      }),
      layer("d", CANVAS, { style: { fontFamily: "system-ui, -apple-system, var(--font)" } }),
    ];

    expect(fontFamiliesUsed(nodes)).toEqual(["DM Sans", "Inter", "Playfair Display", "Lora"]);
  });

  it("draws a frame and everything in it in a chosen typeface, inner layers and text runs letting theirs go", () => {
    const store = new DocStore(CANVAS, [
      layer("card", CANVAS, { style: { fontFamily: "Inter" } }),
      layer("title", "card", { type: "text", text: "Hello", style: { font: "600 20px/1.2 Lora, serif", color: "#111" } }),
      layer("body", "card", { type: "text", text: "Bold words", spans: [{ text: "Bold", style: { fontFamily: "Lora", fontWeight: 600 } }, { text: " words" }] }),
      layer("note", CANVAS, { type: "text", text: "Aside", style: { fontFamily: "Lora" } }),
    ]);
    const stack = '"DM Sans", sans-serif';
    expect(familiesIn(store, ["card"]).sort()).toEqual(["Inter", "Lora"]);

    store.apply(fontOps(store, ["card", "title"], stack));

    expect(store.get("card")!.style["fontFamily"]).toBe(stack);
    expect(store.get("title")!.style).toEqual({ font: `600 20px/1.2 ${stack}`, color: "#111" });
    expect(store.get("body")!.spans).toEqual([{ text: "Bold", style: { fontWeight: 600 } }, { text: " words" }]);
    expect(store.get("note")!.style["fontFamily"]).toBe("Lora");
    expect(["card", "title", "body", "note"].map((id) => layerFamily(store, id))).toEqual(["DM Sans", "DM Sans", "DM Sans", "Lora"]);
    expect(familiesIn(store, ["card"])).toEqual(["DM Sans"]);
    expect(familiesIn(store, ["card", "note"]).sort()).toEqual(["DM Sans", "Lora"]);
  });

  it("names the default typeface for a layer nothing around sets one for", () => {
    const store = new DocStore(CANVAS, [layer("a", CANVAS), layer("b", "a", { style: { fontFamily: "monospace" } })]);

    expect(layerFamily(store, "a")).toBe("Inter");
    expect(layerFamily(store, "b")).toBe("monospace");
  });

  it("keeps a canvas file's typefaces, and leaves out any that could not be drawn safely", () => {
    const face = { family: "DM Sans", file: `${"a".repeat(64)}.woff2`, weight: "100 1000", style: "normal" as const, unicodeRange: "U+0000-00FF", data: "d09GMgABAAA=" };
    const fonts: CanvasFontData[] = [
      face,
      { ...face, family: "DM Sans</style><script>" },
      { ...face, weight: "bold; src: url(x)" },
      { ...face, data: "not base64!" },
      { ...face, file: "../../escape.woff2" },
    ];

    const opened = readCanvasFile(writeCanvasFile("Type", CANVAS, [layer("a", CANVAS)], {}, fonts), CANVAS);

    expect(opened.fonts).toEqual([face]);
  });
});
