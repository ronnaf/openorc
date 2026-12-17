import { beforeEach, expect, it, vi } from "vitest";
import type { RecognizerEvents } from "./dictation";

/**
 * iOS's speech recognition in the order the patched module works: a start checks the language and the microphone
 * before it opens the microphone, and a stop or an abort that arrives meanwhile is answered with `end` at once,
 * while the start carries on.
 */
const ios = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: never) => void>>();
  const send = (name: string, event: object = {}) => [...(listeners.get(name) ?? [])].forEach((listener) => listener(event as never));
  const state = { microphone: false };
  return {
    state,
    send,
    reset() {
      listeners.clear();
      state.microphone = false;
    },
    /** The checks are done: the microphone opens, whatever was asked of iOS meanwhile. */
    begins() {
      state.microphone = true;
      send("start");
    },
    module: {
      addListener(name: string, listener: (event: never) => void) {
        const named = listeners.get(name) ?? new Set();
        listeners.set(name, named.add(listener));
        return { remove: () => void named.delete(listener) };
      },
      start: () => undefined,
      stop() {
        state.microphone = false;
        send("end");
      },
      abort() {
        send("error", { error: "aborted", message: "Speech recognition aborted." });
        state.microphone = false;
        send("end");
      },
    },
  };
});
vi.mock("expo-speech-recognition", () => ({ ExpoSpeechRecognitionModule: ios.module }));

/** A recording's events, each recorded by name as it is told. */
function recording() {
  const told: string[] = [];
  const events: RecognizerEvents = {
    start: () => void told.push("start"),
    words: (transcript, final) => void told.push(`${final ? "final" : "open"} ${transcript}`),
    level: () => undefined,
    error: (code) => void told.push(`error ${code}`),
    end: () => void told.push("end"),
  };
  return { told, events };
}

/** The recognizer in an app just opened, hearing nothing yet. */
async function recognizer() {
  vi.resetModules();
  return (await import("./native-recognizer")).nativeRecognizer;
}

beforeEach(() => ios.reset());

it("tells a recording what iOS hears, from its start to its end", async () => {
  const native = await recognizer();
  const { told, events } = recording();
  native.start("en-US", events);
  ios.begins();
  ios.send("result", { results: [{ transcript: "open the composer" }], isFinal: true });
  native.stop();
  expect(told).toEqual(["start", "final open the composer", "end"]);
  expect(ios.state.microphone).toBe(false);
});

it.each(["abort", "stop"] as const)("closes the microphone iOS opens after the person's %s reached it mid-start", async (ended) => {
  const native = await recognizer();
  const { told, events } = recording();
  native.start("en-US", events);
  native[ended]();
  expect(told.at(-1)).toBe("end");
  ios.begins();
  expect(ios.state.microphone).toBe(false);
  expect(told).not.toContain("start");
});

it("hears the next recording after one that was cancelled mid-start", async () => {
  const native = await recognizer();
  native.start("en-US", recording().events);
  native.abort();
  ios.begins();
  const { told, events } = recording();
  native.start("en-US", events);
  ios.begins();
  ios.send("result", { results: [{ transcript: "second try" }], isFinal: false });
  expect(told).toEqual(["start", "open second try"]);
  expect(ios.state.microphone).toBe(true);
});
