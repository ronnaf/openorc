import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View, type HostInstance } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { motion } from "../generated/tokens";
import { FADE, FootFade, type Ground } from "../ui/ScrollFade";
import { useOpen } from "./disclosure";
import { clipped, resize } from "./fold";
import { More } from "./sheet-parts";

/** The fewest lines a fold may hide: under that, the whole shows, as on the desktop. */
const LEAST = 2;
/** A hold's height while nothing holds the words: more than any words take. */
const FREE = 1e6;

type HeldWordsProps = {
  /** Unique among what the thread holds, so the reader's choice outlives the row. */
  id: string;
  /** Lines shown while held. */
  lines: number;
  lineHeight: number;
  /** The fill the words sit on, which the last held line fades into. */
  on: Ground;
  /** What the press that shows the rest says, as "Show all". */
  more: string;
  /** The words, drawn at `lineHeight`. */
  children: ReactNode;
};

/**
 * Words held to their first lines, the last fading into the fill they sit on, above a press that shows the rest. Their
 * height is read before the first paint, so long words never show whole first, and again whenever their width moves.
 * Pressed, the hold runs out to their whole height and back as a fold moves, its fade easing out as it goes.
 */
export function HeldWords(props: HeldWordsProps) {
  // Keyed by its words, so a row the list recycles for other words measures afresh.
  return <Held key={props.id} {...props} />;
}

function Held({ id, lines, lineHeight, on, more, children }: HeldWordsProps) {
  const words = useRef<HostInstance>(null);
  // Unread, the words stay held, so a list they sit in only ever sees them grow.
  const [height, setHeight] = useState<number | null>(null);
  const [whole, setWhole] = useOpen(`whole:${id}`, false);
  const held = lines * lineHeight;
  const limit = useSharedValue(whole ? FREE : held);
  const clip = useAnimatedStyle(() => ({ maxHeight: limit.value }));
  const measure = () => setHeight(words.current?.getBoundingClientRect().height ?? null);
  useLayoutEffect(measure, []);
  const folds = height !== null && height > (lines + LEAST) * lineHeight;
  const toggle = () => {
    setWhole(!whole);
    if (height === null) return;
    if (whole) {
      // From where the words end down to their first lines.
      limit.value = height;
      limit.value = withTiming(held, resize);
      return;
    }
    // Out to where they end, then free, so words that grow later are not cut.
    limit.value = withTiming(height, resize, (done) => {
      "worklet";
      if (done) limit.value = FREE;
    });
  };
  return (
    <>
      <Animated.View style={folds || height === null ? [clipped, clip] : undefined}>
        <View ref={words} onLayout={measure}>
          {children}
        </View>
        {folds ? (
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: whole ? 0 : 1, transitionProperty: "opacity", transitionDuration: motion.duration.resize }]}>
            <FootFade on={on} height={2 * FADE} />
          </Animated.View>
        ) : null}
      </Animated.View>
      {/* Its touch room reaches over the words and the room below, so they sit in the rhythm around them. */}
      {folds ? <More label={whole ? "Show less" : more} up={whole} expanded={whole} onPress={toggle} className="-mb-3.5 -mt-2.5" /> : null}
    </>
  );
}
