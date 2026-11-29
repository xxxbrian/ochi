import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { ChevronRight } from "lucide-react-native";
import { useReducedMotion } from "../lib/reducedMotion";
import { bezier, useLoopClock, useTokens } from "../ui/Primitives";

/* Process header motion. The bars are the run's only running indicator (Web `.ind-bars`): four bars breathe in place on
   the UI thread and nothing rotates. The rolling label, disclosure chevron and settle pop are the header's other moving
   parts; all of them are static under reduced motion. */

const BAR_PERIOD = 1000;

function Bar({ clock, index, color, width, height, radius }: {
  clock: SharedValue<number>; index: number; color: string; width: number; height: number; radius: number;
}) {
  const style = useAnimatedStyle(() => {
    // Web keyframes: scaleY 0.28 → 1 → 0.28 per second, each bar 0.2s ahead of the previous one.
    const phase = (clock.value + index * 0.2) % 1;
    const level = 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI);
    return { opacity: 0.55 + 0.45 * level, transform: [{ scaleY: 0.28 + 0.72 * level }] };
  });
  return <Animated.View style={[{ width, height, borderRadius: radius, backgroundColor: color }, style]} />;
}

export const ProcessBars = memo(function ProcessBars({ color, height = 14, count = 4 }: { color?: string; height?: number; count?: number }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const clock = useLoopClock(BAR_PERIOD);
  const tint = color ?? theme.colors.accent;
  const width = 2.5;
  const radius = Math.min(theme.radius.xs, width / 2);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.bars, { height: 18, width: 18 }]}>
      {Array.from({ length: count }, (_, index) => reduced
        ? <View key={index} style={{ width, height: height * [0.55, 0.85, 1, 0.7][index % 4]!, borderRadius: radius, backgroundColor: tint, opacity: 0.65 }} />
        : <Bar key={index} clock={clock} index={index} color={tint} width={width} height={height} radius={radius} />)}
    </View>
  );
});

// ---- rolling label ---------------------------------------------------------------------------------------------------

function RollPart({ direction, height, children }: { direction: "in" | "out" | "still"; height: number; children: ReactNode }) {
  const theme = useTokens();
  const progress = useSharedValue(direction === "in" ? 0 : 1);
  useEffect(() => {
    if (direction === "still") return;
    const easing = bezier(theme.motion.easeOut);
    progress.value = withTiming(direction === "in" ? 1 : 0, { duration: direction === "in" ? theme.motion.slow : theme.motion.base, easing });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = useAnimatedStyle(() => {
    const offset = direction === "out" ? -(1 - progress.value) * height * 0.7 : (1 - progress.value) * height * 0.7;
    return { opacity: progress.value, transform: [{ translateY: offset }] };
  });
  return (
    <Animated.View
      accessibilityElementsHidden={direction === "out"}
      importantForAccessibility={direction === "out" ? "no-hide-descendants" : "auto"}
      style={[styles.rollPart, direction === "out" && styles.rollOut, style]}
    >
      {children}
    </Animated.View>
  );
}

/**
 * One header phase label. When `id` changes the previous label rolls out upward while the new one rolls in from
 * below, so a phase change reads as motion rather than a flash. Streaming tokens inside one phase never roll.
 */
export function RollingLabel({ id, height = 20, children, style }: { id: string; height?: number; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const reduced = useReducedMotion();
  const theme = useTokens();
  const last = useRef<{ id: string; node: ReactNode }>({ id, node: children });
  const [leaving, setLeaving] = useState<{ id: string; node: ReactNode } | null>(null);
  const [rolled, setRolled] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    if (last.current.id === id) return;
    if (reduced) { setLeaving(null); return; }
    setLeaving(last.current);
    setRolled(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setLeaving(null), theme.motion.slow + 40);
  }, [id, reduced, theme.motion.slow]);
  useLayoutEffect(() => { last.current = { id, node: children }; });
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <View style={[styles.roll, { minHeight: height }, style]}>
      {leaving ? <RollPart key={`out:${leaving.id}`} direction="out" height={height}>{leaving.node}</RollPart> : null}
      <RollPart key={id} direction={rolled && !reduced ? "in" : "still"} height={height}>{children}</RollPart>
    </View>
  );
}

// ---- disclosure and settle pop ---------------------------------------------------------------------------------------

/** Disclosure chevron: turns a quarter towards the open content. */
export const Disclosure = memo(function Disclosure({ open, color, size = 13 }: { open: boolean; color?: string; size?: number }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const turn = useSharedValue(open ? 1 : 0);
  useEffect(() => {
    turn.value = reduced ? (open ? 1 : 0) : withTiming(open ? 1 : 0, { duration: theme.motion.base, easing: bezier(theme.motion.easeInOut) });
  }, [open, reduced, theme.motion.base, theme.motion.easeInOut, turn]);
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 90}deg` }] }));
  return (
    <Animated.View accessible={false} style={style}>
      <ChevronRight size={size} strokeWidth={2} color={color ?? theme.colors.subtle} />
    </Animated.View>
  );
});

/** Springs its content in from a small scale once on mount (the settled check, a resolved badge). */
export function Pop({ children, animate = true }: { children: ReactNode; animate?: boolean }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const still = reduced || !animate;
  const shown = useSharedValue(still ? 1 : 0);
  useEffect(() => {
    if (!still) shown.value = withSpring(1, theme.motion.springs.press);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = useAnimatedStyle(() => ({ opacity: Math.min(1, shown.value * 1.4), transform: [{ scale: 0.4 + 0.6 * shown.value }] }));
  return <Animated.View style={[styles.pop, style]}>{children}</Animated.View>;
}

/** Rows that arrive while the reader watches rise in slightly; history and reduced motion render in place. */
export function Appear({ animate, children }: { animate: boolean; children: ReactNode }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const still = reduced || !animate;
  const shown = useSharedValue(still ? 1 : 0);
  useEffect(() => {
    if (!still) shown.value = withTiming(1, { duration: theme.motion.slow, easing: bezier(theme.motion.easeOut) });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = useAnimatedStyle(() => ({ opacity: shown.value, transform: [{ translateY: (1 - shown.value) * 8 }] }));
  return <Animated.View style={style}>{children}</Animated.View>;
}

const styles = StyleSheet.create({
  bars: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2 },
  roll: { flexShrink: 1, minWidth: 0, overflow: "hidden", justifyContent: "center" },
  rollPart: { flexDirection: "row", alignItems: "center", minWidth: 0 },
  rollOut: { position: "absolute", left: 0, right: 0 },
  pop: { alignItems: "center", justifyContent: "center" },
});
