import { CANVAS_FULL, CANVAS_GONE, CANVAS_LIMITS, type CanvasNode, type CanvasOp } from "@openorc/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

const CANVAS = "11111111-1111-4111-8111-111111111111";

type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const core = vi.hoisted(() => ({ call: vi.fn<Call>() }));
vi.mock("../rpc", () => ({ core: { call: core.call, onCanvasChange: () => () => {}, onPush: () => () => {} } }));

const { LiveCanvas } = await import("./live");

const layer = (id: string): CanvasNode => ({ id, type: "frame", parentId: CANVAS, index: "a0", name: id, style: {} });
const puts = (count: number, prefix: string): CanvasOp[] => Array.from({ length: count }, (_, i) => ({ op: "put", node: layer(`${prefix}${i}`) }));

/** A canvas held open with `nodes` on it, where the core answers each method as `answers` says. */
async function open(nodes: CanvasNode[], answers: Partial<Record<string, () => Promise<unknown>>> = {}) {
  core.call.mockImplementation((method) => answers[method]?.() ?? (method === "canvas.open" ? Promise.resolve({ canvas: { id: CANVAS, projectId: "p1" }, nodes }) : Promise.resolve(null)));
  const live = new LiveCanvas(CANVAS);
  await vi.waitFor(() => expect(live.getState().phase).toBe("ready"));
  return live;
}

const applied = () => core.call.mock.calls.filter(([method]) => method === "canvas.apply").map(([, params]) => params as { seq: number; ops: CanvasOp[] });

beforeEach(() => {
  core.call.mockReset();
});

describe("a window's edits", () => {
  it("sends an edit larger than one call holds as several, in order", async () => {
    const live = await open([]);
    const ops = puts(CANVAS_LIMITS.opsPerEdit * 2 + 1, "n");

    expect(live.edit(ops)?.ops).toHaveLength(ops.length);
    expect(applied().map((call) => call.ops.length)).toEqual([CANVAS_LIMITS.opsPerEdit, CANVAS_LIMITS.opsPerEdit, 1]);
    expect(applied().flatMap((call) => call.ops)).toEqual(ops);
    expect(applied().map((call) => call.seq)).toEqual([1, 2, 3]);
    expect(live.getRefusal()).toBeNull();
  });

  it("refuses an edit past what a canvas holds before it shows, and says why", async () => {
    const live = await open(puts(CANVAS_LIMITS.layers - 1, "n").map((op) => (op as { node: CanvasNode }).node));
    const changes: number[] = [];
    live.store!.onChange((change) => changes.push(live.store!.size - change.ops.length));

    expect(live.edit(puts(2, "more"))).toBeNull();
    expect(live.store!.size).toBe(CANVAS_LIMITS.layers - 1);
    expect(live.store!.has("more0")).toBe(false);
    expect(applied()).toEqual([]);
    expect(live.getRefusal()).toBe(CANVAS_FULL);

    expect(live.edit(puts(1, "last"))?.ops).toHaveLength(1);
    expect(live.getRefusal()).toBeNull();
  });

  it("says so when the core does not keep an edit, and shows what it kept", async () => {
    const live = await open([layer("a")], { "canvas.apply": () => Promise.reject(new Error("refused")) });

    live.edit(puts(1, "b"));
    await vi.waitFor(() => expect(live.store!.has("b0")).toBe(false));
    expect(live.getRefusal()).toContain("couldn't be saved");
  });
});

describe("a canvas deleted while it is open", () => {
  it("says so as soon as the project's canvases change", async () => {
    const live = await open([layer("a")], { "canvas.list": () => Promise.resolve([{ id: "another" }]) });

    live.recheck();
    await vi.waitFor(() => expect(live.getState().phase).toBe("gone"));
    expect(live.edit(puts(1, "b"))).toBeNull();
  });

  it("is gone, not failed, when it is opened after it was deleted", async () => {
    core.call.mockImplementation(() => Promise.reject(new Error(CANVAS_GONE)));
    const live = new LiveCanvas(CANVAS);
    await vi.waitFor(() => expect(live.getState().phase).toBe("gone"));
  });
});
