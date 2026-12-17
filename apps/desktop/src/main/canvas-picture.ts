import { BaseWindow, WebContentsView, session, type NativeImage, type Session, type WebContents } from "electron";
import { connectorSvg, picturePage, type Rect } from "@openorc/canvas";
import type { CanvasFontData, CanvasNode, CanvasPictureRequest } from "@openorc/protocol";

/** The only addresses a picture's page loads: the canvas's own images. */
const CANVAS_IMAGE = /^openorc-asset:\/\/canvas-assets\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/;
/** The largest picture, in points. A larger canvas is drawn smaller to fit. */
const MAX = { width: 1600, height: 1200 };
/** Room around what an agent's picture shows. A copy for a person is cut to its layers. */
const MARGIN = 32;
/** A copy is drawn at twice its size in points, sharp where it is pasted. */
const COPY_SCALE = 2;
/** The side of the magenta square a framed page shows, just past where its picture reaches. */
const MARK = 2;
/** A picture that takes longer is given up, so a page that never settles is never kept. */
const TIME_LIMIT_MS = 15_000;

type Assets = (request: Request) => Promise<Response>;
type Size = { width: number; height: number };

let pictureSession: Session | null = null;

/** A session of its own, kept in memory, that grants nothing and loads nothing but the canvas's images. */
function pictureSessionFor(assets: Assets): Session {
  if (pictureSession) return pictureSession;
  const created = session.fromPartition("openorc-canvas-picture");
  created.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  created.setPermissionCheckHandler(() => false);
  created.on("will-download", (event) => event.preventDefault());
  created.protocol.handle("openorc-asset", (request) => (CANVAS_IMAGE.test(request.url) ? assets(request) : new Response(null, { status: 404 })));
  created.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:data|openorc-asset):/.test(details.url) }));
  pictureSession = created;
  return created;
}

/** Adds the canvas's typefaces from their bytes, fills the page, waits for images, then measures every layer, by id, in canvas coordinates. */
const fillAndMeasure = (layers: string, fonts: readonly CanvasFontData[]) => `(async () => {
  const faces = ${JSON.stringify(fonts)}.map(({ family, data, weight, style, unicodeRange }) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    return new FontFace(family, bytes, unicodeRange ? { weight, style, unicodeRange } : { weight, style });
  });
  for (const face of faces) document.fonts.add(face);
  await Promise.all(faces.map((face) => face.loaded.catch(() => undefined)));
  document.querySelector(".world").innerHTML = ${JSON.stringify(layers)};
  await document.fonts.ready;
  await Promise.all([...document.images].map((image) => image.decode().catch(() => undefined)));
  const rects = {};
  for (const element of document.querySelectorAll("[data-id]")) {
    const box = element.getBoundingClientRect();
    if (box.width || box.height) rects[element.getAttribute("data-id")] = { x: box.left, y: box.top, width: box.width, height: box.height };
  }
  return rects;
})()`;

/** Draws the connectors into their places and moves the world into the frame, showing the mark in the same paint. */
const drawAndFrame = (connectors: Record<string, string>, transform: string, mark: Rect) => `(() => {
  for (const [id, markup] of Object.entries(${JSON.stringify(connectors)})) {
    const svg = document.querySelector('svg[data-connector="' + CSS.escape(id) + '"]');
    if (svg) svg.innerHTML = markup;
  }
  document.querySelector(".world").style.transform = ${JSON.stringify(transform)};
  const mark = document.createElement("div");
  mark.style.cssText = "position:fixed;left:${mark.x}px;top:${mark.y}px;width:${mark.width}px;height:${mark.height}px;background:#f0f";
  document.body.append(mark);
})()`;

/**
 * Waits until a capture shows the mark. A capture can return a paint from before the world moved into frame, which
 * shows whatever sits at the canvas's origin, so the picture is taken only once the framed page has painted.
 */
async function framePainted(contents: WebContents, mark: Rect): Promise<void> {
  while (!contents.isDestroyed()) {
    // A capture before the page's first paint fails, which reads as no mark yet.
    const pixels = await contents.capturePage(mark).then(
      (image) => image.toBitmap(),
      () => Buffer.alloc(0),
    );
    // Magenta reads the same whichever order the platform keeps red and blue in.
    const [first = 0, second = 0, third = 0] = pixels;
    if (first > 200 && second < 60 && third > 200) return;
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
}

function union(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The picture's frame around what it shows, with a margin, drawn smaller when it is larger than the room for it. */
function frameAround(bounds: Rect, room: Size, margin: number): Size & { transform: string } {
  const width = bounds.width + margin * 2;
  const height = bounds.height + margin * 2;
  const scale = Math.min(1, room.width / width, room.height / height);
  const x = (margin - bounds.x) * scale;
  const y = (margin - bounds.y) * scale;
  return { width: Math.max(1, Math.ceil(width * scale)), height: Math.max(1, Math.ceil(height * scale)), transform: `translate(${x}px, ${y}px) scale(${scale})` };
}

/** The picture no larger than an agent is sent, as a display drawing at twice the scale would make it. */
function withinLimit(image: NativeImage): NativeImage {
  const size = image.getSize();
  const scale = Math.min(1, MAX.width / size.width, MAX.height / size.height);
  return scale < 1 ? image.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale), quality: "good" }) : image;
}

