import { memo, useEffect, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { OverKeyboardView, useWindowDimensions as useOverlayDimensions } from "react-native-keyboard-controller";
import { GestureHandlerRootView, Pressable as GesturePressable, ScrollView as GestureScrollView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useReducedMotion } from "../../lib/reducedMotion";
import { haptics } from "../../lib/haptics";
import { t } from "../../lib/i18n";
import { uiFont, useTokens } from "../../ui/Primitives";
import { GlassSurface } from "../../ui/GlassSurface";
import { AppText } from "../../components/ScreenChrome";

export type MentionRow = { id: string; name: string; description?: string; leading?: ReactNode };
export type MentionAnchor = { x: number; y: number; width: number; height: number };

const ROW = 56;

/**
 * Group `@` picker (Rakazo 08) in the non-focusable over-keyboard layer: the composer TextInput stays
 * mounted and focused underneath, rows only insert text. Anchored above the composer, same width.
 */
export const MentionPicker = memo(function MentionPicker({ visible, anchor, rows, active, onPick, onDismiss }: {
  visible: boolean;
  anchor: MentionAnchor | null;
  rows: readonly MentionRow[];
  active?: number;
  onPick: (row: MentionRow) => void;
  onDismiss: () => void;
}) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const viewport = useOverlayDimensions();
  const insets = useSafeAreaInsets();
  const android = Platform.OS === "android";
  const RowPressable = android ? GesturePressable : Pressable;
  const List = android ? GestureScrollView : ScrollView;
  useEffect(() => {
    if (visible) void haptics.select();
  }, [visible]);
  if (!anchor || Platform.OS === "web") return null;
  const space = Math.max(ROW, anchor.y - insets.top - 12);
  const height = Math.min(rows.length * ROW + 12, Math.min(space, ROW * 5 + 12));
  const content = (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      {/* Taps above the composer close the list; the composer stays reachable so the caret can move. */}
      <RowPressable style={[styles.backdrop, { height: Math.max(0, anchor.y) }]} accessibilityLabel={t("menu.close")} onPress={onDismiss} />
      <Animated.View
        entering={reduced ? undefined : FadeIn.duration(theme.motion.fast)}
        exiting={reduced ? undefined : FadeOut.duration(theme.motion.fast)}
        style={[styles.position, {
          left: Math.max(insets.left + 8, anchor.x),
          width: Math.min(anchor.width, viewport.width - insets.left - insets.right - 16),
          top: anchor.y - height - 6,
          height,
          boxShadow: theme.shadow.pop,
          // The over-keyboard window has no app content for iOS glass to sample: keep an opaque backing so rows stay legible.
          backgroundColor: theme.colors.raised,
          borderRadius: theme.radius.lg,
        }]}
      >
        <GlassSurface style={[styles.surface, { borderRadius: theme.radius.lg }]}>
          <List keyboardShouldPersistTaps="always" keyboardDismissMode="none" bounces={false} contentContainerStyle={styles.list}
            accessibilityRole="menu">
            {rows.map((row, index) => (
              <RowPressable
                key={row.id}
                accessibilityRole="menuitem"
                accessibilityLabel={`@${row.name}`}
                accessibilityHint={row.description}
                onPress={() => { void haptics.tap(); onPick(row); }}
                style={({ pressed }: { pressed: boolean }) => [styles.row, {
                  borderRadius: theme.radius.md,
                  gap: theme.space["3"],
                  backgroundColor: pressed || index === active ? theme.colors.hover : undefined,
                }]}
              >
                <View style={styles.leading}>{row.leading}</View>
                <View style={styles.text}>
                  <AppText size={theme.scaledType.prose} weight="medium" numberOfLines={1}
                    style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>@{row.name}</AppText>
                  {row.description ? (
                    <AppText size={theme.scaledType.sm} numberOfLines={1} style={{ color: theme.colors.muted }}>{row.description}</AppText>
                  ) : null}
                </View>
              </RowPressable>
            ))}
          </List>
        </GlassSurface>
      </Animated.View>
    </View>
  );
  // Android hosts the layer in its own window, so its gestures need their own root.
  return (
    <OverKeyboardView visible={visible}>
      {android ? <GestureHandlerRootView style={styles.fill}>{content}</GestureHandlerRootView> : content}
    </OverKeyboardView>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  position: { position: "absolute" },
  backdrop: { position: "absolute", top: 0, left: 0, right: 0 },
  surface: { flex: 1, overflow: "hidden" },
  list: { padding: 6 },
  row: { minHeight: ROW - 4, flexDirection: "row", alignItems: "center", paddingHorizontal: 10, paddingVertical: 6 },
  leading: { width: 24, alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 1 },
});
