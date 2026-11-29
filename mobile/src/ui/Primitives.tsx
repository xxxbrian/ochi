import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, Platform, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  interpolate,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, CircleAlert, Info, type LucideIcon } from "lucide-react-native";
import { DEFAULT_LOOK, resolveTheme, type CubicBezier, type Look, type ResolvedTheme } from "../lib/theme";
import { useReducedMotion } from "../lib/reducedMotion";
import { useTheme } from "../providers/AppProvider";
import { AppText } from "../components/ScreenChrome";

/* Canonical native loading and feedback primitives. Every value comes from the resolved token palette; nothing here
   branches on a look's name, rotates a box, or uses a generic spinner. Reduced motion makes every primitive static. */

// ---- tokens ----------------------------------------------------------------------------------------------------------

/** The resolved palette for the current theme, look, density and text size. */
export function useTokens(): ResolvedTheme {
  const theme = useTheme() as ReturnType<typeof useTheme> & { resolvedTheme?: ResolvedTheme; look?: Look };
  const dark = Boolean(theme.dark);
  const look = theme.look ?? DEFAULT_LOOK;
  const fallback = useMemo(() => resolveTheme({ dark, look }), [dark, look]);
  return theme.resolvedTheme ?? fallback;
}

/** UI chrome family: monospace when the look sets a mono UI voice, proportional otherwise. */
export function uiFont(theme: ResolvedTheme, weight: "regular" | "medium" | "semibold" = "regular"): string {
  if (!theme.flags.monoUi) return theme.fonts[weight];
  return weight === "regular" ? theme.fonts.monoRegular : weight === "medium" ? theme.fonts.monoMedium : theme.fonts.monoSemibold;
}

export function bezier(curve: CubicBezier) {
  return Easing.bezier(curve[0], curve[1], curve[2], curve[3]);
}

/** Re-expresses a token colour (`#rrggbb[aa]`, `rgb()` or `rgba()`) with a new alpha, for gradients that fade to clear. */
export function withAlpha(color: string, alpha: number): string {
  const value = color.trim();
  let channels: number[] | null = null;
  let base = 1;
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    const full = hex.length === 3 || hex.length === 4 ? [...hex].map((part) => part + part).join("") : hex;
    if (full.length === 6 || full.length === 8) {
      channels = [0, 2, 4].map((index) => parseInt(full.slice(index, index + 2), 16));
      if (full.length === 8) base = parseInt(full.slice(6, 8), 16) / 255;
    }
  } else {
    const match = /^rgba?\(([^)]+)\)$/i.exec(value);
    if (match) {
      const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
      channels = parts.slice(0, 3);
      if (parts.length > 3 && Number.isFinite(parts[3])) base = parts[3]!;
    }
  }
  if (!channels || channels.some((part) => !Number.isFinite(part))) return value;
  const a = Math.max(0, Math.min(1, base * alpha));
  return `rgba(${channels.map((part) => Math.round(part)).join(", ")}, ${Number(a.toFixed(3))})`;
}

/** Canonical switch track/thumb colors across every palette, ensuring high contrast in Mono & Quiet. */
export function switchPalette(theme: ResolvedTheme, value: boolean) {
  // Android renders active tracks semi-transparently, so an accentInk black thumb in Dark Mono blends into dark cards.
  const onThumb =
    theme.dark && (Platform.OS === "android" || theme.colors.accent !== theme.colors.ink)
      ? theme.colors.ink
      : theme.colors.accentInk;
  const offThumb = theme.dark ? theme.colors.ink2 : theme.colors.raised;
  return {
    trackColor: { false: theme.colors.lineStrong, true: theme.colors.accent },
    ios_backgroundColor: theme.colors.lineStrong,
    thumbColor: value ? onThumb : offThumb,
  };
}

/** Screen-reader announcement; a no-op where the platform has none. */
export function announce(message: string) {
  if (!message) return;
  AccessibilityInfo.announceForAccessibility?.(message);
}

