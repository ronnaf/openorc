import type { CanvasPictureRequest, CanvasToolResult } from "@openorc/protocol";

type Picture = NonNullable<CanvasToolResult["image"]>;

/** Long enough for a large canvas with images to draw; an agent is told when it took longer. */
const TIMEOUT_MS = 20_000;

/** The core asks main for a picture of a canvas, which main draws offscreen; only the picture comes back. */
export class CanvasPictureClient {
  #nextId = 0;
  readonly #pending = new Map<number, { resolve(picture: Picture): void; reject(error: Error): void }>();
  constructor(private readonly send: (message: unknown) => void) {}

  readonly draw = (request: CanvasPictureRequest): Promise<Picture> => {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => settle(() => reject(new Error("The picture of the canvas took too long to draw."))), TIMEOUT_MS);
      const settle = (finish: () => void) => {
        clearTimeout(timeout);
        this.#pending.delete(id);
        finish();
      };
      this.#pending.set(id, { resolve: (picture) => settle(() => resolve(picture)), reject: (error) => settle(() => reject(error)) });
      try {
        this.send({ type: "canvas.picture", id, request });
      } catch {
        settle(() => reject(new Error("The picture of the canvas couldn't be drawn. Try again.")));
      }
    });
  };

  receive(message: unknown): boolean {
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "canvas.pictured") return false;
    const reply = message as { id?: unknown; data?: unknown; error?: unknown };
    const pending = typeof reply.id === "number" ? this.#pending.get(reply.id) : undefined;
    if (!pending) return true;
    if (typeof reply.error === "string") pending.reject(new Error(reply.error));
    else if (typeof reply.data === "string") pending.resolve({ data: reply.data, mimeType: "image/png" });
    else pending.reject(new Error("The picture of the canvas came back unreadable."));
    return true;
  }
}
