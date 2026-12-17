import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canvases, Db, projects } from "@openorc/db";
import { canvasLink, canvasRpcParams, type CanvasToolInput } from "@openorc/protocol";
import type { Broadcast } from "../transport.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanvasAgent, type CanvasCaller } from "./agent.js";
import { CanvasFiles } from "./files.js";
import { CanvasFonts } from "./fonts.js";
import { CanvasPictures } from "./pictures.js";
import { CanvasService } from "./service.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5d1c1e30000000049454e44ae426082", "hex");

let dir: string;
let db: Db;
let pushes: Broadcast[];
let service: CanvasService;
let files: CanvasFiles;
let agent: CanvasAgent;
let caller: CanvasCaller;
let saved: string | null;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "canvas-"));
  db = Db.memory();
  pushes = [];
  const transport = { push: (message: Broadcast) => void pushes.push(message) };
  service = new CanvasService({ db, transport });
  saved = path.join(dir, "export.orccanvas");
  // Offline, so no test reaches Google Fonts: a canvas draws in fallback typefaces then.
  const fonts = new CanvasFonts(path.join(dir, "fonts"), () => Promise.reject(new TypeError("fetch failed")));
  files = new CanvasFiles({ db, dataDir: dir, service, fonts, chooseDownload: async () => saved });
  agent = new CanvasAgent({ service, transport, pictures: new CanvasPictures({ service, fonts }) });
  const project = projects.insert(db, { name: "Example", rootPath: "/tmp/example-project", gitRemote: null, defaultBranch: null, settings: {} });
  caller = { projectId: project.id, threadId: null, surface: "thread:example" };
});

afterEach(async () => {
  service.close();
  await rm(dir, { recursive: true, force: true });
});

describe("canvas service", () => {
  it("answers a window's own edit with what took effect, and saves it", () => {
    const canvas = service.create(caller.projectId);
    service.apply(canvas.id, [{ op: "put", node: { id: "frame1", type: "frame", parentId: canvas.id, index: "a0", name: "Frame", style: { left: 0, top: 0, width: 100, height: 100 } } }], {
      client: "w1",
      seq: 1,
    });
    service.apply(canvas.id, [{ op: "put", node: { id: "lost", type: "frame", parentId: "missing", index: "a1", name: "Lost", style: {} } }], { client: "w1", seq: 2 });
    service.flush();

    const changes = pushes.filter((push) => push.type === "canvas.change");
    expect(changes.map((push) => [push.seq, push.ops.length])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    expect(canvases.nodes(db, canvas.id).map((node) => node.id)).toEqual(["frame1"]);
    expect(canvas.name).toBe("Untitled canvas");
  });
});

describe("canvas agent", () => {
  it("draws a diagram, reads it back and connects what it wrote", async () => {
    const drawn = await agent.run(caller, {
      action: "diagram",
      boxes: [
        { key: "app", label: "App" },
        { key: "api", label: "API" },
      ],
      links: [{ from: "app", to: "api", label: "calls" }],
    });
    expect(drawn.text).toContain("Layer ids by box key");
    expect(pushes.some((push) => push.type === "canvas.panel" && push.surface === "thread:example")).toBe(true);

    const written = await agent.run(caller, { action: "write", html: '<div data-name="Note" style="width: 200px; padding: 12px"><p>Owned by the platform team</p></div>' });
    const noteId = /- (\S+) "Note"/.exec(written.text)?.[1];
    const lineId = /<p data-id="([^"]+)"/.exec(written.text)?.[1];
    await agent.run(caller, { action: "update", id: lineId!, text: "Owned by the API team" });
    const apiId = /- api: (\S+)/.exec(drawn.text)?.[1];
    await agent.run(caller, { action: "connect", from: noteId!, to: apiId!, label: "owns" });

    const read = await agent.run(caller, { action: "read" });
    expect(read.text).toContain('data-name="Note"');
    expect(read.text).toContain("Owned by the API team");
    expect(read.text).toContain('labelled "calls"');
    expect(read.text).toContain('labelled "owns"');
  });

  it("reads the layer a pasted link points at, without being told the canvas", async () => {
    const landing = service.create(caller.projectId, "Landing");
    service.create(caller.projectId, "Flows");
    const written = await agent.run(caller, { action: "write", canvasId: landing.id, html: '<div data-name="Hero" style="width: 200px">Welcome</div>' });
    const heroId = /- (\S+) "Hero"/.exec(written.text)![1]!;

    const read = await agent.run(caller, { action: "read", id: canvasLink(landing.id, heroId) });

    expect(read.text).toContain(`${heroId} "Hero"`);
    expect(read.text).toContain("Welcome");
  });

  it("removes connectors with the layers they join", async () => {
    const drawn = await agent.run(caller, {
      action: "diagram",
      boxes: [
        { key: "a", label: "A" },
        { key: "b", label: "B" },
      ],
      links: [{ from: "a", to: "b" }],
    });
    const a = /- a: (\S+)/.exec(drawn.text)![1]!;
    await agent.run(caller, { action: "delete", ids: [a] });
    const read = await agent.run(caller, { action: "read" });
    expect(read.text).not.toContain("Connectors:");
  });
});