/** A 0→1 linear clock that loops while `running` and motion is allowed. One shared value drives a whole primitive. */
export function useLoopClock(duration: number, running = true): SharedValue<number> {
  const reduced = useReducedMotion();
  const clock = useSharedValue(0);
  useEffect(() => {
    if (!running || reduced) {
      cancelAnimation(clock);
      clock.value = 0;
      return;
    }
    clock.value = 0;
    clock.value = withRepeat(withTiming(1, { duration, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(clock);
  }, [clock, duration, reduced, running]);
  return clock;
}

// ---- skeleton rows ---------------------------------------------------------------------------------------------------

export type SkelVariant = "list" | "search" | "fetch" | "doc";

type SkelBar = { width: `${number}%` | number; height: number; round?: boolean };
type SkelRow = { lead?: SkelBar; lines: SkelBar[] };

const skelShapes: Record<SkelVariant, (index: number) => SkelRow> = {
  list: (index) => ({ lead: { width: 22, height: 22 }, lines: [{ width: index % 2 ? "58%" : "72%", height: 9 }, { width: index % 2 ? "34%" : "44%", height: 7 }] }),
  search: (index) => ({ lead: { width: 16, height: 16, round: true }, lines: [{ width: "28%", height: 7 }, { width: index % 3 === 1 ? "64%" : "82%", height: 9 }, { width: index % 2 ? "70%" : "90%", height: 7 }] }),
  fetch: (index) => ({ lines: [{ width: index ? "62%" : "88%", height: 8 }] }),
  doc: (index) => ({ lines: [{ width: ["96%", "88%", "92%", "64%"][index % 4] as `${number}%`, height: 8 }] }),
};

/** Content-shaped skeleton rows with a quiet sunken↔hover pulse. */
export const SkelRows = memo(function SkelRows({ count = 3, variant = "list", style }: {
  count?: number; variant?: SkelVariant; style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const pulse = useSharedValue(0);
  useEffect(() => {
    if (reduced) { cancelAnimation(pulse); pulse.value = 0; return; }
    pulse.value = withRepeat(withTiming(1, { duration: theme.motion.slower * 2, easing: bezier(theme.motion.easeInOut) }), -1, true);
    return () => cancelAnimation(pulse);
  }, [pulse, reduced, theme.motion.easeInOut, theme.motion.slower]);
  const { sunken, hover } = theme.colors;
  const fill = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(pulse.value, [0, 1], [sunken, hover]) }));
  const rows = Array.from({ length: Math.max(1, count) }, (_, index) => skelShapes[variant](index));
  const bar = (shape: SkelBar, key: string) => (
    <Animated.View key={key} style={[{ width: shape.width, height: shape.height, borderRadius: shape.round ? theme.radius.pill : theme.radius.xs }, fill]} />
  );
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[{ gap: variant === "doc" || variant === "fetch" ? theme.space["2"] : theme.space["3"] }, style]}>
      {rows.map((row, index) => (
        <View key={index} style={[styles.skelRow, { gap: theme.space["2"] }]}>
          {row.lead ? bar(row.lead, "lead") : null}
          <View style={[styles.skelLines, { gap: theme.space["1"] + 1 }]}>{row.lines.map((line, position) => bar(line, String(position)))}</View>
        </View>
      ))}
    </View>
  );
});

// ---- loading dots ----------------------------------------------------------------------------------------------------

function Dot({ clock, index, size, color }: { clock: SharedValue<number>; index: number; size: number; color: string }) {
  const style = useAnimatedStyle(() => {
    const phase = (clock.value - index * 0.16 + 1) % 1;
    // A single raised-cosine bump per cycle, so the wave travels left to right and rests between passes.
    const bump = phase < 0.5 ? 0.5 - 0.5 * Math.cos(phase * 4 * Math.PI) : 0;
    return { opacity: 0.28 + 0.72 * bump, transform: [{ scale: 0.82 + 0.18 * bump }] };
  });
  return <Animated.View style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }, style]} />;
}

/** Three dots that fade in a travelling wave, for "Load more/earlier" style text labels. */
export const LoadingDots = memo(function LoadingDots({ color, size = 4, style }: {
  color?: string; size?: number; style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const clock = useLoopClock(1200);
  const tint = color ?? theme.colors.muted;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.row, { gap: Math.max(2, size * 0.75) }, style]}>
      {[0, 1, 2].map((index) => reduced
        ? <View key={index} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: tint, opacity: 0.6 }} />
        : <Dot key={index} clock={clock} index={index} size={size} color={tint} />)}
    </View>
  );
});

// ---- progress line ---------------------------------------------------------------------------------------------------

