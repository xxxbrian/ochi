import { memo, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Line, Path, Polyline, Rect } from "react-native-svg";
import { LinearGradient } from "expo-linear-gradient";
import {
  Check,
  FileText,
  Globe,
  Image as ImageIcon,
  Layers,
  Lightbulb,
  MessageCircleQuestion,
  Monitor,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react-native";
import type { StepState, ToolFamily } from "../../../shared/conversation/tools";
import { stepMotion, type StepMotion } from "../../../shared/conversation/stepMotion";
import type { ToolTileFamily } from "../lib/theme";
import { useReducedMotion } from "../lib/reducedMotion";
import { bezier, useLoopClock, useTokens, withAlpha } from "../ui/Primitives";

/* A process row's 22pt family tile. It keeps its family icon in every state. While running the icon moves the way its
   family does (stepMotion), a soft wash breathes behind it and a light streak travels the outline. Only the stroke's
   dash offset moves, so the streak follows the tile's corner radius and the tile itself never rotates or shifts. */

export type TileFamily = ToolFamily | "reasoning" | "group";

const icons: Record<TileFamily, LucideIcon> = {
  terminal: Terminal,
  files: FileText,
  search: Search,
  browser: Globe,
  computer: Monitor,
  image: ImageIcon,
  tool: Wrench,
  ask: MessageCircleQuestion,
  reasoning: Lightbulb,
  group: Layers,
};

export function familyIcon(family: TileFamily): LucideIcon {
  return icons[family] ?? Wrench;
}

const AnimatedRect = Animated.createAnimatedComponent(Rect);
const AnimatedLine = Animated.createAnimatedComponent(Line);

const ICON = 12.5;
const STROKE = 2;

// ---- glyphs whose own strokes move (terminal caret, file lines) ------------------------------------------------------

function CaretGlyph({ clock, color }: { clock: SharedValue<number>; color: string }) {
  // Step blink, as the Web caret: visible for the first half of each second.
  const props = useAnimatedProps(() => ({ strokeOpacity: clock.value < 0.5 ? 1 : 0 }));
  return (
    <Svg width={ICON} height={ICON} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <Polyline points="4 17 10 11 4 5" />
      <AnimatedLine x1={12} y1={19} x2={20} y2={19} animatedProps={props} />
    </Svg>
  );
}

function DrawnLine({ clock, delay, y, x1 }: { clock: SharedValue<number>; delay: number; y: number; x1: number }) {
  const length = 16 - x1;
  const props = useAnimatedProps(() => {
    const phase = (clock.value - delay + 1) % 1;
    const drawn = phase < 0.55 ? phase / 0.55 : 1;
    return { strokeDashoffset: length * (1 - drawn), strokeOpacity: phase > 0.85 ? 0.2 + 0.8 * (1 - (phase - 0.85) / 0.15) : 1 };
  });
  return <AnimatedLine x1={x1} y1={y} x2={16} y2={y} strokeDasharray={[length, length]} animatedProps={props} />;
}

function LinesGlyph({ clock, color }: { clock: SharedValue<number>; color: string }) {
  return (
    <Svg width={ICON} height={ICON} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <Path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <DrawnLine clock={clock} delay={0} y={9} x1={8} />
      <DrawnLine clock={clock} delay={0.12} y={13} x1={8} />
      <DrawnLine clock={clock} delay={0.24} y={17} x1={8} />
    </Svg>
  );
}

// ---- icon motion -----------------------------------------------------------------------------------------------------

const periods: Record<StepMotion, number> = {
  caret: 1000, sweep: 1800, lines: 1500, ripple: 1600, twinkle: 1400, nudge: 1600, glow: 1800, stack: 1400, pulse: 1600,
};

function useIconMotion(motion: StepMotion, clock: SharedValue<number>) {
  return useAnimatedStyle(() => {
    const t = clock.value;
    const wave = 0.5 - 0.5 * Math.cos(t * 2 * Math.PI);
    switch (motion) {
      case "sweep":
        // The magnifier traces a small loop over the page it searches.
        return { transform: [{ translateX: 1.3 * Math.cos(t * 2 * Math.PI) }, { translateY: 1.1 * Math.sin(t * 2 * Math.PI) }] };
      case "nudge": {
        // The pointer drifts to a point, rests, and returns.
        const x = t < 0.3 ? -1.2 + (2.6 * t) / 0.3 : t < 0.55 ? 1.4 : t < 0.8 ? 1.4 - (2 * (t - 0.55)) / 0.25 : -0.6 - (0.6 * (t - 0.8)) / 0.2;
        const y = t < 0.3 ? 1 - (1.8 * t) / 0.3 : t < 0.55 ? -0.8 : t < 0.8 ? -0.8 + (1.4 * (t - 0.55)) / 0.25 : 0.6 + (0.4 * (t - 0.8)) / 0.2;
        return { transform: [{ translateX: x }, { translateY: y }] };
      }
      case "twinkle":
        return { opacity: 0.65 + 0.35 * wave, transform: [{ scale: 0.9 + 0.2 * wave }] };
      case "glow":
        return { opacity: 0.7 + 0.3 * wave, transform: [{ scale: 1 + 0.05 * wave }] };
      case "stack":
        return { transform: [{ translateY: 1 - 2 * wave }] };
      case "pulse":
        return { opacity: 0.7 + 0.3 * wave, transform: [{ scale: 0.88 + 0.18 * wave }] };
      default:
        return {};
    }
  });
}

function Ripple({ clock, color, size }: { clock: SharedValue<number>; color: string; size: number }) {
  const style = useAnimatedStyle(() => ({ opacity: 0.8 * (1 - clock.value), transform: [{ scale: 0.3 + 0.85 * clock.value }] }));
  const inset = 3;
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { margin: inset, borderRadius: size, borderWidth: 1.5, borderColor: color }, style]} />;
}

