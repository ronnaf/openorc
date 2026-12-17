// Fetches Google Fonts' family list and writes the catalog canvases draw from: the font picker's list and what agents may name.
// Usage: node scripts/update-font-catalog.mjs
// Each row is [family, category index, upright weights, italic weights, wght min?, wght max?], most used first.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const categories = { "Sans Serif": "sans-serif", Serif: "serif", Display: "display", Handwriting: "handwriting", Monospace: "monospace" };
const ids = Object.values(categories);
const out = path.resolve(import.meta.dirname, "../packages/core/src/canvas/font-catalog.json");

const response = await fetch("https://fonts.google.com/metadata/fonts");
if (!response.ok) throw new Error(`Google Fonts answered ${response.status}.`);
// The body may start with ")]}'" so it cannot run as a script.
const { familyMetadataList } = JSON.parse((await response.text()).replace(/^\)\]\}'\s*/, ""));

/** Named instances only: 100 to 1000 in steps of 100. A variable family's full range is in its wght columns. */
const weightsOf = (fonts, italic) =>
  Object.keys(fonts)
    .filter((key) => key.endsWith("i") === italic)
    .map((key) => Number.parseInt(key, 10))
    .filter((weight) => weight % 100 === 0)
    .sort((a, b) => a - b);

const rows = familyMetadataList
  .sort((a, b) => a.popularity - b.popularity)
  .map((font) => {
    const category = ids.indexOf(categories[font.category]);
    if (category < 0) throw new Error(`${font.family} has an unknown category, ${font.category}.`);
    if (!/^[A-Za-z0-9][A-Za-z0-9 ]{0,99}$/.test(font.family)) throw new Error(`${font.family} has a name a canvas would refuse.`);
    const wght = font.axes.find((axis) => axis.tag === "wght");
    return [font.family, category, weightsOf(font.fonts, false), weightsOf(font.fonts, true), ...(wght ? [wght.min, wght.max] : [])];
  });

// Written the way Prettier formats it, one family per line.
const format = (value) => (Array.isArray(value) ? `[${value.map(format).join(", ")}]` : JSON.stringify(value));
const json = `{\n  "categories": ${format(ids)},\n  "families": [\n${rows.map((row) => `    ${format(row)}`).join(",\n")}\n  ]\n}\n`;
writeFileSync(out, json);

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
console.log(`${rows.length} families: ${kb(Buffer.byteLength(json))} raw, ${kb(gzipSync(json).length)} gzipped. Wrote ${path.relative(process.cwd(), out)}.`);