describe("a call that fails", () => {
  const run = async (input: CanvasToolInput) => agent.run(caller, input);

  it("leaves no canvas behind in a project that had none", async () => {
    await expect(run({ action: "write", html: "<div>Card</div>", parentId: "missing" })).rejects.toThrow("no layer missing");
    await expect(run({ action: "write", html: `${"<div>".repeat(4_000)}x${"</div>".repeat(4_000)}` })).rejects.toThrow("nests more than 200 elements deep");
    expect(service.list(caller.projectId)).toEqual([]);
  });

  it("says so when a write holds nothing a canvas keeps", async () => {
    await expect(run({ action: "write", html: "<script>steal()</script><style>body{display:none}</style>" })).rejects.toThrow("holds nothing a canvas keeps");
    expect(service.list(caller.projectId)).toEqual([]);
  });

  it("keeps the canvas it wrote to before, and what was on it", async () => {
    await run({ action: "write", html: "<div>Card</div>" });
    await expect(run({ action: "write", html: "<div>More</div>", parentId: "missing" })).rejects.toThrow("no layer missing");
    const [canvas] = service.list(caller.projectId);
    expect(service.document(canvas!.id).nodes).toHaveLength(1);
  });
});

describe("canvas files", () => {
  it("names a canvas after a file with a long name, cut to what a name holds", async () => {
    const fileName = `${"n".repeat(230)}.orccanvas`;
    const content = JSON.stringify({ format: "openorc.canvas", version: 1, nodes: [] });
    expect(canvasRpcParams["canvas.import"].safeParse({ projectId: caller.projectId, fileName, content }).success).toBe(true);
    expect((await files.import(caller.projectId, fileName, content)).name).toBe("n".repeat(200));
  });

  it("exports a canvas with its images and opens it as an independent copy", async () => {
    const canvas = service.create(caller.projectId, "Flows");
    const { src } = await files.addImage(canvas.id, "image/png", PNG.toString("base64"));
    service.apply(canvas.id, [{ op: "put", node: { id: "img", type: "image", parentId: canvas.id, index: "a0", name: "Logo", style: { left: 0, top: 0, width: 32, height: 32 }, src } }], {
      threadId: null,
    });

    expect(await files.export(canvas.id)).toEqual({ path: saved });
    const copy = await files.import(caller.projectId, "export.orccanvas", await readFile(saved!, "utf8"));
    service.apply(canvas.id, [{ op: "remove", id: "img" }], { threadId: null });

    expect(copy.name).toBe("Flows");
    expect(copy.id).not.toBe(canvas.id);
    expect(service.document(copy.id).nodes).toMatchObject([{ id: "img", parentId: copy.id, src }]);
    await expect(files.addImage(canvas.id, "image/png", Buffer.from("not an image").toString("base64"))).rejects.toThrow("can't be added");
  });
});