function Sheen({ clock, color, size }: { clock: SharedValue<number>; color: string; size: number }) {
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: (clock.value * 2 - 1) * size }] }));
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, style]}>
      <LinearGradient
        colors={[withAlpha(color, 0), withAlpha(color, 0.35), withAlpha(color, 0)]}
        locations={[0.35, 0.5, 0.65]}
        start={{ x: 0, y: 0.3 }}
        end={{ x: 1, y: 0.7 }}
        style={StyleSheet.absoluteFill}
      />
    </Animated.View>
  );
}

// ---- outline streak --------------------------------------------------------------------------------------------------

function Streak({ size, radius, color, track }: { size: number; radius: number; color: string; track: string }) {
  const reduced = useReducedMotion();
  const clock = useLoopClock(1600);
  const stroke = 1.5;
  const outer = size + 4;
  const side = outer - stroke;
  const r = Math.min(radius + 1.5, side / 2);
  const perimeter = 4 * side - 8 * r + 2 * Math.PI * r;
  const segment = perimeter * 0.26;
  const props = useAnimatedProps(() => ({ strokeDashoffset: -perimeter * clock.value }));
  return (
    <Svg pointerEvents="none" width={outer} height={outer} style={styles.streak}>
      <Rect x={stroke / 2} y={stroke / 2} width={side} height={side} rx={r} ry={r} fill="none" stroke={track} strokeWidth={stroke} />
      {reduced ? null : (
        <AnimatedRect
          x={stroke / 2} y={stroke / 2} width={side} height={side} rx={r} ry={r}
          fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={[segment, perimeter - segment]}
          animatedProps={props}
        />
      )}
    </Svg>
  );
}

// ---- tile ------------------------------------------------------------------------------------------------------------

export type ProcessToolTileProps = {
  family: TileFamily;
  state: StepState;
  /** Tool name, for the family motion exceptions (`web_fetch` ripples). */
  name?: string;
  size?: number;
};

