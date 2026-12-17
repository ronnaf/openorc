import type { CanvasNode, CanvasNodePatch, CanvasOp } from "@openorc/protocol";
import { describe, expect, it } from "vitest";
import { cleanNode } from "./clean.js";
import { connectorGeometry, type Rect } from "./connectors.js";
import { diagramOps } from "./diagram.js";
import { Outbox } from "./echo.js";
import { readCanvasFile, writeCanvasFile, CanvasFileError } from "./file.js";
import { fromHtml } from "./html-read.js";
import { toHtml } from "./html-write.js";
import { UndoHistory } from "./history.js";
import { wordsPatch } from "./names.js";
import { drawnStyle, layersPicture, picturePage } from "./picture.js";
import { commitPatch } from "./richtext.js";
import { DocStore } from "./store.js";
import { sanitizeSvg } from "./svg.js";

const CANVAS = "11111111-1111-4111-8111-111111111111";

function box(id: string, left: number, top: number, extra: Partial<CanvasNode> = {}): CanvasNode {
  return { id, type: "frame", parentId: CANVAS, index: `a${id}`, name: id, style: { left, top, width: 100, height: 60 }, ...extra };
}

function rects(store: DocStore): (id: string) => Rect | null {
  return (id) => {
    const node = store.get(id);
    if (!node) return null;
    return { x: Number(node.style["left"]), y: Number(node.style["top"]), width: Number(node.style["width"]), height: Number(node.style["height"]) };
  };
}

