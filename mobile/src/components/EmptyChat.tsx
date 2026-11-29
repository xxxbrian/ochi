import { memo } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { Easing, FadeIn } from "react-native-reanimated";
import {
  Code2,
  Image as ImageIcon,
  Monitor,
  Search,
  type LucideIcon,
} from "lucide-react-native";
import { haptics } from "../lib/haptics";
import { t, useI18n, type MessageKey } from "../lib/i18n";
import { useReducedMotion } from "../lib/reducedMotion";
import { useTheme } from "../providers/AppProvider";

const SUGGESTIONS: readonly { key: MessageKey; Icon: LucideIcon }[] = [
  { key: "hero.suggest.code", Icon: Code2 },
  { key: "hero.suggest.research", Icon: Search },
  { key: "hero.suggest.image", Icon: ImageIcon },
  { key: "hero.suggest.computer", Icon: Monitor },
];

/** Below this height (phone landscape, IME-shortened windows) starter prompts are hidden. */
const SHORT_VIEWPORT = 460;
/** Wide enough for a two-column prompt grid (iPad, large landscape). */
const WIDE_VIEWPORT = 600;
const STAGGER_MS = 50;

function greetingKey(hour: number): MessageKey {
  return hour < 12 ? "hero.morning" : hour < 18 ? "hero.afternoon" : "hero.evening";
}

/** Empty-conversation hero: time-of-day greeting plus starter prompts that fill (never send) the composer. */
export const EmptyChat = memo(function EmptyChat({
  userName,
  onPickPrompt,
  compact = false,
}: {
  userName?: string;
  onPickPrompt: (prompt: string) => void;
  compact?: boolean;
}) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const reduceMotion = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const { colors, radius, uiFonts, fontScale, motion, scaledType, scaledControl } = theme;

  const short = compact || height < SHORT_VIEWPORT;
  const wide = width >= WIDE_VIEWPORT;
  const name = userName?.trim() ?? "";
  // Without a name the localized template ends in a dangling comma; drop it.
  const greeting = t(greetingKey(new Date().getHours()), { name }).replace(/[,，]\s*$/, "");

  const enter = (index: number) =>
    reduceMotion
      ? undefined
      : FadeIn.duration(motion.slow)
          .delay(index * STAGGER_MS)
          .easing(Easing.bezier(...motion.easeOut));

  return (
    <View style={[styles.root, short && styles.rootShort]}>
      <Animated.View entering={enter(0)} style={styles.heading}>
        <Text
          accessibilityRole="header"
          maxFontSizeMultiplier={1.4}
          numberOfLines={2}
          style={[
            styles.title,
            {
              color: colors.ink,
              fontFamily: uiFonts.semibold,
              fontSize: Math.round((short ? 22 : 26) * fontScale),
              lineHeight: Math.round((short ? 28 : 32) * fontScale),
            },
          ]}
        >
          {greeting}
        </Text>
        <Text
          maxFontSizeMultiplier={1.5}
          style={[
            styles.sub,
            {
              color: colors.muted,
              fontFamily: uiFonts.regular,
              fontSize: scaledType.ui + 1,
              lineHeight: Math.round((scaledType.ui + 1) * 1.45),
            },
          ]}
        >
          {t("hero.sub")}
        </Text>
      </Animated.View>
      {short ? null : (
        <View style={[styles.grid, wide && styles.gridWide]}>
          {SUGGESTIONS.map(({ key, Icon }, index) => {
            const label = t(key);
            return (
              <Animated.View
                key={key}
                entering={enter(index + 1)}
                style={wide ? styles.cellWide : styles.cell}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  onPress={() => {
                    void haptics.tap();
                    onPickPrompt(label);
                  }}
                  style={({ pressed }) => [
                    styles.chip,
                    {
                      minHeight: scaledControl.touch,
                      borderRadius: radius.md,
                      borderColor: colors.line,
                      backgroundColor: pressed ? colors.sunken : colors.raised,
                    },
                  ]}
                >
                  <Icon size={16} strokeWidth={1.75} color={colors.muted} />
                  <Text
                    numberOfLines={2}
                    maxFontSizeMultiplier={1.4}
                    style={[
                      styles.chipLabel,
                      {
                        color: colors.ink2,
                        fontFamily: uiFonts.regular,
                        fontSize: scaledType.sm,
                        lineHeight: Math.round(scaledType.sm * 1.4),
                      },
                    ]}
                  >
                    {label}
                  </Text>
                </Pressable>
              </Animated.View>
            );
          })}
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    width: "100%",
    maxWidth: 640,
    alignSelf: "center",
    alignItems: "center",
    paddingHorizontal: 20,
    paddingVertical: 24,
  },
  rootShort: { paddingVertical: 12 },
  heading: { alignItems: "center", gap: 6 },
  title: { textAlign: "center", letterSpacing: -0.4 },
  sub: { textAlign: "center" },
  grid: { width: "100%", marginTop: 24, gap: 8 },
  gridWide: { flexDirection: "row", flexWrap: "wrap" },
  cell: { width: "100%" },
  cellWide: { flexBasis: "48%", flexGrow: 1 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipLabel: { flex: 1 },
});
