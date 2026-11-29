import { t, useI18n } from "../lib/i18n";
import { useEffect, useRef } from "react";
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from "react-native";
import { haptics } from "../lib/haptics";
import { resolveTheme } from "../lib/theme";
import { useTheme } from "../providers/AppProvider";
import { AppText } from "./ScreenChrome";

const rowHeight = 40;
const pickerHeight = 184;

function TimeColumn({
  value,
  count,
  label,
  onChange,
}: {
  value: string;
  count: number;
  label: string;
  onChange: (value: string) => void;
}) {
  useI18n();
  const list = useRef<ScrollViewInstance>(null);
  const center = () =>
    list.current?.scrollTo({ y: Number(value) * rowHeight, animated: false });
  useEffect(center, [value]);
  function settled(offset: number) {
    const next = Math.max(
      0,
      Math.min(count - 1, Math.round(offset / rowHeight)),
    );
    const text = String(next).padStart(2, "0");
    if (text !== value) {
      void haptics.select();
      onChange(text);
    }
  }
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: count - 1, now: Number(value), text: value }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => {
        const delta = event.nativeEvent.actionName === "increment" ? 1 : -1;
        const next = (Number(value) + delta + count) % count;
        void haptics.select();
        onChange(String(next).padStart(2, "0"));
      }}
      style={styles.column}
    >
      <ScrollView
        ref={list}
        style={styles.column}
        contentContainerStyle={styles.scroll}
        onLayout={center}
        showsVerticalScrollIndicator={false}
        snapToInterval={rowHeight}
        decelerationRate="fast"
        nestedScrollEnabled
        importantForAccessibility="no-hide-descendants"
        onScrollEndDrag={(event) => {
          if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.05) {
            settled(event.nativeEvent.contentOffset.y);
          }
        }}
        onMomentumScrollEnd={(event) =>
          settled(event.nativeEvent.contentOffset.y)
        }
      >
        {Array.from({ length: count }, (_, index) =>
          String(index).padStart(2, "0"),
        ).map((part) => (
          <Pressable
            key={part}
            accessibilityElementsHidden
            importantForAccessibility="no"
            onPress={() => {
              if (part !== value) {
                void haptics.select();
                onChange(part);
              }
            }}
            style={styles.cell}
          >
            <AppText
              size={19}
              muted={value !== part}
              weight={value === part ? "medium" : "regular"}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {part}
            </AppText>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

export function ScheduleTimePicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  useI18n();
  const theme = useTheme();
  const resolved = theme.resolvedTheme ?? resolveTheme({ dark: Boolean(theme.dark) });
  const [hour = "09", minute = "00"] = value.split(":");
  return (
    <View style={styles.picker}>
      <View
        pointerEvents="none"
        style={[
          styles.selected,
          {
            backgroundColor: resolved.colors.sunken,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: resolved.colors.line,
            borderRadius: resolved.radius.md,
          },
        ]}
      />
      <TimeColumn
        value={hour}
        count={24}
        label={t("schedule.hour")}
        onChange={(part) => onChange(`${part}:${minute}`)}
      />
      <TimeColumn
        value={minute}
        count={60}
        label={t("schedule.minute")}
        onChange={(part) => onChange(`${hour}:${part}`)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  picker: {
    height: pickerHeight,
    flexDirection: "row",
    marginHorizontal: 18,
    marginBottom: 10,
  },
  column: { flex: 1 },
  scroll: { paddingVertical: (pickerHeight - rowHeight) / 2 },
  cell: { height: rowHeight, alignItems: "center", justifyContent: "center" },
  selected: {
    position: "absolute",
    top: (pickerHeight - rowHeight) / 2,
    left: 0,
    right: 0,
    height: rowHeight,
  },
});
