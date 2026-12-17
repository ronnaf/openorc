import { expect, it } from "vitest";
import { hear, HEARD_NOTHING, heardWords, pickLanguage, placeAt, placeIn, withSpoken } from "./spoken";

/** The draft and the caret once `words` are spoken at `from`..`to` of `text`. */
const spoken = (text: string, from: number, to: number, words: string) => {
  const { place, caret } = withSpoken(placeAt(text, from, to), words);
  return { text: place.text, caret };
};

it("writes spoken words at the caret with a space on either side where the message needs one", () => {
  expect(spoken("Fix the build", 13, 13, "and run the tests")).toEqual({ text: "Fix the build and run the tests", caret: 31 });
  expect(spoken("Fix build", 4, 4, "the")).toEqual({ text: "Fix the build", caret: 7 });
  expect(spoken("", 0, 0, "Hello")).toEqual({ text: "Hello", caret: 5 });
});

it("speaks over what was selected, rewrites its own words as more is heard, and puts the selection back when nothing is", () => {
  const first = withSpoken(placeAt("Fix the build today", 8, 13), "tests");
  expect(first).toMatchObject({ place: { text: "Fix the tests today" }, caret: 13 });
  expect(withSpoken(first.place, "tests and lint")).toMatchObject({ place: { text: "Fix the tests and lint today" }, caret: 22 });
  expect(withSpoken(first.place, "")).toMatchObject({ place: { text: "Fix the build today" }, caret: 8 });
});

it("finds its place again in a draft that changed around it, and goes to the end of one that changed under it", () => {
  const { place } = withSpoken(placeAt("Fix it", 6, 6), "and run");
  expect(placeIn(place, "came back\nFix it and run")).toMatchObject({ from: 16, to: 24 });
  expect(placeIn(place, "Fix it and run\ncame back")).toMatchObject({ from: 6, to: 14 });
  expect(placeIn(place, "Fix it now")).toMatchObject({ from: 10, to: 10, selected: "" });
});

it("joins what a recognizer settles a pause at a time with what it is still making out", () => {
  let heard = hear(HEARD_NOTHING, "open the", false);
  heard = hear(heard, "Open the composer", false);
  expect(heardWords(heard)).toBe("Open the composer");
  heard = hear(heard, "Open the composer.", true);
  heard = hear(heard, " then run", false);
  expect(heardWords(heard)).toBe("Open the composer. then run");
  heard = hear(heard, " Then run the checks.", true);
  expect(heardWords(heard)).toBe("Open the composer. Then run the checks.");
});

it("recognizes in the device's language where it has a model, else in another form of it, else not at all", () => {
  const onDevice = ["de-DE", "en-GB", "en-US", "fr-CA", "fr-FR"];
  expect(pickLanguage("en-GB", onDevice)).toBe("en-GB");
  expect(pickLanguage("en_PH", onDevice)).toBe("en-US");
  expect(pickLanguage("fr-BE", onDevice)).toBe("fr-FR");
  expect(pickLanguage("de-AT", ["de-CH"])).toBe("de-CH");
  expect(pickLanguage("ja-JP", onDevice)).toBeNull();
});
