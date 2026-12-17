import { parseAst, type Plugin } from "vite";

/**
 * V8 and Blink keep every script's source text for as long as it runs: one byte per character while the text is all
 * ASCII, two bytes for every character once a single one is not. An ellipsis in a label doubles a whole chunk, so this
 * writes each chunk's other characters as the escapes that read back to the same program (about 14 MB less at rest
 * across the renderer, main and the core).
 */
export function asciiChunks(): Plugin {
  return {
    name: "openorc:ascii-chunks",
    apply: "build",
    enforce: "post",
    // After every renderChunk hook: Vite's own last pass prints string values back as they read.
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) if (chunk.type === "chunk" && !isAscii(chunk.code)) chunk.code = toAscii(chunk.code);
    },
  };
}

/** One UTF-16 unit beyond ASCII, and with the u flag one code point. */
const UNIT = /[\u0080-\uffff]/g;
const CODE_POINT = /[\u0080-\u{10ffff}]/gu;
const isAscii = (text: string) => !/[\u0080-\uffff]/.test(text);

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface Regex {
  pattern: string;
  flags: string;
}

/**
 * The same program in ASCII: strings, untagged templates, regular expressions and names are escaped, and comments keep
 * the escapes as text. A tagged template's raw text is the program's to read, so it stays as written.
 *
 * The program's own text is the one thing that reads back differently: a function's `toString()` and a pattern's
 * `.source` hold the escapes. A pattern still matches the same, and so does one rebuilt from its `.source` with the
 * same flags. Rebuilt without the `u` or `v` flag it was written with, an escape such as `\u{1f600}` no longer names a
 * character.
 */
export function toAscii(code: string): string {
  const program = parseAst(code) as unknown as Node;
  const spans: Array<{ start: number; end: number; text: string }> = [];
  const starts = new Set<number>();
  const replace = (node: Node, text: string) => {
    // A shorthand property's key and value are two nodes over the same name.
    if (!starts.has(node.start)) spans.push({ start: node.start, end: node.end, text });
    starts.add(node.start);
  };
  visit(program, false, (node, tagged) => {
    if (!LEAVES.has(node.type) || isAscii(code.slice(node.start, node.end))) return;
    if (node.type === "Identifier") replace(node, codePoints(node["name"] as string));
    else if (node.type === "PrivateIdentifier") replace(node, `#${codePoints(node["name"] as string)}`);
    else if (node.type === "TemplateElement") replace(node, tagged ? code.slice(node.start, node.end) : templateText((node["value"] as { cooked: string }).cooked));
    else if (typeof node["value"] === "string") replace(node, JSON.stringify(node["value"]).replace(UNIT, unit));
    else if (node["regex"]) replace(node, regexLiteral(node["regex"] as Regex));
  });
  let out = "";
  let at = 0;
  // What no node covers is whitespace and comments.
  const copy = (until: number) => {
    out += code.slice(at, until).replace(CODE_POINT, betweenNodes);
  };
  for (const { start, end, text } of spans.sort((a, b) => a.start - b.start)) {
    copy(start);
    out += text;
    at = end;
  }
  copy(code.length);
  const difference = firstDifference(program, parseAst(out) as unknown as Node, "program");
  if (difference) throw new Error(`openorc:ascii-chunks changed the program at ${difference}`);
  return out;
}

const LEAVES = new Set(["Identifier", "PrivateIdentifier", "TemplateElement", "Literal"]);

function visit(node: Node, tagged: boolean, onNode: (node: Node, tagged: boolean) => void): void {
  onNode(node, tagged);
  for (const [key, value] of Object.entries(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (!isNode(child)) continue;
      // The tagged template's quasi: its text is the tag's to read raw, its expressions are ordinary code.
      if (node.type === "TaggedTemplateExpression" && key === "quasi") {
        for (const element of child["quasis"] as Node[]) onNode(element, true);
        for (const expression of child["expressions"] as Node[]) visit(expression, false, onNode);
      } else visit(child, false, onNode);
    }
  }
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Node).type === "string";

/** A line separator still ends a line comment, other spaces still separate tokens, and the rest is comment text. */
function betweenNodes(char: string): string {
  if (char === "\u2028" || char === "\u2029") return "\n";
  return /\s/u.test(char) ? " " : codePoints(char);
}

const unit = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
const codePoints = (text: string) => text.replace(CODE_POINT, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
const templateText = (cooked: string) => cooked.replace(/[\\`]|\$(?=\{)|\r/g, (char) => (char === "\r" ? "\\r" : `\\${char}`)).replace(UNIT, unit);

/** A pattern's characters as escapes: by code point with the u or v flag, by UTF-16 unit without, as the pattern reads them. */
function regexLiteral({ pattern, flags }: Regex): string {
  const unicode = /[uv]/.test(flags);
  let out = "";
  let escaped = false;
  for (const char of pattern) {
    if (isAscii(char)) {
      out += char;
      escaped = char === "\\" && !escaped;
      continue;
    }
    // A backslash before such a character is an identity escape: the \u escape that replaces both matches the same.
    if (escaped) out = out.slice(0, -1);
    out += unicode ? codePoints(char) : char.split("").map(unit).join("");
    escaped = false;
  }
  return `/${out}/${flags}`;
}

/** Where two trees hold different programs, ignoring positions, raw text and how a pattern spells its characters. */
function firstDifference(before: unknown, after: unknown, path: string): string | null {
  if (typeof before !== "object" || before === null) return before === after ? null : path;
  if (typeof after !== "object" || after === null) return path;
  if (Array.isArray(before)) return firstListDifference(before, after, path);
  const regex = (before as { regex?: Regex }).regex;
  if (regex) {
    const escaped = (after as { regex?: Regex }).regex;
    return escaped && regexLiteral(regex) === `/${escaped.pattern}/${escaped.flags}` ? null : path;
  }
  for (const key of Object.keys(before)) {
    if (WRITTEN.has(key)) continue;
    const found = firstDifference((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key], `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

/** What a node says of how it was written, where it stood and its raw text, and nothing of the program. */
const WRITTEN = new Set(["start", "end", "raw"]);

/** Where a list differs from what stands in its place: in what that is, in length, or at its first differing item. */
function firstListDifference(before: unknown[], after: object, path: string): string | null {
  if (!Array.isArray(after) || before.length !== after.length) return path;
  for (let index = 0; index < before.length; index++) {
    const found = firstDifference(before[index], after[index], `${path}[${index}]`);
    if (found) return found;
  }
  return null;
}