describe("editing", () => {
  it("undoes a window's own edit and keeps what an agent changed since", () => {
    const store = new DocStore(CANVAS, [box("a", 0, 0)]);
    const history = new UndoHistory();
    const ports = { store, selection: () => [], apply: (ops: CanvasOp[]) => store.apply(ops) };
    history.record(store.apply([{ op: "patch", id: "a", patch: { style: { left: 40 } } }]), undefined, ["a"]);
    store.apply([{ op: "patch", id: "a", patch: { name: "Header" } }], "agent");

    expect(history.undo(ports)).toEqual(["a"]);
    expect(store.get("a")).toMatchObject({ name: "Header", style: { left: 0 } });
    history.redo(ports);
    expect(store.get("a")!.style["left"]).toBe(40);
  });

  it("undoes a drag without taking back what an agent changed on the layer while it went on", () => {
    const store = new DocStore(CANVAS, [box("a", 0, 0, { style: { left: 0, top: 0, width: 100, height: 60, background: "#fde047" } })]);
    const history = new UndoHistory();
    const ports = { store, selection: () => [], apply: (ops: CanvasOp[]) => store.apply(ops) };
    const drag = history.beginGesture();
    history.record(store.apply([{ op: "patch", id: "a", patch: { style: { left: 40 } } }]), drag, ["a"]);
    store.apply([{ op: "patch", id: "a", patch: { name: "Header", style: { background: "#86efac" } } }], "remote");
    history.record(store.apply([{ op: "patch", id: "a", patch: { style: { left: 80, top: 10 } } }]), drag, ["a"]);
    history.endGesture(drag);

    history.undo(ports);
    expect(store.get("a")).toMatchObject({ name: "Header", style: { left: 0, top: 0, background: "#86efac" } });
    history.redo(ports);
    expect(store.get("a")).toMatchObject({ name: "Header", style: { left: 80, top: 10, background: "#86efac" } });
  });

  it("brings two windows to the same canvas whatever order their edits race in", () => {
    const core = new DocStore(CANVAS, [box("a", 0, 0)]);
    const mine = new DocStore(CANVAS, [box("a", 0, 0)]);
    const outbox = new Outbox();
    const first: CanvasOp[] = [{ op: "patch", id: "a", patch: { style: { left: 10 } } }];
    const second: CanvasOp[] = [{ op: "patch", id: "a", patch: { style: { left: 20 } } }];
    mine.apply(first);
    const seq1 = outbox.sent(first);
    mine.apply(second);
    const seq2 = outbox.sent(second);

    const theirs = core.apply([{ op: "patch", id: "a", patch: { style: { left: 99, top: 5 } } }]).ops;
    mine.apply(outbox.unshadowed(theirs));
    mine.apply(outbox.echoed(seq1, core.apply(first).ops));
    expect(mine.get("a")!.style).toMatchObject({ left: 20, top: 5 });
    mine.apply(outbox.echoed(seq2, core.apply(second).ops));

    expect(mine.get("a")).toEqual(core.get("a"));
  });

  it("reads HTML into layers and writes the same HTML back", () => {
    const html = '<div data-name="Card" style="display: flex; gap: 8px; padding: 16px"><p style="font-size: 14px">Hello <strong>there</strong></p></div>';
    const read = fromHtml(html, CANVAS);
    const store = new DocStore(CANVAS, read.nodes);

    expect(toHtml(store, read.roots)).toBe(html);
    expect(store.get(read.roots[0]!)).toMatchObject({ type: "frame", name: "Card", style: { display: "flex", gap: 8, padding: 16 } });
  });

  it("refuses HTML nested too deep to be layers, with the reason", () => {
    const deep = (levels: number) => `${"<div>".repeat(levels)}x${"</div>".repeat(levels)}`;
    expect(fromHtml(deep(150), CANVAS).nodes).toHaveLength(150);
    expect(() => fromHtml(deep(4_000), CANVAS)).toThrow("nests more than 200 elements deep");
  });

  it("names text and connectors by their words as the words change, until someone names them", () => {
    const read = fromHtml("<p>12 layers</p>", CANVAS);
    const id = read.roots[0]!;
    const line: CanvasNode = {
      id: "c",
      type: "connector",
      parentId: CANVAS,
      index: "a0",
      name: "Connector",
      style: {},
      connector: { from: { id }, to: { id }, route: "elbow", start: "none", end: "arrow" },
    };
    const store = new DocStore(CANVAS, [...read.nodes, line]);
    const typed = commitPatch(store.get(id)!, store.get(id)!, [{ text: "9 layers" }]);
    store.apply([{ op: "patch", id, patch: typed as CanvasNodePatch }]);
    expect(store.get(id)!.name).toBe("9 layers");
    expect(toHtml(store, [id])).toBe("<p>9 layers</p>");

    store.apply([{ op: "patch", id, patch: { name: "Count" } }]);
    store.apply([{ op: "patch", id, patch: wordsPatch(store.get(id)!, "3 layers") }]);
    expect(store.get(id)!.name).toBe("Count");

    store.apply([{ op: "patch", id: "c", patch: wordsPatch(store.get("c")!, "sends") }]);
    expect(store.get("c")!.name).toBe("sends");
    store.apply([{ op: "patch", id: "c", patch: wordsPatch(store.get("c")!, null) }]);
    expect(store.get("c")!.name).toBe("Connector");
  });
});

describe("connectors", () => {
  it("joins boxes side by side from side to side, and follows a box that moves under it", () => {
    const store = new DocStore(CANVAS, [box("a", 0, 0), box("b", 300, 0)]);
    const connector = { from: { id: "a" }, to: { id: "b" }, route: "elbow" as const, start: "none" as const, end: "arrow" as const };
    const before = connectorGeometry(connector, rects(store))!;
    expect(before.from).toEqual({ x: 103, y: 30 });
    expect(before.to).toEqual({ x: 297, y: 30 });

    store.apply([{ op: "patch", id: "b", patch: { style: { left: 0, top: 300 } } }]);
    const after = connectorGeometry(connector, rects(store))!;
    expect(after.from).toEqual({ x: 50, y: 63 });
    expect(after.to).toEqual({ x: 50, y: 297 });
    expect(after.toAngle).toBeCloseTo(Math.PI / 2);
  });

  it("is not drawn once a box it joins is gone", () => {
    const store = new DocStore(CANVAS, [box("a", 0, 0)]);
    expect(connectorGeometry({ from: { id: "a" }, to: { id: "gone" }, route: "straight", start: "none", end: "arrow" }, rects(store))).toBeNull();
  });
});

