import { Popover } from "@base-ui/react/popover";
import { useRef, useState } from "react";
import { CoversPreview } from "../lib/browser-preview";
import { readableText } from "../lib/message-marks";
import type { Quote } from "@openorc/client";
import { floatingGround } from "../lib/use-anchor-ground";
import { speakIntoField } from "../lib/dictation/spoken-field";
import { ComposerDictation, useComposerDictation, useDictatedSend, type DictatedDraft } from "./ComposerDictation";
import { composing } from "./composer-editor/shared";
import { Quote as QuoteIcon, X } from "./icons";
import { MarkedText } from "./MarkedText";
import { Button, Textarea } from "./ui";

/**
 * The note on a passage: Enter saves it, Shift and Enter starts a line. It can be spoken as the message can, by its
 * microphone or the dictation shortcut while the keyboard is in it; saving mid-recording waits for the last words.
 * The passage shows where it is not already in view.
 */
export function QuoteNote({ passage, note, focus, onSave }: { passage?: string; note: string; focus?: boolean; onSave: (note: string) => void }) {
  const [draft, setDraft] = useState(note);
  const shell = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const spoken = useRef<DictatedDraft>({
    speak: () => speakIntoField(field.current!, setDraft),
    focus: () => field.current?.focus(),
  });
  const dictation = useComposerDictation(spoken, shell, undefined);
  const save = useDictatedSend(dictation, shell, () => onSave(draft.trim()));
  return (
    <form
      ref={shell}
      className="quote-note"
      onSubmit={(event) => {
        event.preventDefault();
        save(false);
      }}
    >
      {passage ? (
        <p className="quote-note-passage">
          <MarkedText text={passage} />
        </p>
      ) : null}
      <Textarea
        ref={field}
        rows={3}
        autoFocus={focus}
        aria-label="Note"
        placeholder={dictation.phase ? "Listening…" : "Add a note"}
        readOnly={Boolean(dictation.phase)}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || composing(event.nativeEvent)) return;
          event.preventDefault();
          save(false);
        }}
      />
      <div className="quote-note-foot">
        <ComposerDictation dictation={dictation} />
        <Button type="submit" size="sm" variant="primary">
          Save
        </Button>
      </div>
    </form>
  );
}

/** A quote in the draft: the passage over its note. It opens into the whole passage and the note to change. */
export function ComposerQuote({ quote, edit, remove }: { quote: Quote; edit: (note: string) => void; remove: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="composer-attachment">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger className="composer-file composer-quote" aria-label={`Quote: ${readableText(quote.text)}`}>
          <QuoteIcon size={18} />
          <span className="composer-file-text">
            <span className="composer-file-name">
              <MarkedText text={quote.text} inert />
            </span>
            {quote.note ? <span className="composer-file-size composer-quote-note">{quote.note}</span> : null}
          </span>
        </Popover.Trigger>
        <Popover.Portal>
          <CoversPreview />
          <Popover.Positioner side="top" align="start" sideOffset={6} collisionPadding={12}>
            <Popover.Popup ref={floatingGround} className="quote-popup composer-float">
              <QuoteNote
                passage={quote.text}
                note={quote.note}
                focus
                onSave={(note) => {
                  edit(note);
                  setOpen(false);
                }}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      <button type="button" onClick={remove} aria-label="Remove quote" className="composer-remove-image">
        <X size={11} />
      </button>
    </div>
  );
}
