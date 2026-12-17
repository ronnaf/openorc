// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Recognizer, RecognizerEvents } from "./dictation";
import { useComposerDictation } from "./use-composer-dictation";

/** The phone's dictation over a recognizer that hears what the test says. */
const device = vi.hoisted(() => ({ events: null as RecognizerEvents | null }));
vi.mock("./phone-dictation", async () => {
  const { createDictation } = await import("./dictation");
  const { useStore } = await import("zustand");
  const recognizer: Recognizer = {
    microphone: async () => true,
    language: async () => "en-US",
    start: (_language, events) => void (device.events = events),
    stop: () => device.events?.end(),
    abort: () => undefined,
  };
  const dictation = createDictation(recognizer);
  return { dictation, useDictation: <Picked,>(pick: (state: ReturnType<typeof dictation.store.getState>) => Picked) => useStore(dictation.store, pick) };
});

afterEach(cleanup);

/** A composer whose draft starts as `written`, dictating once its recording has begun to hear. */
async function dictating(written: string, selection?: { start: number; end: number }) {
  const carets: number[] = [];
  const composer = renderHook(() => {
    const [text, setText] = useState(written);
    return { text, setText, dictation: useComposerDictation({ owner: "thread", text, onText: setText, onCaret: (caret) => void carets.push(caret) }) };
  });
  if (selection) composer.result.current.dictation.onSelection(selection);
  await act(async () => composer.result.current.dictation.toggle());
  act(() => device.events!.start());
  const hears = (words: string) => act(() => device.events!.words(words, false));
  return { draft: () => composer.result.current.text, hand: (text: string) => act(() => composer.result.current.setText(text)), hears, carets, composer };
}

it("keeps words that come back to the draft while it is spoken into, wherever they land", async () => {
  const { draft, hand, hears } = await dictating("Fix it");
  hears("and run");
  expect(draft()).toBe("Fix it and run");
  // A message that could not join the queue comes back ahead of what is written.
  hand(`the one that failed\n${draft()}`);
  hears("and run the");
  expect(draft()).toBe("the one that failed\nFix it and run the");
  // And one put under it stays under it.
  hand(`${draft()}\nan edit taken back`);
  hears("and run the tests");
  expect(draft()).toBe("the one that failed\nFix it and run the tests\nan edit taken back");
});

it("takes only its own words back out when the recording is cancelled, and puts back what they were spoken over", async () => {
  const { draft, hand, hears, carets, composer } = await dictating("Fix the build today", { start: 8, end: 13 });
  hears("tests");
  expect(draft()).toBe("Fix the tests today");
  hand(`came back\n${draft()}`);
  act(() => composer.result.current.dictation.cancel());
  expect(draft()).toBe("came back\nFix the build today");
  expect(carets.at(-1)).toBe("came back\nFix the ".length);
});

it("writes each of two results heard before the draft is drawn again", async () => {
  const { draft } = await dictating("Fix it");
  act(() => {
    device.events!.words("and", false);
    device.events!.words("and run", false);
  });
  expect(draft()).toBe("Fix it and run");
});

it("speaks at the end of a draft that was written anew under the words", async () => {
  const { draft, hand, hears } = await dictating("Fix it");
  hears("and run");
  hand("Something else entirely");
  hears("and run the tests");
  expect(draft()).toBe("Something else entirely and run the tests");
});