/** A 2pt hairline: determinate fill when `progress` is known, otherwise a soft sweep. Static bar under reduced motion. */
export const ProgressLine = memo(function ProgressLine({ active = true, progress, color, style }: {
  active?: boolean; progress?: number; color?: string; style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const tint = color ?? theme.colors.accent;
  const determinate = typeof progress === "number" && Number.isFinite(progress);
  const width = useSharedValue(0);
  const fill = useSharedValue(determinate ? Math.max(0, Math.min(1, progress!)) : 0);
  const clock = useLoopClock(1400, active && !determinate);
  useEffect(() => {
    if (!determinate) return;
    const target = Math.max(0, Math.min(1, progress!));
    fill.value = reduced ? target : withTiming(target, { duration: theme.motion.base, easing: bezier(theme.motion.easeOut) });
  }, [determinate, fill, progress, reduced, theme.motion.base, theme.motion.easeOut]);
  const fillStyle = useAnimatedStyle(() => ({ width: width.value * fill.value }));
  const sweepStyle = useAnimatedStyle(() => {
    const span = width.value * 0.36;
    const eased = clock.value < 0.5 ? 2 * clock.value * clock.value : 1 - Math.pow(-2 * clock.value + 2, 2) / 2;
    return { width: span, transform: [{ translateX: interpolate(eased, [0, 1], [-span, width.value]) }] };
  });
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={determinate ? { min: 0, max: 100, now: Math.round(Math.max(0, Math.min(1, progress!)) * 100) } : undefined}
      onLayout={(event) => { width.value = event.nativeEvent.layout.width; }}
      style={[styles.line, { borderRadius: theme.radius.pill, backgroundColor: theme.colors.hover }, style]}
    >
      {!active ? null : determinate
        ? <Animated.View style={[styles.lineFill, { borderRadius: theme.radius.pill, backgroundColor: tint }, fillStyle]} />
        : reduced
          ? <View style={[StyleSheet.absoluteFill, { borderRadius: theme.radius.pill, backgroundColor: tint, opacity: 0.4 }]} />
          : <Animated.View style={[styles.lineFill, { borderRadius: theme.radius.pill, backgroundColor: tint }, sweepStyle]} />}
    </View>
  );
});

// ---- session wave ----------------------------------------------------------------------------------------------------

function WaveBar({ clock, index, size, color }: { clock: SharedValue<number>; index: number; size: number; color: string }) {
  const style = useAnimatedStyle(() => {
    const phase = (clock.value + index * 0.22) % 1;
    const level = 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI);
    return { transform: [{ scaleY: 0.35 + 0.65 * level }], opacity: 0.55 + 0.45 * level };
  });
  return <Animated.View style={[{ width: Math.max(2, size / 6), height: size, borderRadius: size, backgroundColor: color }, style]} />;
}

/** A compact three-bar wave for a running session row in the sidebar/drawer. */
export const SessionWave = memo(function SessionWave({ color, size = 12 }: { color?: string; size?: number }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const clock = useLoopClock(1100);
  const tint = color ?? theme.colors.muted;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.row, { height: size, gap: Math.max(1.5, size / 8), justifyContent: "center" }]}>
      {[0, 1, 2].map((index) => reduced
        ? <View key={index} style={{ width: Math.max(2, size / 6), height: size * (index === 1 ? 0.8 : 0.5), borderRadius: size, backgroundColor: tint, opacity: 0.7 }} />
        : <WaveBar key={index} clock={clock} index={index} size={size} color={tint} />)}
    </View>
  );
});

// ---- edge fade -------------------------------------------------------------------------------------------------------

/** Fades scrolled content into the surface behind it (`top` fades downward from the top edge). */
export function EdgeFade({ edge = "top", height = 28, color }: { edge?: "top" | "bottom"; height?: number; color?: string }) {
  const theme = useTokens();
  const surface = color ?? theme.colors.canvas;
  const solid = withAlpha(surface, 1);
  const clear = withAlpha(surface, 0);
  return (
    <LinearGradient
      pointerEvents="none"
      colors={edge === "top" ? [solid, clear] : [clear, solid]}
      style={[styles.fade, edge === "top" ? { top: 0 } : { bottom: 0 }, { height }]}
    />
  );
}

// ---- toast -----------------------------------------------------------------------------------------------------------

export type ToastIcon = "check" | "info" | "error";
export type ToastOptions = {
  icon?: ToastIcon;
  action?: { label: string; onPress: () => void };
  durationMs?: number;
  /** Called once when this toast actually becomes visible at the head of the queue. */
  onShow?: (visibleDurationMs: number) => void;
};
type ToastEntry = ToastOptions & { id: number; message: string };

