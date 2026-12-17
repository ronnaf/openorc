import { createContext, useContext, type ComponentProps } from "react";
import { ListPressable } from "../ui/ListPressable";

/** Inside a turn's open work: records that the reader chose it open. */
export const WorkChoice = createContext<(() => void) | null>(null);

/**
 * Inside the transcript: the reader opens (`true`) or closes something that folds. Opening lets go of the end, and
 * either way the list holds its place while it moves (see Transcript's `useHeldPlace`).
 */
export const ReaderFold = createContext<((opening: boolean) => void) | null>(null);

/**
 * A pressable in the transcript. Its pressed state waits a beat, as a list row's does, so a scroll that starts on it does
 * not flash it. Inside a turn's open work, any press keeps the work open after the turn ends, as the desktop's does: the
 * reader was using it. One that folds tells the list, so what opens grows down from where it was pressed, as on the
 * desktop, and what closes folds up under it, instead of either moving it out of view.
 */
export function TranscriptPressable({ onPress, ...props }: ComponentProps<typeof ListPressable>) {
  const choose = useContext(WorkChoice);
  const fold = useContext(ReaderFold);
  return (
    <ListPressable
      {...props}
      onPress={(event) => {
        const expanded = props.accessibilityState?.expanded;
        if (expanded !== undefined) fold?.(!expanded);
        choose?.();
        onPress?.(event);
      }}
    />
  );
}
