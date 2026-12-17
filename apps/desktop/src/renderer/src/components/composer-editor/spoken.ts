import { HISTORY_MERGE_TAG, HISTORY_PUSH_TAG, type LexicalEditor } from "lexical";
import { $readDraft, $selectionSpan, $writeDraft } from "./draft";
import { SPOKEN } from "./shared";

/** Words being dictated into the draft: `say` rewrites them as more is heard, `end` keeps them or takes them back out. */
export interface Spoken {
  say: (words: string) => void;
  end: (keep: boolean) => void;
}

/**
 * A draft being spoken into. The stretch from `from` to `to` is where the words stand: what was selected until the
 * first of them, or the caret, where the two meet.
 */
interface SpokenPlace {
  text: string;
  from: number;
  to: number;
  /** What was selected there, which the words stand in for and silence puts back. */
  selected: string;
}

const placeAt = (text: string, from: number, to: number): SpokenPlace => ({ text, from, to, selected: text.slice(from, to) });

/**
 * The place in the draft as it reads now. Words written elsewhere in it meanwhile, as a queued message that comes
 * back, stay, and the place moves with what is around it. Where they took the place itself, the words go at the
 * draft's end.
 */
function placeIn(place: SpokenPlace, text: string): SpokenPlace {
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

/** The place with `words` spoken into it, and where the caret stands after them. With no words, what was selected is back. */
function withSpoken(place: SpokenPlace, words: string): { place: SpokenPlace; caret: number } {
  const before = place.text.slice(0, place.from);
  const after = place.text.slice(place.to);
  const head = words ? (before && !/\s$/.test(before) ? " " : "") + words : "";
  const stretch = words ? head + (after && !/^\s/.test(after) ? " " : "") : place.selected;
  return { place: { ...place, text: before + stretch + after, to: place.from + stretch.length }, caret: place.from + head.length };
}

/**
 * Starts spoken words where the caret was, in place of what was selected, with a space on either side where the
 * message needs one. Each write goes into the draft as it reads then, so words put in it meanwhile stay. However
 * often the spoken words are rewritten, they undo as one step. The draft is not editable while it is spoken into, so
 * the page keeps no caret to follow: words spoken at the end keep the end in view, and each write says it is spoken,
 * for the mark that stands in for the caret.
 */
export function speakInto(editor: LexicalEditor): Spoken {
  const { text, span } = editor.getEditorState().read(() => ({ text: $readDraft().text, span: $selectionSpan() }));
  let place = span ? placeAt(text, Math.min(span.anchor, span.focus), Math.max(span.anchor, span.focus)) : placeAt(text, text.length, text.length);
  let said = false;
  const write = (words: string) => {
    const next = withSpoken(
      placeIn(
        place,
        editor.getEditorState().read(() => $readDraft().text),
      ),
      words,
    );
    place = next.place;
    editor.update(() => $writeDraft(place.text, next.caret), { discrete: true, tag: [SPOKEN, said ? HISTORY_MERGE_TAG : HISTORY_PUSH_TAG] });
    said = true;
  };
  // Nothing is heard yet: the caret alone goes where the words will start, which is no step to undo.
  editor.update(() => $writeDraft(text, place.from), { discrete: true, tag: [SPOKEN, HISTORY_MERGE_TAG] });
  return {
    say(words) {
      // Nothing heard, or nothing any more: what was selected stays as it was.
      if (!words) return void (said && write(""));
      write(words);
      const root = editor.getRootElement();
      if (root && place.to === place.text.length) root.scrollTop = root.scrollHeight;
    },
    end(keep) {
      if (!keep && said) write("");
    },
  };
}
