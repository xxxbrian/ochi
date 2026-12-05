import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { FadeIn, FadeInDown } from "react-native-reanimated";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import type { ResolvedTheme } from "../../lib/theme";
import { useReducedMotion } from "../../lib/reducedMotion";
import { haptics } from "../../lib/haptics";
import { LoadingDots, uiFont, useTokens } from "../../ui/Primitives";
import { AppText } from "../../components/ScreenChrome";

/** Chips and pills: fully round in Quiet, square-ish in Mono (spec §8). */
export function chipRadius(theme: ResolvedTheme) {
  return theme.flags.monoUi ? theme.radius.sm : theme.radius.pill;
}

/** Inset cards that sit with the bubbles (receipts, approval cards). */
export function cardStyle(theme: ResolvedTheme): ViewStyle {
  return {
    backgroundColor: theme.colors.bubbleInFill,
    borderColor: theme.colors.bubbleInRing,
    borderWidth: theme.flags.monoUi ? StyleSheet.hairlineWidth : 0,
    borderRadius: theme.radius.bubble,
  };
}

export const PillButton = memo(function PillButton({ label, onPress, tone = "primary", busy, disabled, icon, accessibilityLabel }: {
  label: string;
  onPress: () => void;
  tone?: "primary" | "secondary" | "quiet";
  busy?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  accessibilityLabel?: string;
}) {
  const theme = useTokens();
  const { colors } = theme;
  const fill = tone === "primary" ? colors.ink : tone === "secondary" ? colors.canvas : "transparent";
  const ink = tone === "primary" ? colors.canvas : tone === "quiet" ? colors.muted : colors.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled || busy), busy: Boolean(busy) }}
      disabled={disabled || busy}
      hitSlop={{ top: 4, bottom: 4 }}
      onPress={onPress}
      style={({ pressed }) => [styles.pill, {
        minHeight: 36,
        paddingHorizontal: theme.space["3"] + 2,
        borderRadius: chipRadius(theme),
        backgroundColor: pressed && tone !== "primary" ? colors.hover : fill,
        borderColor: tone === "secondary" ? colors.line : "transparent",
        borderWidth: tone === "secondary" ? StyleSheet.hairlineWidth : 0,
        opacity: disabled && !busy ? 0.4 : pressed && tone === "primary" ? 0.82 : 1,
      }]}
    >
      {busy ? <LoadingDots color={ink} size={4} /> : (
        <>
          {icon}
          <AppText size={theme.scaledType.sm} weight="medium" numberOfLines={1}
            style={{ color: ink, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
        </>
      )}
    </Pressable>
  );
});

/** Content that appears under a disclosure: fade and a small rise, nothing under reduced motion. */
export function Reveal({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  return (
    <Animated.View entering={reduced ? undefined : FadeIn.duration(theme.motion.base)} style={style}>
      {children}
    </Animated.View>
  );
}

/** New rows (suggestion card, mention list): 4px rise and fade, motion.fast. */
export function Rise({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  return (
    <Animated.View entering={reduced ? undefined : FadeInDown.duration(theme.motion.fast).withInitialValues({ transform: [{ translateY: 4 }] })} style={style}>
      {children}
    </Animated.View>
  );
}

/**
 * Centered meta line (Rakazo "Messaged ● Researcher ›"): muted text with optional leading avatar,
 * trailing chevron when it expands. Expanded content renders below, full width of the bubble column.
 */
export function MetaLine({ children, leading, trailing, open, onToggle, label, loading }: {
  children: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  label: string;
  loading?: boolean;
}) {
  const theme = useTokens();
  const Chevron = open ? ChevronDown : ChevronRight;
  const content = (
    <View style={[styles.metaRow, { gap: theme.space["1"] + 2 }]}>
      {leading}
      <AppText size={theme.scaledType.sm} numberOfLines={1}
        style={{ color: theme.colors.muted, fontFamily: uiFont(theme), flexShrink: 1 }}>{children}</AppText>
      {trailing}
      {loading ? <LoadingDots color={theme.colors.subtle} size={3} /> : null}
      {onToggle ? <Chevron size={13} strokeWidth={2} color={theme.colors.subtle} /> : null}
    </View>
  );
  if (!onToggle) return <View accessible accessibilityLabel={label} style={styles.metaHit}>{content}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: Boolean(open) }}
      onPress={() => { void haptics.select(); onToggle(); }}
      hitSlop={{ top: 6, bottom: 6 }}
      style={({ pressed }) => [styles.metaHit, { opacity: pressed ? 0.6 : 1 }]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
  metaRow: { flexDirection: "row", alignItems: "center", maxWidth: "100%" },
  metaHit: { alignSelf: "center", minHeight: 32, justifyContent: "center", paddingHorizontal: 8, maxWidth: "92%" },
});
