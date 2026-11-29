import { memo, useMemo } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import { Clock3, Pencil, X } from "lucide-react-native";
import { t, useI18n } from "../lib/i18n";
import { DEFAULT_LOOK, resolveTheme } from "../lib/theme";
import { useReducedMotion } from "../lib/reducedMotion";
import { haptics } from "../lib/haptics";
import type { PendingRun } from "../lib/types";
import { useTheme } from "../providers/AppProvider";
import { LongPressMenu } from "../ui/LongPressMenu";
import { ActionIcon } from "./ScreenChrome";

export const QUEUED_ROW_HEIGHT = 44;

type Props = {
  items: PendingRun[];
  /** Rows shown before the tray scrolls; the composer budgets this height. */
  visibleRows: number;
  onEdit: (item: PendingRun) => void;
  onDelete: (item: PendingRun) => void;
};

/** Queued follow-ups stacked directly above the composer card. */
export const QueuedTray = memo(function QueuedTray({ items, visibleRows, onEdit, onDelete }: Props) {
  useI18n();
  const { dark, look } = useTheme();
  const theme = useMemo(() => resolveTheme({ dark, look: look ?? DEFAULT_LOOK }), [dark, look]);
  const { colors, radius } = theme;
  const reducedMotion = useReducedMotion();
  if (!items.length) return null;
  const entering = reducedMotion ? undefined : FadeIn.duration(theme.motion.base);
  const exiting = reducedMotion ? undefined : FadeOut.duration(theme.motion.fast);
  const layout = reducedMotion ? undefined : LinearTransition.springify()
    .stiffness(theme.motion.springs.settle.stiffness)
    .damping(theme.motion.springs.settle.damping)
    .mass(theme.motion.springs.settle.mass);
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={t("chat.queuedCount", { count: items.length })}
      style={[styles.tray, {
        borderColor: colors.line,
        backgroundColor: colors.sunken,
        borderTopLeftRadius: radius.composer,
        borderTopRightRadius: radius.composer,
      }]}
    >
      <ScrollView
        style={{ maxHeight: QUEUED_ROW_HEIGHT * visibleRows }}
        scrollEnabled={items.length > visibleRows}
        keyboardShouldPersistTaps="always"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
      >
        {items.map((item, index) => (
          <Animated.View key={item.run_id} entering={entering} exiting={exiting} layout={layout}
            style={[styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }]}>
            <LongPressMenu
              label={t("chat.editQueued")}
              onPress={() => { void haptics.tap(); onEdit(item); }}
              style={styles.message}
              items={[
                { key: "edit", title: t("common.edit"), icon: Pencil, onPress: () => onEdit(item) },
                { key: "delete", title: t("chat.cancelQueued"), icon: X, danger: true, onPress: () => { void haptics.warning(); onDelete(item); } },
              ]}
            >
              <View style={styles.messageInner}>
                <Clock3 size={14} color={colors.muted} />
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.35}
                  style={[styles.text, { color: colors.ink2, fontFamily: theme.uiFonts.regular, fontSize: theme.scaledType.sm }]}
                >
                  <Text style={{ color: colors.subtle, fontFamily: theme.fonts.monoRegular }}>{index + 1}  </Text>
                  {item.message}
                </Text>
              </View>
            </LongPressMenu>
            <ActionIcon
              icon={X}
              size={15}
              label={t("chat.cancelQueued")}
              color={colors.muted}
              style={styles.action}
              onPress={() => { void haptics.warning(); onDelete(item); }}
            />
          </Animated.View>
        ))}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  tray: {
    marginHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
    overflow: "hidden",
  },
  row: { minHeight: QUEUED_ROW_HEIGHT, flexDirection: "row", alignItems: "center" },
  message: { flex: 1, minWidth: 0, minHeight: QUEUED_ROW_HEIGHT, justifyContent: "center" },
  messageInner: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12, minHeight: QUEUED_ROW_HEIGHT },
  text: { flex: 1, minWidth: 0 },
  action: { width: 44, height: QUEUED_ROW_HEIGHT },
});
