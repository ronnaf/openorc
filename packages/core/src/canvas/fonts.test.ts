import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Db, projects } from "@openorc/db";
import type { CanvasNode, CanvasPictureRequest } from "@openorc/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanvasAgent } from "./agent.js";
import { CanvasFiles } from "./files.js";
import { CanvasFonts } from "./fonts.js";
import { CanvasPictures } from "./pictures.js";
import { CanvasService } from "./service.js";

/** Google Fonts as a stand-in: a stylesheet with Latin, Latin Extended and Cyrillic files for any family, and the files. */
function stubGoogle(options: { fileHost?: string } = {}) {
  const requests: string[] = [];
  const state = { online: true };
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (!state.online) throw new TypeError("fetch failed");
    const family = /css2\?family=([^:&]+)/.exec(url)?.[1];
    if (family) {
      const name = decodeURIComponent(family.replace(/\+/g, " "));
      const host = options.fileHost ?? "https://fonts.gstatic.com";
      const face = (subset: string, range: string) =>
        `/* ${subset} */\n@font-face {\n  font-family: '${name}';\n  font-style: normal;\n  font-weight: 100 900;\n  src: url(${host}/s/${family}/${subset}.woff2) format('woff2');\n  unicode-range: ${range};\n}\n`;
      return new Response(face("cyrillic", "U+0301, U+0400-045F") + face("latin-ext", "U+0100-02BA") + face("latin", "U+0000-00FF, U+0131"));
    }
    if (url.startsWith("https://fonts.gstatic.com/")) return new Response(Buffer.concat([Buffer.from("wOF2"), Buffer.from(url)]));
    return new Response(null, { status: 404 });
  };
  return { fetcher: fetcher as typeof fetch, requests, state };
}

const text = (id: string, style: CanvasNode["style"], spans?: CanvasNode["spans"]): CanvasNode => ({
  id,
  type: "text",
  parentId: CANVAS,
  index: "a0",
  name: "Text",
  style,
  text: "Hello",
  ...(spans ? { spans } : {}),
});
const CANVAS = "11111111-1111-4111-8111-111111111111";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "canvas-fonts-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("canvas fonts", () => {
  it("downloads a family's Latin files once and draws them offline from then on", async () => {
    const google = stubGoogle();
    const faces = await new CanvasFonts(dir, google.fetcher).load("dm sans");

    expect(faces.map((face) => [face.family, face.unicodeRange])).toEqual([
      ["DM Sans", "U+0100-02BA"],
      ["DM Sans", "U+0000-00FF, U+0131"],
    ]);
    expect(google.requests.filter((url) => url.includes("cyrillic"))).toEqual([]);

    google.state.online = false;
    const sent = google.requests.length;
    const later = await new CanvasFonts(dir, google.fetcher).loadData("DM Sans");
    expect(later.map((face) => face.file)).toEqual(faces.map((face) => face.file));
    expect(Buffer.from(later[0]!.data, "base64").subarray(0, 4).toString("latin1")).toBe("wOF2");
    expect(google.requests).toHaveLength(sent);
  });

  it("draws the default typeface and every Google family the layers name, and leaves out what it can't have", async () => {
    const google = stubGoogle();
    const fonts = new CanvasFonts(dir, google.fetcher);
    const nodes = [text("a", { fontFamily: '"Proxima Nova", "DM Sans", sans-serif' }), text("b", {}, [{ text: "Hi", style: { font: "600 14px/1.4 Lora, serif" } }])];

    google.state.online = false;
    expect(await fonts.fontsFor(nodes, 1_000)).toEqual([]);

    google.state.online = true;
    const families = new Set((await fonts.fontsFor(nodes, 1_000)).map((face) => face.family));
    expect(families).toEqual(new Set(["Inter", "DM Sans", "Lora"]));
  });

  it("never follows a stylesheet to files anywhere but Google's font host", async () => {
    const google = stubGoogle({ fileHost: "https://example.com" });
    await expect(new CanvasFonts(dir, google.fetcher).load("Lora")).rejects.toThrow("no files");
    expect(google.requests.some((url) => url.startsWith("https://example.com"))).toBe(false);
  });

  it("gives an agent's picture the typefaces the canvas draws in", async () => {
    const db = Db.memory();
    const project = projects.insert(db, { name: "Example", rootPath: "/tmp/example-project", gitRemote: null, defaultBranch: null, settings: {} });
    const transport = { push: () => undefined };
    const service = new CanvasService({ db, transport });
    let asked: CanvasPictureRequest | null = null;
    const picture = async (request: CanvasPictureRequest) => {
      asked = request;
      return { data: "", mimeType: "image/png" as const };
    };
    const agent = new CanvasAgent({ service, transport, pictures: new CanvasPictures({ service, fonts: new CanvasFonts(dir, stubGoogle().fetcher), draw: picture }) });
    const caller = { projectId: project.id, threadId: null, surface: "thread:example" };
    await agent.run(caller, { action: "write", html: '<p style="font-family: Lora, serif">Hello</p>' });
    await agent.run(caller, { action: "picture" });
    service.close();

    expect(new Set(asked!.fonts.map((face) => face.family))).toEqual(new Set(["Inter", "Lora"]));
  });
});

describe("canvas files with typefaces", () => {
  /** One computer: its own database, data folder and connection to Google Fonts. */
  function computer(name: string, fetcher: typeof fetch) {
    const db = Db.memory();
    const project = projects.insert(db, { name: "Example", rootPath: "/tmp/example-project", gitRemote: null, defaultBranch: null, settings: {} });
    const service = new CanvasService({ db, transport: { push: () => undefined } });
    const fonts = new CanvasFonts(path.join(dir, name, "fonts"), fetcher);
    const saved = path.join(dir, `${name}.orccanvas`);
    const files = new CanvasFiles({ db, dataDir: path.join(dir, name), service, fonts, chooseDownload: async () => saved });
    return { projectId: project.id, service, fonts, files, saved };
  }

  it("opens with the typefaces it was saved with on a computer that never downloaded them, offline", async () => {
    const sender = computer("sender", stubGoogle().fetcher);
    const canvas = sender.service.create(sender.projectId, "Landing");
    sender.service.apply(canvas.id, [{ op: "put", node: { ...text("title", { fontFamily: '"DM Sans", sans-serif' }), parentId: canvas.id } }], { threadId: null });
    await sender.files.export(canvas.id);
    const content = JSON.parse(await readFile(sender.saved, "utf8")) as { fonts: { family: string; data: string }[] };
    const wanted = await sender.fonts.loadData("DM Sans");

    const offline = stubGoogle();
    offline.state.online = false;
    const receiver = computer("receiver", offline.fetcher);
    const forged = [
      { ...content.fonts[0]!, family: "Not A Google Font" },
      { ...(content.fonts.find((face) => face.family === "Lora") ?? content.fonts[0]!), family: "Lora", data: Buffer.from("not a font").toString("base64") },
    ];
    await receiver.files.import(receiver.projectId, "Landing.orccanvas", JSON.stringify({ ...content, fonts: [...content.fonts, ...forged] }));
    sender.service.close();
    receiver.service.close();

    expect(new Set(content.fonts.map((face) => face.family))).toEqual(new Set(["Inter", "DM Sans"]));
    expect((await receiver.fonts.loadData("DM Sans")).map((face) => face.data)).toEqual(wanted.map((face) => face.data));
    expect(await receiver.fonts.load("Not A Google Font")).toEqual([]);
    await expect(receiver.fonts.load("Lora")).rejects.toThrow("fetch failed");
  });
});