describe("pictures", () => {
  it("copies layers alone: only they, what is inside them and the connectors between them show", () => {
    const line = (id: string, from: string, to: string): CanvasNode => ({
      id,
      type: "connector",
      parentId: CANVAS,
      index: `c${id}`,
      name: id,
      style: {},
      connector: { from: { id: from }, to: { id: to }, route: "straight", start: "none", end: "arrow" },
    });
    const label: CanvasNode = { id: "label", type: "text", parentId: "a", index: "a0", name: "Label", style: {}, text: "Hello" };
    const store = new DocStore(CANVAS, [box("a", 0, 0), label, box("b", 300, 0), box("c", 600, 0), line("ab", "a", "b"), line("bc", "b", "c")]);

    const picture = layersPicture(store, ["a", "label", "b"]);
    const visibility = (id: string) => picture.nodes.find((node) => node.id === id)?.style["visibility"];

    expect([...picture.focus].sort()).toEqual(["a", "b"]);
    expect(["a", "label", "b", "c"].map(visibility)).toEqual(["visible", undefined, "visible", "hidden"]);
    expect(picture.nodes.filter((node) => node.connector).map((node) => node.id)).toEqual(["ab"]);
  });
});

describe("drawing", () => {
  const asset = `${"a".repeat(64)}.png`;
  const drawn = (value: string) => drawnStyle(box("a", 0, 0, { style: { backgroundImage: value } }), false)["backgroundImage"];

  it("loads a layer's images only from the canvas's own and inline ones", () => {
    expect(drawn(`url(asset:${asset}) center / cover`)).toBe(`url("openorc-asset://canvas-assets/${asset}") center / cover`);
    expect(drawn('url("data:image/png;base64,AAAA")')).toBe('url("data:image/png;base64,AAAA")');
    expect(drawn("linear-gradient(#fff, #000)")).toBe("linear-gradient(#fff, #000)");
    expect(drawn('url("http://example.com/a.png")')).toBe("none");
    expect(drawn('URL("http://example.com/a.png")')).toBe("none");
    expect(drawn('url("openorc-asset://local-image/?path=/tmp/example.png")')).toBe("none");
    expect(drawn("url(asset:../local-image/a.png)")).toBe("none");
  });

  it("leaves out a value that names an image in a form it cannot read", () => {
    for (const value of [
      'image-set("http://example.com/a.png" 1x)',
      '-webkit-image-set("http://example.com/a.png" 1x)',
      'IMAGE-SET("http://example.com/a.png" 1x)',
      "cross-fade(url(http://example.com/a.png), url(http://example.com/b.png), 50%)",
      "u\\72l(http://example.com/a.png)",
      'url("http://example.com/a.png',
    ])
      expect(drawn(value), value).toBeUndefined();
  });

  it("draws a picture's text runs and SVG as the editor does, whatever was kept before", () => {
    const text: CanvasNode = {
      ...box("t", 0, 0),
      type: "text",
      text: "ab",
      spans: [{ text: "a", style: { backgroundImage: 'image-set("http://example.com/a.png" 1x)', color: "red" } }, { text: "b" }],
    };
    const kept: CanvasNode = { ...box("v", 0, 0), type: "svg", svg: "<svg><title><style>body{display:none}</style></title><rect/></svg>" };
    const page = picturePage([text, kept], CANVAS);
    expect(page.layers).toContain("color: red");
    expect(page.layers).not.toContain("example.com");
    expect(page.layers).not.toContain("style>");
    expect(page.layers).toContain("<rect/>");
  });
});

