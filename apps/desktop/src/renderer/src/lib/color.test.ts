// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { toHex } from "./color";

afterEach(() => vi.restoreAllMocks());

describe("toHex", () => {
  it("reads #rrggbb as written, without painting a canvas", () => {
    const paint = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    expect(toHex(" #F5F5F2 ")).toBe("#f5f5f2");
    expect(toHex("#060606", true)).toBe("#060606");
    expect(paint).not.toHaveBeenCalled();
  });

  it("keeps a translucent #rrggbbaa only when alpha is asked for", () => {
    expect(toHex("#11223380")).toBe("#112233");
    expect(toHex("#11223380", true)).toBe("#11223380");
    expect(toHex("#112233ff", true)).toBe("#112233");
  });
});
