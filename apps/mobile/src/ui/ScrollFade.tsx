import { StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useColors } from "./mode";

/** Points over which content fades into the ground at a pinned edge. */
export const FADE = 16;

/** Text that has run off the top of its room fades out over the room's first `FADE` points, into the ground. */
export function HeadFade() {
  const ground = useColors().bg;
  return (
    <View pointerEvents="none" className="absolute inset-x-0 top-0" style={{ height: FADE }}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="head-fade" x1={0} y1={0} x2={0} y2={1}>
            <Stop offset={0} stopColor={ground} />
            <Stop offset={1} stopColor={ground} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#head-fade)" />
      </Svg>
    </View>
  );
}

/** A fill content fades into: the ground, a sheet's surface, or a piece's own fill. */
export type Ground = "bg" | "surface" | "plane-fill";

/**
 * The transcript fades out over the first 32 pt of a pinned footer and stays behind its controls. `on` is the fill the
 * content scrolls over.
 */
export function FootFade({ height, on = "bg" }: { height?: number; on?: Ground }) {
  const ground = useColors()[on];
  return (
    <View pointerEvents="none" className="absolute inset-x-0 bottom-0" style={height === undefined ? StyleSheet.absoluteFill : { height }}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="foot-fade" gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={0} y2={FADE * 2}>
            <Stop offset={0} stopColor={ground} stopOpacity={0} />
            <Stop offset={1} stopColor={ground} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#foot-fade)" />
      </Svg>
    </View>
  );
}
