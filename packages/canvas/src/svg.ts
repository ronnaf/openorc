import { parse, HTMLElement, TextNode } from "node-html-parser";
import { mapImages } from "./css.js";

/** Names as SVG spells them, found whatever case they were written in. */
const spelled = (names: readonly string[]): ReadonlyMap<string, string> => new Map(names.map((name) => [name.toLowerCase(), name]));

/** The elements a drawing is made of. Any other element is left out with everything inside it. */
const drawingElements = spelled([
  ...["svg", "g", "defs", "symbol", "use", "switch", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "image"],
  ...["text", "tspan", "textPath", "linearGradient", "radialGradient", "stop", "pattern", "clipPath", "mask", "marker", "filter"],
  ...["feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix", "feDiffuseLighting", "feDisplacementMap", "feDistantLight", "feDropShadow"],
  ...["feFlood", "feFuncA", "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feImage", "feMerge", "feMergeNode", "feMorphology", "feOffset", "fePointLight"],
  ...["feSpecularLighting", "feSpotLight", "feTile", "feTurbulence"],
]);
/** Elements whose text is drawn. Text anywhere else draws nothing and is left out. */
const textElements = new Set(["text", "tspan", "textPath"]);

/** The attributes a drawing is made of: geometry, paint, type, and the settings of gradients, patterns, markers and filters. */
const drawingAttributes = spelled([
  ...["id", "style", "href", "viewBox", "preserveAspectRatio", "x", "y", "width", "height", "transform", "d", "points", "cx", "cy", "r", "rx", "ry", "x1", "y1", "x2", "y2"],
  ...["pathLength", "dx", "dy", "rotate", "textLength", "lengthAdjust", "startOffset", "method", "spacing", "side", "xml:space", "systemLanguage", "requiredExtensions", "requiredFeatures"],
  ...["alignment-baseline", "baseline-shift", "clip-path", "clip-rule", "color", "color-interpolation", "color-interpolation-filters", "direction", "display", "dominant-baseline"],
  ...["fill", "fill-opacity", "fill-rule", "filter", "flood-color", "flood-opacity", "font-family", "font-size", "font-size-adjust", "font-stretch", "font-style", "font-variant"],
  ...["font-weight", "glyph-orientation-horizontal", "glyph-orientation-vertical", "image-rendering", "isolation", "kerning", "letter-spacing", "lighting-color", "marker"],
  ...["marker-end", "marker-mid", "marker-start", "mask", "mask-type", "mix-blend-mode", "opacity", "overflow", "paint-order", "shape-rendering", "stop-color", "stop-opacity"],
  ...["stroke", "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-opacity", "stroke-width", "text-anchor"],
  ...["text-decoration", "text-rendering", "transform-box", "transform-origin", "unicode-bidi", "vector-effect", "visibility", "white-space", "word-spacing", "writing-mode"],
  ...["gradientUnits", "gradientTransform", "spreadMethod", "fx", "fy", "fr", "offset", "patternUnits", "patternContentUnits", "patternTransform", "clipPathUnits", "maskUnits"],
  ...["maskContentUnits", "markerWidth", "markerHeight", "markerUnits", "refX", "refY", "orient", "filterUnits", "primitiveUnits", "in", "in2", "result", "mode", "type", "values"],
  ...["stdDeviation", "edgeMode", "operator", "k1", "k2", "k3", "k4", "radius", "scale", "xChannelSelector", "yChannelSelector", "baseFrequency", "numOctaves", "seed"],
  ...["stitchTiles", "surfaceScale", "diffuseConstant", "specularConstant", "specularExponent", "kernelUnitLength", "kernelMatrix", "order", "divisor", "bias", "targetX"],
  ...["targetY", "preserveAlpha", "azimuth", "elevation", "z", "pointsAtX", "pointsAtY", "pointsAtZ", "limitingConeAngle", "tableValues", "slope", "intercept", "amplitude", "exponent"],
]);
/** Root attributes that belong to the svg's layer rather than its drawing, so code never writes them twice. */
const layerAttributes = new Set(["style", "width", "height", "id"]);
/** What a reference may point at: something in the drawing itself, or an inline picture. */
const drawnReference = /^(?:#|data:image\/(?:png|jpeg|gif|webp);)/i;
/** Deeper than any drawing nests. Elements past it are left out, so no markup is deep enough to exhaust the stack. */
const MAX_DEPTH = 64;

/**
 * An SVG layer's markup with nothing in it but drawing. Inline SVG is part of the page it is drawn in, where a style
 * element restyles the whole window and other elements run, load or cover things, so the markup is never passed on:
 * it is written again from the drawing elements and attributes read in it, with every value and all text escaped.
 * What comes out holds only those tags however a browser reads it, so nothing hides in text another parser sees as
 * markup. References reach only into the drawing or to inline pictures, and nothing is loaded from elsewhere.
 */
export function sanitizeSvg(markup: string): string {
  const root = parse(markup, { comment: false, lowerCaseTagName: false }).querySelector("svg");
  return root ? drawing(root, 0) : "";
}

function drawing(element: HTMLElement, depth: number): string {
  const name = drawingElements.get(element.rawTagName.toLowerCase());
  if (!name || depth > MAX_DEPTH) return "";
  const words = textElements.has(name);
  const inside = element.childNodes
    .map((child) => {
      if (child instanceof HTMLElement) return drawing(child, depth + 1);
      return words && child instanceof TextNode ? escapeText(child.rawText) : "";
    })
    .join("");
  const attributes = (depth === 0 ? ' xmlns="http://www.w3.org/2000/svg"' : "") + drawnAttributes(element, depth === 0);
  return inside ? `<${name}${attributes}>${inside}</${name}>` : `<${name}${attributes}/>`;
}

function drawnAttributes(element: HTMLElement, root: boolean): string {
  const written = new Set<string>();
  let out = "";
  for (const [raw, value] of Object.entries(element.attributes)) {
    const lower = raw.toLowerCase();
    const name = lower === "xlink:href" ? "href" : drawingAttributes.get(lower);
    if (!name || written.has(name) || (root && layerAttributes.has(name)) || !drawnValue(name, value)) continue;
    written.add(name);
    out += ` ${name}="${escapeAttribute(value)}"`;
  }
  return out;
}

/** Whether an attribute's value stays within the drawing: no reference or image that reaches outside it. */
function drawnValue(name: string, value: string): boolean {
  if (name === "href") return drawnReference.test(value.trim());
  let within = true;
  const read = mapImages(value, (address, written) => {
    within &&= address.startsWith("#");
    return written;
  });
  return read !== null && within;
}

/** Text as parsers read it back as text. Character references stay as they were written. */
function escapeText(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const idAttribute = /(\s)id\s*=\s*(["'])(.*?)\2/g;
/** url(#id), bare or quoted, with quotes written as entities too, as attributes often hold them. */
const urlReference = /url\(\s*((?:["']|&quot;)?)#([^"'&)\s]+)\1\s*\)/g;
const hrefReference = /(\s(?:xlink:)?href\s*=\s*)(["'])#(.*?)\2/g;
const idListReference = /(\saria-(?:labelledby|describedby)\s*=\s*)(["'])(.*?)\2/g;
/** The suffix a layer id leaves on an id it scoped. */
const scopeSuffix = /-[0-9A-Za-z]{16}$/;

/**
 * SVG markup whose ids, and the references to them, end in a layer's id. Ids are global to a page, so copies of one SVG
 * that share a mask or gradient id all draw from the first copy, and break when it is hidden. An id scoped before is
 * scoped again rather than growing.
 */
export function scopeSvgIds(markup: string, nodeId: string): string {
  const ids = new Set([...markup.matchAll(idAttribute)].map((match) => match[3]!));
  if (!ids.size) return markup;
  const scoped = (id: string) => (ids.has(id) ? `${id.replace(scopeSuffix, "")}-${nodeId}` : id);
  return markup
    .replace(idAttribute, (_, space: string, quote: string, id: string) => `${space}id=${quote}${scoped(id)}${quote}`)
    .replace(urlReference, (_, quote: string, id: string) => `url(${quote}#${scoped(id)}${quote})`)
    .replace(hrefReference, (_, start: string, quote: string, id: string) => `${start}${quote}#${scoped(id)}${quote}`)
    .replace(idListReference, (_, start: string, quote: string, list: string) => `${start}${quote}${list.replace(/\S+/g, scoped)}${quote}`);
}
