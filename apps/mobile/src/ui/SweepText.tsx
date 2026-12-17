import MaskedViewClass, { type MaskedViewProps } from "@react-native-masked-view/masked-view";
import { useState, type ComponentType } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useFrameCallback, useSharedValue } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useColors } from "./mode";
import { useReducedMotion } from "./reduced-motion";
import { Text } from "./Text";

// The package's class types predate React 19's; it renders as any component does.
const MaskedView = MaskedViewClass as unknown as ComponentType<MaskedViewProps>;

/** One sweep, as the desktop's: every sweeping text keeps time with the same frame clock, so they move together. */
const SWEEP_MS = 2000;
/** The gradient spans this many text widths, so its band can start before the words and leave past them. */
const SPAN = 2.5;

/**
 * A sweep's inks, its words' and its band's, as the desktop's: a title's band dims across words in full ink, the ink
 * the phone's list titles are in; a working line's brightens across quiet words, so the line stays one more line.
 */
const INKS = { title: ["ink", "ink-4"], line: ["ink-3", "ink"] } as const;

/**
 * One line of text that shimmers left to right while something works, as the desktop's working titles and lines do.
 * The words are a mask over a moving gradient, so they keep their own shape and truncation. Without `sweeping`, or
 * under reduced motion, it is plain text in its classes.
 */
export function SweepText({ text, className, sweeping, ink = "title" }: { text: string; className: string; sweeping: boolean; ink?: keyof typeof INKS }) {
  const still = useReducedMotion();
  if (!sweeping || still)
    return (
      <Text numberOfLines={1} className={className}>
        {text}
      </Text>
    );
  return <Sweep text={text} className={className} ink={ink} />;
}

function Sweep({ text, className, ink }: { text: string; className: string; ink: keyof typeof INKS }) {
  const colors = useColors();
  const [wordsInk, bandInk] = INKS[ink];
  const [width, setWidth] = useState(0);
  const span = useSharedValue(0);
  const phase = useSharedValue(0);
  useFrameCallback((frame) => {
    phase.value = (frame.timestamp % SWEEP_MS) / SWEEP_MS;
  });
  // The band's middle, half the gradient in, travels from a quarter width before the words to a quarter past them.
  const band = useAnimatedStyle(() => ({ transform: [{ translateX: span.value * (1.5 * phase.value - 1.5) }] }));
  const mask = (
    <Text numberOfLines={1} className={className}>
      {text}
    </Text>
  );
  return (
    <MaskedView style={styles.fill} maskElement={mask}>
      {/* Lays the mask's words out, unseen, so the view takes their size. */}
      <View
        style={styles.hidden}
        onLayout={(event) => {
          setWidth(event.nativeEvent.layout.width);
          span.value = event.nativeEvent.layout.width;
        }}
      >
        {mask}
      </View>
      <Animated.View style={[StyleSheet.absoluteFill, { width: width * SPAN }, band]}>
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">
              <Stop offset="0" stopColor={colors[wordsInk]} stopOpacity={1} />
              <Stop offset="0.36" stopColor={colors[wordsInk]} stopOpacity={1} />
              <Stop offset="0.5" stopColor={colors[bandInk]} stopOpacity={1} />
              <Stop offset="0.64" stopColor={colors[wordsInk]} stopOpacity={1} />
              <Stop offset="1" stopColor={colors[wordsInk]} stopOpacity={1} />
            </LinearGradient>
          </Defs>
          <Rect width="100%" height="100%" fill="url(#sweep)" />
        </Svg>
      </Animated.View>
    </MaskedView>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1, minWidth: 0 }, hidden: { opacity: 0 } });