const toastListeners = new Set<() => void>();
let toastQueue: readonly ToastEntry[] = [];
let toastSeq = 0;
const emitToasts = () => { for (const listener of toastListeners) listener(); };
const subscribeToasts = (listener: () => void) => { toastListeners.add(listener); return () => { toastListeners.delete(listener); }; };
const toastSnapshot = () => toastQueue;

/** Queues a toast and returns its id. One toast shows at a time; later ones wait their turn. */
export function toast(message: string, options: ToastOptions = {}): number {
  const id = ++toastSeq;
  toastQueue = [...toastQueue, { ...options, id, message }];
  emitToasts();
  return id;
}

/** Dismisses one toast, or the visible one when no id is given. */
export function dismissToast(id?: number) {
  const target = id ?? toastQueue[0]?.id;
  if (target === undefined) return;
  const next = toastQueue.filter((entry) => entry.id !== target);
  if (next.length === toastQueue.length) return;
  toastQueue = next;
  emitToasts();
}

const toastIcons: Record<ToastIcon, LucideIcon> = { check: Check, info: Info, error: CircleAlert };

function useScreenReader() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isScreenReaderEnabled?.().then((value) => { if (alive) setEnabled(value); }).catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener?.("screenReaderChanged", setEnabled);
    return () => { alive = false; subscription?.remove(); };
  }, []);
  return enabled;
}

/** Mount once near the root. Floats the current toast above the bottom safe area. */
export function ToastHost() {
  const queue = useSyncExternalStore(subscribeToasts, toastSnapshot, toastSnapshot);
  const current = queue[0];
  return current ? <ToastCard key={current.id} entry={current} /> : null;
}

