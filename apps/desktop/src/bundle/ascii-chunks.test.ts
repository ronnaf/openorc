import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { toAscii } from "./ascii-chunks";

/** What a program leaves in `result`, read as JSON so values from the other realm compare plainly. */
const run = (code: string) => {
  const sandbox: { result?: unknown } = {};
  runInNewContext(code, sandbox);
  return JSON.parse(JSON.stringify(sandbox.result)) as unknown;
};
const nonAscii = /[\u0080-\uffff]/;

/** Each case leaves in `result` a value built from text that is not ASCII; the escaped program must leave the same. */
const cases: Record<string, string> = {
  strings: `globalThis.result = ["caf\u00e9 \u2014 \u2026", 'it\u2019s', "\u{1F600}", "\\u00e9 already escaped \u00e9"];`,
  templates: "const name = '\u00e9'; globalThis.result = [`${name} \u2192 \\` \\${not} \\\\ \u{1F600}`, `\u2014`.length];",
  "tagged templates keep their raw text": "const raw = (strings) => strings.raw.join('|'); globalThis.result = [String.raw`a\u2014b\\n`, raw`\u00e9${1}\u{1F600}`];",
  "patterns with and without the u flag":
    "globalThis.result = [/[\u2713\u274c\u00d7]+/.exec('x\u2713\u00d7y')[0], /\u{1F600}+/u.test('\u{1F600}\u{1F600}'), /^\u{1F600}$/.test('\u{1F600}'), /[\u{1F600}]/u.test('\u{1F600}'), /a\\\u00e9/.test('a\u00e9'), /\\\\\u00e9/.test('\\\\\u00e9')];",
  names:
    "class Caf\u00e9 { #\u00e9 = 1; get() { return this.#\u00e9; } } const \u00e9 = 2; const o = { \u00e9 }; globalThis.result = [new Caf\u00e9().get(), o.\u00e9, Caf\u00e9.name, Object.keys(o)];",
  "comments and whitespace": "// caf\u00e9 \u2014 a note\n/* \u2026 */ const a\u00a0= 1;\u00a0// line\u2028const b = 2;\nglobalThis.result = [a, b];",
};

describe("toAscii", () => {
  for (const [name, code] of Object.entries(cases)) {
    it(`escapes ${name} without changing what the program does`, () => {
      expect(nonAscii.test(code)).toBe(true);
      const ascii = toAscii(code);
      // Tagged templates are the one place text stays as written.
      if (!name.startsWith("tagged")) expect(nonAscii.test(ascii)).toBe(false);
      expect(run(ascii)).toEqual(run(code));
    });
  }

  it("leaves an ASCII program as it is", () => {
    const code = "const a = 'plain'; // note\nexport { a };";
    expect(toAscii(code)).toBe(code);
  });
});