describe("diagrams", () => {
  it("lays out boxes in ranks and joins them with connectors pinned to the facing sides", () => {
    const diagram = diagramOps({
      canvasId: CANVAS,
      boxes: [
        { key: "web", label: "Web app" },
        { key: "api", label: "API", tone: "blue" },
        { key: "db", label: "Database", shape: "ellipse" },
      ],
      links: [
        { from: "web", to: "api", label: "HTTPS" },
        { from: "api", to: "db" },
        { from: "api", to: "nowhere" },
      ],
      direction: "down",
      origin: { x: 500, y: 100 },
      after: null,
    });
    const nodes = diagram.ops.flatMap((op) => (op.op === "put" ? [op.node] : []));
    const top = (key: string) => Number(nodes.find((node) => node.id === diagram.ids[key])!.style["top"]);
    const connectors = nodes.filter((node) => node.type === "connector");

    expect(top("web")).toBe(100);
    expect(top("api")).toBeGreaterThan(top("web"));
    expect(top("db")).toBeGreaterThan(top("api"));
    expect(connectors).toHaveLength(2);
    expect(connectors[0]!.connector).toMatchObject({ from: { id: diagram.ids["web"], side: "bottom" }, to: { id: diagram.ids["api"], side: "top" } });
    expect(connectors[0]!.text).toBe("HTTPS");
    expect(diagram.warnings).toHaveLength(1);
  });

  it("draws one-line labels as an even row of one-line boxes, so the arrows along it run straight", () => {
    const diagram = diagramOps({
      canvasId: CANVAS,
      boxes: [
        { key: "draw", label: "You and your threads draw" },
        { key: "export", label: "Export…", shape: "pill" },
        { key: "file", label: "Check password", shape: "note" },
      ],
      links: [
        { from: "draw", to: "export" },
        { from: "export", to: "file" },
      ],
      direction: "right",
      origin: { x: 0, y: 0 },
      after: null,
    });
    const boxes = diagram.ops.flatMap((op) => (op.op === "put" && op.node.type === "text" ? [op.node] : []));
    const px = (value: unknown) => parseFloat(String(value));
    const oneLine = (style: CanvasNode["style"]) => px(style["lineHeight"]) + 2 * px(style["padding"]) + 2 * px(style["border"]);
    // CSS draws a box at least one line plus its padding and border tall, whatever its min-height.
    const middles = boxes.map(({ style }) => px(style["top"]) + Math.max(px(style["minHeight"]), oneLine(style)) / 2);

    expect(boxes.map(({ style }) => px(style["minHeight"]))).toEqual(boxes.map(({ style }) => oneLine(style)));
    expect(new Set(middles).size).toBe(1);
  });

  it("lines up a rank's boxes where links come in, so links into a short box and a tall one fork at one line", () => {
    const diagram = diagramOps({
      canvasId: CANVAS,
      boxes: [
        { key: "check", label: "Check password" },
        { key: "home", label: "Home" },
        { key: "note", label: "A longer label that has to wrap onto a second line", shape: "note" },
      ],
      links: [
        { from: "check", to: "home" },
        { from: "check", to: "note" },
      ],
      direction: "down",
      origin: { x: 0, y: 0 },
      after: null,
    });
    const box = (key: string) => diagram.ops.flatMap((op) => (op.op === "put" && op.node.id === diagram.ids[key] ? [op.node.style] : []))[0]!;

    expect(Number(box("note")["minHeight"])).toBeGreaterThan(Number(box("home")["minHeight"]));
    expect(box("note")["top"]).toBe(box("home")["top"]);
  });

  it("puts the middles of a wide box and a narrow one in line, so the arrow between them runs straight", () => {
    const diagram = diagramOps({
      canvasId: CANVAS,
      boxes: [
        { key: "sign", label: "Sign in" },
        { key: "check", label: "Check password" },
      ],
      links: [{ from: "sign", to: "check" }],
      direction: "down",
      origin: { x: 0, y: 0 },
      after: null,
    });
    const middle = (key: string) => {
      const style = diagram.ops.flatMap((op) => (op.op === "put" && op.node.id === diagram.ids[key] ? [op.node.style] : []))[0]!;
      return Number(style["left"]) + Number(style["width"]) / 2;
    };

    expect(middle("check")).toBe(middle("sign"));
  });
});