function ToastCard({ entry }: { entry: ToastEntry }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const screenReader = useScreenReader();
  const insets = useSafeAreaInsets();
  const shown = useSharedValue(reduced ? 1 : 0);
  const leaving = useRef(false);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const duration = Math.max(entry.durationMs ?? (entry.action ? 5000 : 2600), entry.action && screenReader ? 8000 : 0);

  const leave = () => {
    if (leaving.current) return;
    leaving.current = true;
    if (reduced) { dismissToast(entry.id); return; }
    shown.value = withTiming(0, { duration: theme.motion.fast, easing: bezier(theme.motion.easeOut) });
    exitTimer.current = setTimeout(() => dismissToast(entry.id), theme.motion.fast);
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;

  useEffect(() => {
    entry.onShow?.(duration);
    announce(entry.action ? `${entry.message}. ${entry.action.label}` : entry.message);
    if (!reduced) shown.value = withSpring(1, theme.motion.springs.settle);
    return () => { if (exitTimer.current) clearTimeout(exitTimer.current); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const timer = setTimeout(() => leaveRef.current(), duration);
    return () => clearTimeout(timer);
  }, [duration]);

  const motion = useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [{ translateY: (1 - shown.value) * 14 }, { scale: 0.97 + 0.03 * shown.value }],
  }));
  const Icon = entry.icon ? toastIcons[entry.icon] : null;
  const ink = theme.colors.toastInk;
  return (
    <View pointerEvents="box-none" style={[styles.toastLayer, { bottom: insets.bottom + theme.space["4"], left: insets.left + theme.space["4"], right: insets.right + theme.space["4"] }]}>
      <Animated.View
        accessibilityLiveRegion="polite"
        style={[styles.toast, {
          backgroundColor: theme.colors.toastBg,
          borderRadius: theme.radius.lg,
          boxShadow: theme.shadow.pop,
          paddingLeft: theme.space["4"],
          paddingRight: entry.action ? theme.space["1"] : theme.space["4"],
          gap: theme.space["2"],
        }, motion]}
      >
        {Icon ? <Icon size={15} strokeWidth={2} color={entry.icon === "error" ? theme.colors.danger : ink} /> : null}
        <AppText size={theme.type.sm} numberOfLines={2} style={{ color: ink, flexShrink: 1, fontFamily: uiFont(theme) }}>{entry.message}</AppText>
        {entry.action ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={entry.action.label}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
            onPress={() => { entry.action?.onPress(); leave(); }}
            style={({ pressed }) => [styles.toastAction, { borderRadius: theme.radius.md, paddingHorizontal: theme.space["3"], opacity: pressed ? 0.6 : 1 }]}
          >
            <AppText size={theme.type.sm} weight="semibold" style={{ color: ink, fontFamily: uiFont(theme, "semibold") }}>{entry.action.label}</AppText>
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
}

// ---- saved chip ------------------------------------------------------------------------------------------------------

/** A small inline confirmation that fades/scales in beside the control that saved. */
export const SavedChip = memo(function SavedChip({ visible, label }: { visible: boolean; label: string }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const shown = useSharedValue(visible ? 1 : 0);
  const prevVisible = useRef(false);
  useEffect(() => {
    if (visible && !prevVisible.current) announce(label);
    prevVisible.current = visible;
    shown.value = reduced ? (visible ? 1 : 0) : visible
      ? withSpring(1, theme.motion.springs.press)
      : withTiming(0, { duration: theme.motion.fast });
  }, [label, reduced, shown, theme.motion.fast, theme.motion.springs.press, visible]);
  const motion = useAnimatedStyle(() => ({ opacity: shown.value, transform: [{ scale: 0.86 + 0.14 * shown.value }] }));
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden={!visible}
      accessibilityLiveRegion="polite"
      style={[styles.row, { gap: theme.space["1"], paddingHorizontal: theme.space["2"], height: 22, borderRadius: theme.radius.pill, backgroundColor: theme.colors.hover }, motion]}
    >
      <Check size={12} strokeWidth={2.2} color={theme.colors.success} />
      <AppText size={theme.type.xs} style={{ color: theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
    </Animated.View>
  );
});

// ---- empty and error -------------------------------------------------------------------------------------------------

export function EmptyState({ icon: Icon, title, subtitle, action, style }: {
  icon?: LucideIcon; title: string; subtitle?: string; action?: ReactNode; style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  return (
    <View style={[styles.empty, { gap: theme.space["2"], padding: theme.space["6"] }, style]}>
      {Icon ? (
        <View style={[styles.emptyIcon, { borderRadius: theme.radius.md, backgroundColor: theme.colors.hover, marginBottom: theme.space["1"] }]}>
          <Icon size={18} strokeWidth={1.8} color={theme.colors.muted} />
        </View>
      ) : null}
      <AppText size={theme.type.ui} weight="medium" accessibilityRole="header" style={{ color: theme.colors.ink2, textAlign: "center", fontFamily: uiFont(theme, "medium") }}>{title}</AppText>
      {subtitle ? <AppText muted size={theme.type.sm} style={{ textAlign: "center", maxWidth: 320 }}>{subtitle}</AppText> : null}
      {action ? <View style={{ marginTop: theme.space["2"] }}>{action}</View> : null}
    </View>
  );
}

export function ErrorBanner({ message, onRetry, retryLabel, style }: {
  message: string; onRetry?: () => void; retryLabel?: string; style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  return (
    <View accessibilityRole="alert" style={[styles.banner, {
      gap: theme.space["2"], borderRadius: theme.radius.md, backgroundColor: theme.colors.dangerSoft,
      paddingLeft: theme.space["3"], paddingRight: onRetry ? theme.space["1"] : theme.space["3"], minHeight: 40,
    }, style]}>
      <CircleAlert size={15} strokeWidth={2} color={theme.colors.danger} style={{ marginTop: 1 }} />
      <AppText size={theme.type.sm} style={{ color: theme.colors.danger, flex: 1, paddingVertical: theme.space["2"] }}>{message}</AppText>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={retryLabel}
          onPress={onRetry}
          style={({ pressed }) => [styles.bannerAction, { borderRadius: theme.radius.sm, paddingHorizontal: theme.space["3"], backgroundColor: pressed ? theme.colors.hover : undefined }]}
        >
          <AppText size={theme.type.sm} weight="medium" style={{ color: theme.colors.dangerInk, fontFamily: uiFont(theme, "medium") }}>{retryLabel}</AppText>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  skelRow: { flexDirection: "row", alignItems: "flex-start" },
  skelLines: { flex: 1, paddingTop: 1 },
  line: { height: 2, overflow: "hidden", alignSelf: "stretch" },
  lineFill: { position: "absolute", top: 0, bottom: 0, left: 0 },
  fade: { position: "absolute", left: 0, right: 0 },
  toastLayer: { position: "absolute", alignItems: "center" },
  toast: { flexDirection: "row", alignItems: "center", minHeight: 44, maxWidth: 520 },
  toastAction: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  empty: { alignItems: "center", justifyContent: "center" },
  emptyIcon: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  banner: { flexDirection: "row", alignItems: "center" },
  bannerAction: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
});
