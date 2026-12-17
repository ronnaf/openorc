import { expect, it } from "vitest";
import { Desk } from "./desk.js";

it("names each look and turns its short refs back into the engine's", () => {
  const desk = new Desk();
  expect(desk.alias("s1", { app: "Notes" })).toBe("a");
  expect(desk.alias("s2", { app: "Mail", window: "w-2" })).toBe("b");
  expect(desk.alias("s1", { app: "Notes" })).toBe("a");
  expect(desk.engineRef("b12")).toBe("@s2:e12");
  expect(desk.engineRef("@s9:e3")).toBe("@s9:e3");
  expect(desk.targetOf("b12")).toEqual({ app: "Mail", window: "w-2" });
  expect(desk.targetOf("@s1:e4")).toEqual({ app: "Notes" });
  expect(() => desk.engineRef("z3")).toThrow("No look gave the ref z3");
});

it("forgets the oldest looks, so a ref from long ago is answered with look again", () => {
  const desk = new Desk();
  for (let look = 0; look < 41; look++) desk.alias(`s${look}`, { app: "Notes" });
  expect(() => desk.engineRef("a1")).toThrow("Look at the app again");
  expect(desk.engineRef("ao1")).toBe("@s40:e1");
});

it("keeps the eight most recently read windows", () => {
  const desk = new Desk();
  const target = (window: number) => ({ app: "Notes", window: String(window) });
  const read = { lines: [], complete: true };
  for (let window = 0; window < 8; window++) desk.keepRead(target(window), read);
  desk.keepRead(target(0), read);
  desk.keepRead(target(8), read);
  expect(desk.lastRead(target(1))).toBeNull();
  expect(desk.lastRead(target(0))).toEqual(read);
  expect(desk.lastRead(target(8))).toEqual(read);
});