/** Each connector's drawing, and where it reaches, for the layers as they were measured. */
function drawConnectors(nodes: readonly CanvasNode[], rects: ReadonlyMap<string, Rect>): { markup: Record<string, string>; bounds: Map<string, Rect> } {
  const markup: Record<string, string> = {};
  const bounds = new Map<string, Rect>();
  for (const node of nodes) {
    const drawn = node.type === "connector" ? connectorSvg(node, rects) : null;
    if (!drawn) continue;
    markup[node.id] = drawn.markup;
    bounds.set(node.id, drawn.bounds);
  }
  return { markup, bounds };
}

/** What a picture frames: its focus layers, or everything drawn. A copy takes in the connectors drawn between its layers too. */
function framed(request: CanvasPictureRequest, rects: ReadonlyMap<string, Rect>, connectors: ReadonlyMap<string, Rect>): Rect | null {
  if (!request.focus.length) return union([...rects.values(), ...connectors.values()]);
  const own = request.focus.flatMap((id) => rects.get(id) ?? connectors.get(id) ?? []);
  return union(request.purpose === "copy" && own.length ? [...own, ...connectors.values()] : own);
}

/** Draws the page and takes its picture: the layers measured, the connectors joined to them, the frame around them. */
async function takePicture(contents: WebContents, request: CanvasPictureRequest, room: Size): Promise<string> {
  const copy = request.purpose === "copy";
  const page = picturePage(request.nodes, request.canvasId, copy ? "transparent" : "#fff");
  await contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page.shell)}`);
  const measured = (await contents.executeJavaScript(fillAndMeasure(page.layers, request.fonts))) as Record<string, Rect>;
  const rects = new Map(Object.entries(measured));
  const connectors = drawConnectors(request.nodes, rects);
  const bounds = framed(request, rects, connectors.bounds);
  if (!bounds) throw new Error(request.focus.length ? "That layer isn't drawn, so it has no picture." : "Nothing on the canvas is drawn yet.");
  const frame = frameAround(bounds, room, copy ? 0 : MARGIN);
  const mark = { x: room.width, y: room.height, width: MARK, height: MARK };
  await contents.executeJavaScript(drawAndFrame(connectors.markup, frame.transform, mark));
  await framePainted(contents, mark);
  const image = await contents.capturePage({ x: 0, y: 0, width: frame.width, height: frame.height });
  return (copy ? image : withinLimit(image)).toPNG().toString("base64");
}

/**
 * A picture of a canvas, or of layers on it, drawn offscreen as the editor draws it: PNG data in base64. The page sits
 * in a bare window that never shows, so it is never among the app's own windows (`BrowserWindow.getAllWindows`). A
 * copy is drawn sharp and clear around its layers.
 */
export async function drawCanvasPicture(request: CanvasPictureRequest, assets: Assets): Promise<string> {
  const win = new BaseWindow({ show: false, width: MAX.width + MARK, height: MAX.height + MARK, useContentSize: true });
  // A platform can keep a window within the screen, as Linux does, and a page draws no larger than its window.
  const [width = 0, height = 0] = win.getContentSize();
  const room = { width: Math.min(MAX.width, width - MARK), height: Math.min(MAX.height, height - MARK) };
  const copy = request.purpose === "copy";
  const view = new WebContentsView({
    webPreferences: {
      offscreen: copy ? { deviceScaleFactor: COPY_SCALE } : true,
      session: pictureSessionFor(assets),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      webgl: false,
      backgroundThrottling: false,
    },
  });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width, height });
  if (copy) view.setBackgroundColor("#00000000");
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  let timer: NodeJS.Timeout | undefined;
  const timeLimit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The picture of the canvas took too long to draw.")), TIME_LIMIT_MS);
  });
  try {
    return await Promise.race([takePicture(contents, request, room), timeLimit]);
  } finally {
    clearTimeout(timer);
    contents.close();
    win.destroy();
  }
}

const isRequest = (value: unknown): value is CanvasPictureRequest => {
  const request = value as Partial<CanvasPictureRequest> | null;
  return (
    typeof request?.canvasId === "string" &&
    Array.isArray(request.nodes) &&
    Array.isArray(request.fonts) &&
    Array.isArray(request.focus) &&
    request.focus.every((id) => typeof id === "string") &&
    (request.purpose === "look" || request.purpose === "copy")
  );
};

/** The core asks for pictures of canvases for agents. They are drawn one at a time, so a burst of asks never stacks windows. */
export function installCanvasPictures(child: { on(event: "message", listener: (message: unknown) => void): unknown; postMessage(message: unknown): void }, assets: Assets): void {
  let queue: Promise<void> = Promise.resolve();
  child.on("message", (message) => {
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "canvas.picture") return;
    const { id, request } = message as { id?: unknown; request?: unknown };
    if (typeof id !== "number") return;
    const respond = (result: { data: string } | { error: string }) => {
      try {
        child.postMessage({ type: "canvas.pictured", id, ...result });
      } catch {
        // The core stopped while the picture was drawing.
      }
    };
    if (!isRequest(request)) return respond({ error: "The picture request was unreadable." });
    queue = queue.then(() =>
      drawCanvasPicture(request, assets).then(
        (data) => respond({ data }),
        (error: unknown) => respond({ error: error instanceof Error ? error.message : "The picture of the canvas couldn't be drawn." }),
      ),
    );
  });
}
