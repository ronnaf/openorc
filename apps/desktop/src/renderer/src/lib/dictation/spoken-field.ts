import type { Spoken } from "../../components/composer-editor/ComposerEditor";

/**
 * Starts spoken words in a plain field where its caret was, in place of what was selected, with a space on either
 * side where the words need one: what a composer's draft does, for a field that keeps its own text. `write` puts the
 * field's text; the caret follows the words once they are in, and words spoken at the end keep the end in view.
 */
export function speakIntoField(field: HTMLTextAreaElement, write: (text: string) => void): Spoken {
  const text = field.value;
  const from = Math.min(field.selectionStart, field.selectionEnd);
  const before = text.slice(0, from);
  const after = text.slice(Math.max(field.selectionStart, field.selectionEnd));
  let said = false;
  const put = (next: string, caret: number) => {
    write(next);
    said = true;
    // The field takes its new text on the next frame; the caret and the view are set on what it then holds.
    requestAnimationFrame(() => {
      field.setSelectionRange(caret, caret);
      if (!after) field.scrollTop = field.scrollHeight;
    });
  };
  return {
    say(words) {
      // Nothing heard, or nothing any more: what was selected stays as it was.
      if (!words) return void (said && put(text, from));
      const head = before + (before && !/\s$/.test(before) ? " " : "") + words;
      put(head + (after && !/^\s/.test(after) ? " " : "") + after, head.length);
    },
    end(keep) {
      if (!keep && said) put(text, from);
    },
  };
}
