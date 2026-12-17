import { createCodePlugin, type HighlightResult } from "@streamdown/code";
import { expect, it } from "vitest";
import { syntaxThemes } from "../lib/syntax-colors";

const plugin = createCodePlugin({ themes: [syntaxThemes.light, syntaxThemes.dark] });

function highlight(code: string): Promise<HighlightResult> {
  return new Promise((resolve) => {
    const cached = plugin.highlight({ code, language: "typescript", themes: plugin.getThemes() }, resolve);
    if (cached) resolve(cached);
  });
}

it("highlights different edits in the middle of a code block, including when requested together", async () => {
  const comment = "// " + "description ".repeat(12);
  const sources = ["before", "edited"].map((value) => [comment, `const value = "${value}";`, comment].join("\n"));
  const results = await Promise.all(sources.map(highlight));
  expect(results.map(({ tokens }) => tokens.map((line) => line.map((token) => token.content).join("")).join("\n"))).toEqual(sources);
});

it("reuses recent highlights and releases earlier versions of a streaming code block", async () => {
  const first = "// " + "sample ".repeat(320);
  const initial = await highlight(first);
  expect(await highlight(first)).toBe(initial);
  let code = first;
  for (let line = 0; line < 40; line++) {
    code += `\nconst item${line} = ${line};`;
    await highlight(code);
  }
  const latest = await highlight(code);
  expect(await highlight(code)).toBe(latest);
  expect(await highlight(first)).not.toBe(initial);
});

it("bounds short snippets and can display code larger than the cache", async () => {
  const first = "const count = 0;";
  const initial = await highlight(first);
  for (let count = 1; count <= 80; count++) await highlight(`const count = ${count};`);
  expect(await highlight(first)).not.toBe(initial);

  const large = "// " + "sample ".repeat(12000);
  const result = await highlight(large);
  expect(result.tokens[0]?.map((token) => token.content).join("")).toBe(large);
  expect(await highlight(large)).not.toBe(result);
});