export const ProcessToolTile = memo(function ProcessToolTile({ family, state, name = "", size = 22 }: ProcessToolTileProps) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const running = state === "running";
  const motion = stepMotion(name, family);
  const clock = useLoopClock(periods[motion], running);
  const wash = useLoopClock(1800, running);
  const breathe = useLoopClock(1800, state === "waiting");
  const iconMotion = useIconMotion(motion, clock);
  const washStyle = useAnimatedStyle(() => ({ opacity: 0.35 + 0.65 * (0.5 - 0.5 * Math.cos(wash.value * 2 * Math.PI)) }));
  const breatheStyle = useAnimatedStyle(() => ({ opacity: 0.6 + 0.4 * (0.5 + 0.5 * Math.cos(breathe.value * 2 * Math.PI)) }));

  // A step that finishes while visible gets a brief check badge; history renders settled without one.
  const settledHere = useSettledHere(state);

  const tileKey: ToolTileFamily = state === "error" ? "error" : state === "waiting" ? "waiting" : family;
  const tile = theme.tiles[tileKey] ?? theme.tiles.generic;
  const runningTile = theme.tiles.running;
  const ink = running ? runningTile.ink : tile.ink;
  const radius = theme.radius.sm;
  const Icon = familyIcon(family);
  const animated = running && !reduced;

  const glyph = animated && motion === "caret" && family === "terminal"
    ? <CaretGlyph clock={clock} color={ink} />
    : animated && motion === "lines" && family === "files"
      ? <LinesGlyph clock={clock} color={ink} />
      : <Animated.View style={animated ? iconMotion : undefined}><Icon size={ICON} strokeWidth={STROKE} color={ink} /></Animated.View>;

  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View style={[styles.tile, {
        width: size, height: size, borderRadius: radius, backgroundColor: tile.fill,
        borderColor: tile.border, borderWidth: tile.border === "transparent" ? 0 : StyleSheet.hairlineWidth,
      }, state === "waiting" && !reduced ? breatheStyle : null]}>
        {running ? <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: runningTile.fill }, reduced ? null : washStyle]} /> : null}
        {animated && motion === "ripple" ? <Ripple clock={clock} color={ink} size={size} /> : null}
        {animated && motion === "twinkle" ? <Sheen clock={clock} color={runningTile.ink} size={size} /> : null}
        {glyph}
      </Animated.View>
      {running ? <Streak size={size} radius={radius} color={runningTile.ink} track={reduced ? theme.colors.accentLine : withAlpha(runningTile.ink, 0.08)} /> : null}
      {settledHere ? <SettleBadge /> : null}
    </View>
  );
});

function useSettledHere(state: StepState) {
  const previous = useRef(state);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const was = previous.current;
    previous.current = state;
    if (was !== "running" || state !== "done") return;
    setShown(true);
    const timer = setTimeout(() => setShown(false), 1400);
    return () => clearTimeout(timer);
  }, [state]);
  return shown;
}

function SettleBadge() {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const shown = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (reduced) return;
    shown.value = withSequence(withSpring(1, theme.motion.springs.press), withTiming(1, { duration: 900 }), withTiming(0, { duration: theme.motion.base, easing: bezier(theme.motion.easeOut) }));
    return () => cancelAnimation(shown);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = useAnimatedStyle(() => ({ opacity: Math.min(1, shown.value * 1.5), transform: [{ scale: 0.4 + 0.6 * shown.value }] }));
  return (
    <Animated.View style={[styles.badge, { borderRadius: theme.radius.pill, backgroundColor: theme.colors.success, borderColor: theme.colors.canvas }, style]}>
      <Check size={7} strokeWidth={3.2} color={theme.colors.canvas} />
    </Animated.View>
  );
}

/** The running row's soft background tint, breathing behind the whole row. */
export function RowWash({ active }: { active: boolean }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const clock = useLoopClock(2400, active);
  const style = useAnimatedStyle(() => ({ opacity: 0.25 + 0.5 * (0.5 - 0.5 * Math.cos(clock.value * 2 * Math.PI)) }));
  if (!active) return null;
  return (
    <Animated.View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius: theme.radius.md, backgroundColor: theme.colors.accentSoft }, reduced ? styles.washStill : style]}
    />
  );
}

/** Small flat family chip for the settled header strip. */
export function FamilyChip({ family }: { family: TileFamily }) {
  const theme = useTokens();
  const tile = theme.tiles[family] ?? theme.tiles.generic;
  const Icon = familyIcon(family);
  return (
    <View style={[styles.chip, { borderRadius: theme.radius.xs, backgroundColor: tile.fill, borderColor: tile.border, borderWidth: tile.border === "transparent" ? 0 : StyleSheet.hairlineWidth }]}>
      <Icon size={10.5} strokeWidth={2} color={tile.ink} />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
  streak: { position: "absolute", left: -2, top: -2 },
  badge: { position: "absolute", right: -3, bottom: -3, width: 11, height: 11, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  washStill: { opacity: 0.45 },
  chip: { width: 17, height: 17, alignItems: "center", justifyContent: "center" },
});
