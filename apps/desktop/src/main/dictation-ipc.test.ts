import type { WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { recordingBook } from "./dictation-ipc";
import type { Transcriber } from "./speech-host";

vi.mock("electron", () => ({}));

/** A window as the book holds it: what it was sent, and whether it is still there. */
function fakeWindow() {
  const sent: unknown[] = [];
  let closed = (): void => {};
  const contents = {
    once: (_event: "destroyed", listener: () => void) => void (closed = listener),
    isDestroyed: () => false,
    send: (_channel: string, event: unknown) => void sent.push(event),
  } as unknown as WebContents;
  return { contents, sent, close: () => closed() };
}

/** An engine that runs one recording at a time, the latest started. */
function fakeEngine() {
  const cancelled: string[] = [];
  const engine: Transcriber = { start: () => {}, audio: () => {}, finish: () => {}, cancel: (id) => void cancelled.push(id), close: () => {} };
  return { engine, cancelled };
}

it("tells a window its recording stopped when another window's takes the engine over", () => {
  const book = recordingBook();
  const { engine } = fakeEngine();
  const first = fakeWindow();
  const second = fakeWindow();
  book.open("first", first.contents, engine);
  book.report({ type: "words", id: "first", words: "open the" });
  book.open("second", second.contents, engine);
  // Left untold, the first window would wait on last words its engine no longer hears.
  expect(first.sent).toEqual([
    { type: "words", id: "first", words: "open the" },
    { type: "failed", id: "first", reason: "Dictation started in another window." },
  ]);
  expect(book.engineOf(first.contents, "first")).toBeNull();
  expect(book.engineOf(second.contents, "second")).toBe(engine);
  expect(second.sent).toEqual([]);
});

it("leaves a recording on another engine running, and ends a closed window's own", () => {
  const book = recordingBook();
  const local = fakeEngine();
  const openai = fakeEngine();
  const first = fakeWindow();
  const second = fakeWindow();
  book.open("first", first.contents, local.engine);
  book.open("second", second.contents, openai.engine);
  expect(first.sent).toEqual([]);
  expect(book.engineOf(first.contents, "first")).toBe(local.engine);
  first.close();
  expect(local.cancelled).toEqual(["first"]);
  expect(book.engineOf(second.contents, "second")).toBe(openai.engine);
});