describe("canvas files", () => {
  it("opens an exported canvas as an independent copy in another canvas", () => {
    const nodes = [box("a", 0, 0), box("b", 10, 10, { parentId: "a", src: "asset:" + "a".repeat(64) + ".png", type: "image" })];
    const content = writeCanvasFile("Flows", CANVAS, nodes, { [`${"a".repeat(64)}.png`]: "iVBORw0KGgo=" });
    const other = "22222222-2222-4222-8222-222222222222";
    const opened = readCanvasFile(content, other);

    expect(opened.name).toBe("Flows");
    expect(opened.nodes.map((node) => [node.id, node.parentId])).toEqual([
      ["a", other],
      ["b", "a"],
    ]);
    expect(Object.keys(opened.images)).toEqual([`${"a".repeat(64)}.png`]);
    expect(opened.dropped).toBe(0);
  });

  it("drops what could run, and layers that hang off nothing or loop", () => {
    const content = JSON.stringify({
      format: "openorc.canvas",
      version: 1,
      name: "Shared",
      nodes: [
        box("ok", 0, 0, { parentId: "canvas", tag: "script", attrs: { onclick: "steal()", alt: "Logo" }, spans: [{ text: "x", href: "javascript:steal()" }] }),
        box("loop1", 0, 0, { parentId: "loop2" }),
        box("loop2", 0, 0, { parentId: "loop1" }),
        box("orphan", 0, 0, { parentId: "missing" }),
        { id: "bad", type: "frame" },
        {
          id: "line",
          type: "connector",
          parentId: "canvas",
          index: "b0",
          name: "Connector",
          style: {},
          connector: { from: { id: "ok" }, to: { id: "orphan" }, route: "straight", start: "none", end: "arrow" },
        },
      ],
    });
    const opened = readCanvasFile(content, CANVAS);

    expect(opened.nodes).toHaveLength(1);
    expect(opened.nodes[0]).toMatchObject({ id: "ok", attrs: { alt: "Logo" }, spans: [{ text: "x" }] });
    expect(opened.nodes[0]!.tag).toBeUndefined();
    expect(opened.nodes[0]!.spans![0]!.href).toBeUndefined();
    expect(opened.dropped).toBe(5);
  });

  it("refuses files that are not canvases, and canvases from a newer OpenOrc", () => {
    expect(() => readCanvasFile("not json", CANVAS)).toThrow(CanvasFileError);
    expect(() => readCanvasFile(JSON.stringify({ format: "openorc.canvas", version: 2, nodes: [] }), CANVAS)).toThrow("newer OpenOrc");
  });

  it("keeps SVG layers to drawing only", () => {
    const clean = cleanNode({ ...box("v", 0, 0), type: "svg", svg: '<svg onload="steal()"><script>steal()</script><rect width="4" height="4"/></svg>' });
    expect(clean.svg).not.toContain("script");
    expect(clean.svg).not.toContain("onload");
    expect(clean.svg).toContain("<rect");
  });
});

