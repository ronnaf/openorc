/**
 * A draft being spoken into. The stretch from `from` to `to` is where the words stand: what was selected until the
 * first of them, or the caret, where the two meet.
 */
export interface SpokenPlace {
  text: string;
  from: number;
  to: number;
  /** What was selected there, which the words stand in for and silence puts back. */
  selected: string;
}

/** The place words are spoken into in `text`: over what is selected from `from` to `to`, or at the caret. */
export const placeAt = (text: string, from: number, to: number): SpokenPlace => ({ text, from, to, selected: text.slice(from, to) });

/**
 * The place in the draft as it reads now. Words written elsewhere in it meanwhile, as a message that comes back,
 * stay, and the place moves with what is around it. Where they took the place itself, the words go at the draft's end.
 */
export function placeIn(place: SpokenPlace, text: string): SpokenPlace {
  if (text === place.text) return place;
  const most = Math.min(text.length, place.text.length);
  let same = 0;
  while (same < most && text[same] === place.text[same]) same++;
  if (place.to <= same) return { ...place, text };
  let tail = 0;
  while (tail < most - same && text[text.length - 1 - tail] === place.text[place.text.length - 1 - tail]) tail++;
  const moved = text.length - place.text.length;
  if (place.from >= place.text.length - tail) return { ...place, text, from: place.from + moved, to: place.to + moved };
  return placeAt(text, text.length, text.length);
}

/**
 * The place with `words` spoken into it, a space on either side where the message needs one, and where the caret
 * stands after them. With no words, what was selected is back.
 */
export function withSpoken(place: SpokenPlace, words: string): { place: SpokenPlace; caret: number } {
  const before = place.text.slice(0, place.from);
  const after = place.text.slice(place.to);
  const head = words ? (before && !/\s$/.test(before) ? " " : "") + words : "";
  const stretch = words ? head + (after && !/^\s/.test(after) ? " " : "") : place.selected;
  return { place: { ...place, text: before + stretch + after, to: place.from + stretch.length }, caret: place.from + head.length };
}

/** What a recording has heard: the words that are settled, and the ones still being made out. */
export interface Heard {
  settled: string;
  open: string;
}

export const HEARD_NOTHING: Heard = { settled: "", open: "" };

/**
 * A recognizer's next result. An open result replaces the last open one; a final one settles it, and what comes after
 * starts anew, as a recognizer that works a pause at a time sends it.
 */
export const hear = (heard: Heard, transcript: string, final: boolean): Heard => (final ? { settled: heard.settled + transcript, open: "" } : { settled: heard.settled, open: transcript });

/** Everything heard so far as it goes into the draft. */
export const heardWords = (heard: Heard): string => (heard.settled + heard.open).replace(/\s+/g, " ").trim();

/**
 * The language to recognize in: the device's own where it has a model on the device, else another form of the same
 * language that does. None where the device holds no model for the language at all.
 */
export function pickLanguage(device: string, onDevice: readonly string[]): string | null {
  const wanted = device.replace(/_/g, "-");
  if (onDevice.includes(wanted)) return wanted;
  const language = wanted.split("-")[0]!.toLowerCase();
  const same = onDevice.filter((locale) => locale.split("-")[0]!.toLowerCase() === language);
  const home = language === "en" ? "en-US" : `${language}-${language.toUpperCase()}`;
  return same.find((locale) => locale === home) ?? same[0] ?? null;
}
