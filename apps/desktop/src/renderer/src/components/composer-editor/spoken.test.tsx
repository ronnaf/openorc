import { act, cleanup } from "@testing-library/react";
import { $getRoot, $isTextNode, getNearestEditorFromDOMNode } from "lexical";
import { afterEach, expect, it } from "vitest";
import { caretOf, messageOf, mountEditor, type } from "./testing";

afterEach(cleanup);

it("writes spoken words at the caret with a space on either side, rewriting them as more is heard", () => {
  const { field, handle } = mountEditor();
  type(field, "Start end", 5);
  const spoken = handle.current!.speak();
  act(() => spoken.say("open the"));
  act(() => spoken.say("Open the file."));
  expect(messageOf(field)).toBe("Start Open the file. end");
  expect(caretOf(field)).toBe("Start Open the file.".length);
});

it("takes the words back out when the recording is cancelled, and leaves a selection alone when nothing was heard", () => {
  const { field, handle } = mountEditor();
  type(field, "Keep this.");
  const spoken = handle.current!.speak();
  act(() => spoken.say("Not this"));
  expect(messageOf(field)).toBe("Keep this. Not this");
  act(() => spoken.end(false));
  expect(messageOf(field)).toBe("Keep this.");
  const silent = handle.current!.speak();
  act(() => {
    silent.say("");
    silent.end(true);
  });
  expect(messageOf(field)).toBe("Keep this.");
});

it("keeps words that come back to the draft while it is spoken into, wherever they land", () => {
  const { field, handle } = mountEditor();
  type(field, "Fix it");
  const spoken = handle.current!.speak();
  act(() => spoken.say("and run"));
  // A queued message that could not go comes back under the draft, as the composer writes it.
  act(() => handle.current!.write("Fix it and run\nthe one that failed", 34));
  act(() => spoken.say("and run the"));
  expect(messageOf(field)).toBe("Fix it and run the\nthe one that failed");
  expect(caretOf(field)).toBe("Fix it and run the".length);
  // And words put ahead of the draft stay ahead of it.
  act(() => handle.current!.write(`@ada ${messageOf(field)}`, 5));
  act(() => spoken.say("and run the tests"));
  expect(messageOf(field)).toBe("@ada Fix it and run the tests\nthe one that failed");
});

it("takes only its own words back out of a draft that changed around them, and puts back what they were spoken over", () => {
  const { field, handle } = mountEditor();
  type(field, "Fix the build today");
  act(() =>
    getNearestEditorFromDOMNode(field)!.update(
      () => {
        const words = $getRoot().getFirstDescendant();
        if ($isTextNode(words)) words.select(8, 13);
      },
      { discrete: true },
    ),
  );
  const spoken = handle.current!.speak();
  act(() => spoken.say("tests"));
  expect(messageOf(field)).toBe("Fix the tests today");
  act(() => handle.current!.write("Fix the tests today\ncame back", 29));
  act(() => spoken.end(false));
  expect(messageOf(field)).toBe("Fix the build today\ncame back");
});