describe("SVG layers", () => {
  /** Every tag a cleaned drawing opens, as any parser reads them: all text and values are escaped, so each `<` left is a tag. */
  const tags = (markup: string) => [...markup.matchAll(/<([^\s/>]+)/g)].map((match) => match[1]!);

  it("keeps ordinary drawing as it was written", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f" stop-opacity="0.5"/></linearGradient>' +
      '<clipPath id="c"><circle cx="12" cy="12" r="10"/></clipPath><mask id="m" maskUnits="userSpaceOnUse"><rect width="24" height="24" fill="#fff"/></mask>' +
      '<filter id="f"><feGaussianBlur in="SourceGraphic" stdDeviation="2"/></filter></defs>' +
      '<g clip-path="url(#c)" mask="url(#m)" filter="url(#f)" style="mix-blend-mode: multiply"><path d="M0 0L24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><rect width="24" height="24" fill="url(#g)"/></g>' +
      '<text x="2" y="12" font-family="Inter" font-size="6" text-anchor="start">a &lt; b &amp; <tspan font-weight="700">c</tspan></text>' +
      '<use href="#g"/><image href="data:image/png;base64,AAAA" width="4" height="4"/></svg>';
    expect(sanitizeSvg(svg)).toBe(svg);
  });

  it("spells elements and attributes as SVG does, and leaves the layer's own attributes to the layer", () => {
    const clean = sanitizeSvg(
      '<SVG ID="logo" WIDTH="40" height="40" style="color: red" class="icon" data-name="Logo" VIEWBOX="0 0 40 40"><LINEARGRADIENT ID="g" GRADIENTUNITS="userSpaceOnUse"/><use xlink:href="#g"/></SVG>',
    );
    expect(clean).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><linearGradient id="g" gradientUnits="userSpaceOnUse"/><use href="#g"/></svg>');
  });

  it("holds nothing but drawing elements, whatever markup hides in it", () => {
    const hostile = [
      '<svg><title><style>body::after{content:"covered";position:fixed;inset:0}</style></title><rect/></svg>',
      "<svg><desc><style>*{display:none}</style></desc><pre><style>a{}</style></pre><noscript><style>b{}</style></noscript><textarea><style>c{}</style></textarea><rect/></svg>",
      '<svg><style/x>*{display:none}</style><iframe/x src="http://example.com"></iframe><rect/></svg>',
      '<svg><embed src="http://example.com"><object data="http://example.com"></object><form><input></form><meta http-equiv="refresh" content="0"><link rel="stylesheet" href="http://example.com/a.css"><rect/></svg>',
      '<svg><foreignObject><div style="position:fixed;inset:0">covered</div></foreignObject><a href="http://example.com"><rect/></a><animate attributeName="href" to="http://example.com"/><set attributeName="x"/><rect/></svg>',
      "<svg><![CDATA[<style>*{display:none}</style>]]><text><![CDATA[<style>*{display:none}</style>]]>a < b</text><rect/></svg>",
      "<svg><g><g><svg><style>*{display:none}</style><script>steal()</script></svg></g></g><rect/></svg>",
      "<svg><math><style>*{display:none}</style></math><div><style>*{display:none}</style></div><rect/></svg>",
    ];
    const drawing = new Set(["svg", "g", "rect", "text"]);
    for (const markup of hostile) {
      const clean = sanitizeSvg(markup);
      expect(
        tags(clean).filter((tag) => !drawing.has(tag)),
        markup,
      ).toEqual([]);
      expect(clean, markup).toContain("<rect/>");
      expect(sanitizeSvg(clean), markup).toBe(clean);
    }
  });

  it("drops attributes that act, restyle the page or reach outside the drawing", () => {
    const clean = sanitizeSvg(
      '<svg><rect onclick="steal()" class="fixed inset-0" data-node="other" tabindex="0" autofocus width="4"/>' +
        '<use href="http://example.com/a.svg#x"/><image href="javascript:steal()"/><image xlink:href="data:text/html,x"/>' +
        '<rect fill="url(http://example.com/a.svg#x)"/><rect style="fill: URL(http://example.com/a.png)"/><rect style="cursor: image-set(\'http://example.com/a.png\' 1x)"/>' +
        '<rect filter="u\\72l(http://example.com/a.svg#f)"/><rect fill="url(#g)" stroke="&quot;><style>*{display:none}</style>"/></svg>',
    );
    expect(clean).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4"/><use/><image/><image/><rect/><rect/><rect/><rect/><rect fill="url(#g)" stroke="&quot;&gt;&lt;style&gt;*{display:none}&lt;/style&gt;"/></svg>',
    );
  });

  it("leaves out what nests too deep to be a drawing, without running out of stack", () => {
    const clean = sanitizeSvg(`<svg>${"<g>".repeat(28_000)}<rect/>${"</g>".repeat(28_000)}</svg>`);
    expect(clean).not.toContain("<rect");
    expect(tags(clean).length).toBeLessThan(100);
  });
});
