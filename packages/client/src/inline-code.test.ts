import { expect, test } from "vitest";
import { codeSpans } from "./inline-code.js";

const drawn = (text: string) => codeSpans(text).map(({ text, code }) => (code ? `[${text}]` : text));

test("sets the code a writer put in backticks apart from the words around it", () => {
  expect(drawn("Run the `take` tests")).toEqual(["Run the ", "[take]", " tests"]);
  expect(drawn("`omp login`, then `omp`")).toEqual(["[omp login]", ", then ", "[omp]"]);
  expect(drawn("plain words")).toEqual(["plain words"]);
});

test("closes a span only with a run of backticks as long as the one that opened it", () => {
  expect(drawn("a `` b ` c `` d")).toEqual(["a ", "[b ` c]", " d"]);
  expect(drawn("an `unclosed tick")).toEqual(["an `unclosed tick"]);
  expect(drawn("``")).toEqual(["``"]);
});
