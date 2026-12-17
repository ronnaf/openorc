import type { CanvasFontFamily } from "@openorc/protocol";

/** A Google Fonts family as the catalog lists it: its kind, its weights and, for a variable family, its weight range. */
export interface GoogleFamily extends CanvasFontFamily {
  /** Upright weights, 100 to 1000 in steps of 100. */
  weights: number[];
  /** Italic weights. Empty when the family has no italics. */
  italics: number[];
  variable: [min: number, max: number] | null;
}

/** One @font-face rule of a Google Fonts css2 stylesheet. */
export interface StylesheetFace {
  style: "normal" | "italic";
  /** "400", or "100 900" for a variable file. */
  weight: string;
  url: string;
  unicodeRange: string | null;
  /** The subset Google names in the comment above the rule, such as "latin". Absent for a family's name alone. */
  subset: string | null;
}

/** Subsets worth keeping: every Latin-script language. A family without them keeps what it has. */
const wantedSubsets = new Set(["latin", "latin-ext"]);

/** The @font-face rules in a css2 stylesheet, in order. */
export function parseStylesheet(css: string): StylesheetFace[] {
  const faces: StylesheetFace[] = [];
  for (const match of css.matchAll(/(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/g)) {
    const descriptors = new Map<string, string>();
    for (const declaration of match[2]!.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon > 0) descriptors.set(declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim());
    }
    const url = /url\(\s*['"]?([^'")]+)['"]?\s*\)/.exec(descriptors.get("src") ?? "")?.[1];
    if (!url) continue;
    faces.push({
      style: descriptors.get("font-style") === "italic" ? "italic" : "normal",
      weight: descriptors.get("font-weight") ?? "400",
      url,
      unicodeRange: descriptors.get("unicode-range") ?? null,
      subset: match[1] ?? null,
    });
  }
  return faces;
}

/** The faces to keep from a family's stylesheet: its Latin subsets, or everything when it has none. */
export function latinFaces(faces: readonly StylesheetFace[]): StylesheetFace[] {
  const latin = faces.filter((face) => face.subset && wantedSubsets.has(face.subset));
  return latin.length ? latin : [...faces];
}

const familyParam = (family: string) => encodeURIComponent(family).replace(/%20/g, "+");

/** A family as the css2 API's family parameter, asking for every weight and italic it has: "Inter:ital,wght@0,100..900;1,100..900". */
export function css2Family(font: GoogleFamily): string {
  const name = familyParam(font.family);
  const range = font.variable ? `${font.variable[0]}..${font.variable[1]}` : null;
  const axis = (weights: readonly number[]) => (range ? [range] : weights.map(String));
  if (!font.italics.length) {
    if (!range && font.weights.length === 1 && font.weights[0] === 400) return name;
    return `${name}:wght@${axis(font.weights).join(";")}`;
  }
  const tuples = [...(font.weights.length ? axis(font.weights).map((weight) => `0,${weight}`) : []), ...axis(font.italics).map((weight) => `1,${weight}`)];
  return `${name}:ital,wght@${tuples.join(";")}`;
}

/** The css2 parameter for one face that draws only the family's own name, for showing it in its typeface. */
export function previewFamily(font: GoogleFamily): string {
  const italic = !font.weights.length;
  const weight = nearestWeight(italic ? font.italics : font.weights, 400) ?? 400;
  return `${familyParam(font.family)}:ital,wght@${italic ? 1 : 0},${weight}&text=${encodeURIComponent(font.family)}`;
}

/** The available weight closest to the wanted one. Ties go heavier from 400 up and lighter below, as CSS matching does. */
export function nearestWeight(weights: readonly number[], wanted: number): number | null {
  let best: number | null = null;
  for (const weight of weights) {
    if (best === null) best = weight;
    const distance = Math.abs(weight - wanted) - Math.abs(best - wanted);
    if (distance < 0 || (distance === 0 && (wanted >= 400 ? weight > best : weight < best))) best = weight;
  }
  return best;
}
