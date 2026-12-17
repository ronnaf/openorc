import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import Animated, { LinearTransition, useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { ChevronRight } from "../generated/icons";
import { motion } from "../generated/tokens";
import { arriveAt, ease, leave, turn } from "../ui/motion";
import { useReducedMotion } from "../ui/reduced-motion";
import { useOpen } from "./disclosure";

/** Closing, a fold's content all but fades before the fold closes over it, as Home's sub threads do. */
const FOLD_AFTER_MS = motion.duration.leave - 40;

/** The longest a fold moves: closing, its content fades, then it folds over the resize time. */
export const FOLD_MS = FOLD_AFTER_MS + motion.duration.resize;

/** A move the reader started on one fold, by its key: a row the list recycles for another fold leaves it behind. */
interface Move {
  key: string;
  closing: boolean;
}

/**
 * A fold in the transcript, kept as `useOpen` keeps it, that moves: opening, its body grows and what it holds arrives;
 * closing, that fades and then the body folds. `shown` is whether the fold reads as open, which its chevron follows;
 * `open` whether its body is still drawn, as a `FoldBody`.
 */
export function useFold(key: string, fallback: boolean) {
  const [open, setOpen] = useOpen(key, fallback);
  const still = useReducedMotion();
  const [moving, setMoving] = useState<Move | null>(null);
  const move = moving?.key === key ? moving : null;
  const toggle = () => {
    if (move?.closing) return;
    if (still) return setOpen(!open);
    const next = { key, closing: open };
    setMoving(next);
    const settled = () => setMoving((now) => (now === next ? null : now));
    if (!open) {
      setOpen(true);
      return void setTimeout(settled, motion.duration.resize);
    }
    setTimeout(() => {
      setOpen(false);
      settled();
    }, FOLD_MS);
  };
  return { key, open, shown: open && !move?.closing, toggle, setOpen, opening: move?.closing === false, closing: move?.closing === true };
}

export type Fold = ReturnType<typeof useFold>;

interface BodyProps {
  className?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}
/** `stagger`: its parts arrive one after another, each a `FoldPart`, rather than all at once. */
type FoldBodyProps = BodyProps & { fold: Fold; stagger?: boolean };

/** Whether the fold around a view is opening now, for the parts it brings in to arrive in turn. */
const FoldOpening = createContext(false);

/** One of the parts an opening fold brings in, `at` parts down: it arrives after the ones above it, as the desktop's do. */
export function FoldPart({ at, children }: { at: number; children: ReactNode }) {
  const opening = useContext(FoldOpening);
  // Decided as it mounts, so a part whose fold finished opening before it arrived still lands.
  const [arriving] = useState(opening);
  return <Animated.View style={arriving ? arriveAt(at) : undefined}>{children}</Animated.View>;
}

/** A body's height while nothing holds it: its content's own. */
const FREE = 1e6;
/** How a fold's height moves: over the resize time on the app's ease-out. */
export const resize = { duration: motion.duration.resize, easing: ease.outTiming };

/**
 * What a fold holds, moving as the desktop's folds do: opened by the reader, it grows from nothing to its content's
 * height while the content arrives, so what is under it moves down with its edge; closing, the content fades and then
 * it folds back up. Otherwise it is as tall as its content, whatever opens inside it.
 */
export function FoldBody({ fold, ...props }: FoldBodyProps) {
  // Keyed by its fold, so a row the list recycles for another fold starts this body afresh.
  return <Body key={fold.key} opening={fold.opening} closing={fold.closing} {...props} />;
}

/**
 * What a press brings into view for good, such as the rest of a list: it grows in from nothing as a fold opens, so
 * what is under it moves with its edge. Reduced motion shows it at once.
 */
export function Reveal(props: BodyProps) {
  const still = useReducedMotion();
  return <Body opening={!still} closing={false} {...props} />;
}

/**
 * What goes once its time is past, such as a count while agents work: `away`, its words fade and then it folds to
 * nothing, as a closing fold does, and it grows back if it returns.
 */
export function FoldAway({ away, className, children }: { away: boolean; className?: string; children: ReactNode }) {
  const [moved, setMoved] = useState(away);
  if (away && !moved) setMoved(true);
  return (
    <Body opening={moved && !away} closing={away} className={className}>
      {children}
    </Body>
  );
}

/** A box whose content a press swaps for more moves its edge to where the new content lands, over the resize time. */
export const resizing = LinearTransition.duration(motion.duration.resize).easing(ease.outTiming);

function Body({ opening, closing, stagger = false, className, style, children }: BodyProps & { opening: boolean; closing: boolean; stagger?: boolean }) {
  // How far open it is, as a share of its content's height.
  const shown = useSharedValue(opening ? 0 : 1);
  const height = useSharedValue(0);
  useEffect(() => {
    if (opening) shown.value = withTiming(1, resize);
  }, [opening, shown]);
  useEffect(() => {
    if (closing) shown.value = withDelay(FOLD_AFTER_MS, withTiming(0, resize));
  }, [closing, shown]);
  const clip = useAnimatedStyle(() => ({ maxHeight: shown.value < 1 ? shown.value * height.value : FREE }));
  return (
    <Animated.View style={[clipped, clip]}>
      <Animated.View
        className={className}
        style={[entry(opening && !stagger, closing), style]}
        onLayout={(event) => {
          height.value = event.nativeEvent.layout.height;
        }}
      >
        <FoldOpening.Provider value={opening}>{children}</FoldOpening.Provider>
      </Animated.View>
    </Animated.View>
  );
}

/** Its content leaves as it closes and arrives as it opens; at rest it does neither. */
function entry(opening: boolean, closing: boolean) {
  if (closing) return leave;
  return opening ? arriveAt(0) : undefined;
}

// Clipped as a scroll view is: Yoga lays out what a hidden view holds within its height, so it would measure nothing.
export const { clip: clipped } = StyleSheet.create({ clip: { overflow: "scroll" } });

/** A row's chevron: it points on to a sheet, or, given `open`, turns down as what its row folds opens. */
export function RowChevron({ open }: { open?: boolean }) {
  const still = useReducedMotion();
  return (
    <Animated.View style={open === undefined ? undefined : turn(open, still, 90)}>
      <ChevronRight size={12} className="text-ink-4" />
    </Animated.View>
  );
}
