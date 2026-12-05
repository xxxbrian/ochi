/*
 * Inset grouped settings for the Bot panel: section label, card with inset separators, rows, segmented control,
 * select chips and the panel's own bar.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0):
 * apps/mobile/components/settings/settings-group.tsx. See THIRD_PARTY_NOTICES.md.
 * Changes: Ochi tokens per look (Quiet raised cards, Mono hairline rings), lucide icons, Ochi switches.
 */
import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Switch, View, type StyleProp, type ViewStyle } from "react-native";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X, type LucideIcon } from "lucide-react-native";
import { t } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { switchPalette, uiFont, useTokens } from "../../ui/Primitives";
import { IconButton } from "../../ui/IconButton";
import { MenuTrigger } from "../../ui/MenuTrigger";
import type { MenuItem } from "../../ui/AnchoredMenu";
import { AppText } from "../../components/ScreenChrome";

/** Card radius per look: Quiet keeps Rakazo's soft 16, Mono its small panel radius. */
function cardRadius(theme: ReturnType<typeof useTokens>) {
  return theme.flags.monoUi ? theme.radius.panel : theme.radius.panel + 2;
}

export function InsetSection({ label, footer, right, children, style }: {
  label?: string;
  footer?: string;
  /** Small trailing node beside the label ("Asia/Shanghai", a disclosure). */
  right?: ReactNode;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTokens();
  return (
    <View style={[{ gap: theme.space["2"] - 1 }, style]}>
      {label ? (
        <View style={[styles.labelRow, { paddingHorizontal: theme.space["4"], gap: theme.space["2"] }]}>
          <AppText accessibilityRole="header" size={theme.type.sm} weight="medium" numberOfLines={1}
            style={{ color: theme.colors.muted, flexShrink: 1 }}>
            {label}
          </AppText>
          {right}
        </View>
      ) : null}
      {children}
      {footer ? (
        <AppText size={theme.type.sm} style={{ color: theme.colors.muted, paddingHorizontal: theme.space["4"] }}>{footer}</AppText>
      ) : null}
    </View>
  );
}

/** One grouped card; rows are separated by hairlines inset from the leading edge. */
export function InsetCard({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const theme = useTokens();
  const rows = Children.toArray(children).filter(isValidElement);
  if (!rows.length) return null;
  const mono = theme.flags.monoUi;
  return (
    <View style={[{
      borderRadius: cardRadius(theme),
      borderCurve: "continuous",
      overflow: "hidden",
      backgroundColor: mono ? "transparent" : theme.colors.raised,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: mono ? theme.colors.lineStrong : theme.colors.line,
    }, style]}>
      {rows.map((row, index) => (
        <Fragment key={row.key ?? index}>
          {index > 0 ? <View style={{ height: StyleSheet.hairlineWidth * 2, marginStart: theme.space["4"], backgroundColor: theme.colors.line }} /> : null}
          {row}
        </Fragment>
      ))}
    </View>
  );
}

export type InsetRowProps = {
  title: string;
  /** Muted second line under the title. */
  detail?: string;
  detailLines?: number;
  /** Muted trailing value before the chevron. */
  value?: string;
  icon?: LucideIcon;
  leading?: ReactNode;
  trailing?: ReactNode;
  chevron?: boolean;
  destructive?: boolean;
  tinted?: boolean;
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  titleLines?: number;
};

export function InsetRow({
  title, detail, detailLines = 2, value, icon: Icon, leading, trailing, chevron, destructive, tinted, onPress, disabled,
  accessibilityLabel, titleLines = 2,
}: InsetRowProps) {
  const theme = useTokens();
  const { colors } = theme;
  const color = destructive ? colors.danger : tinted ? colors.accent : colors.ink;
  const content = (
    <>
      {leading ?? (Icon ? <Icon size={19} strokeWidth={1.8} color={destructive ? colors.danger : colors.muted} /> : null)}
      <View style={styles.titleColumn}>
        <AppText numberOfLines={titleLines} size={theme.type.prose} style={{ color }}>{title}</AppText>
        {detail ? <AppText numberOfLines={detailLines} size={theme.type.sm} style={{ color: colors.muted }}>{detail}</AppText> : null}
      </View>
      {value ? (
        <AppText numberOfLines={1} size={theme.type.prose} style={{ color: colors.muted, maxWidth: "50%", flexShrink: 1 }}>{value}</AppText>
      ) : null}
      {trailing}
      {chevron ? <ChevronRight size={17} strokeWidth={2} color={colors.subtle} /> : null}
    </>
  );
  const frame = [styles.row, {
    minHeight: Math.max(48, theme.scaledControl.rowLg + 12),
    paddingHorizontal: theme.space["4"],
    paddingVertical: theme.space["3"] - 1,
    gap: theme.space["3"],
  }];
  if (!onPress) return <View style={frame} accessibilityLabel={accessibilityLabel}>{content}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? [title, value].filter(Boolean).join(", ")}
      accessibilityHint={detail} accessibilityState={{ disabled: Boolean(disabled) }} disabled={disabled}
      onPress={onPress} android_ripple={{ color: colors.active }}
      style={({ pressed }) => [frame, disabled && { opacity: 0.45 }, pressed && Platform.OS !== "android" && { backgroundColor: colors.hover }]}>
      {content}
    </Pressable>
  );
}

export function InsetSwitch({ value, onChange, label, disabled }: {
  value: boolean;
  onChange: (value: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  const theme = useTokens();
  return (
    <Switch accessibilityLabel={label} value={value} disabled={disabled} {...switchPalette(theme, value)}
      onValueChange={(next) => { void haptics.select(); onChange(next); }} />
  );
}

/** A trailing select ("Medium ▾", "Every day ▾") that opens the platform menu. */
export function SelectChip({ label, value, items, accessibilityLabel, disabled }: {
  label: string;
  value?: string;
  items: MenuItem[];
  accessibilityLabel?: string;
  disabled?: boolean;
}) {
  const theme = useTokens();
  const chip = (
    <View style={[styles.chip, {
      minHeight: theme.scaledControl.compact + 2,
      paddingStart: theme.space["3"],
      paddingEnd: theme.space["2"] + 2,
      gap: theme.space["1"] + 2,
      borderRadius: theme.flags.monoUi ? theme.radius.sm : theme.radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.lineStrong,
      backgroundColor: theme.flags.monoUi ? "transparent" : theme.colors.hover,
      opacity: disabled ? 0.45 : 1,
    }]}>
      <AppText numberOfLines={1} size={theme.type.ui + 1} style={{ color: theme.colors.ink, flexShrink: 1 }}>{value ?? label}</AppText>
      <ChevronDown size={14} strokeWidth={2} color={theme.colors.muted} />
    </View>
  );
  if (disabled) return chip;
  return <MenuTrigger items={items} label={accessibilityLabel ?? `${label}, ${value ?? ""}`}>{chip}</MenuTrigger>;
}

/** A chip that toggles inline content (the time wheel) instead of a menu. */
export function ToggleChip({ value, open, onPress, label }: { value: string; open: boolean; onPress: () => void; label: string }) {
  const theme = useTokens();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}, ${value}`} accessibilityState={{ expanded: open }} onPress={onPress}
      style={({ pressed }) => [styles.chip, {
        minHeight: theme.scaledControl.compact + 2,
        paddingStart: theme.space["3"],
        paddingEnd: theme.space["2"] + 2,
        gap: theme.space["1"] + 2,
        borderRadius: theme.flags.monoUi ? theme.radius.sm : theme.radius.pill,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: open ? theme.colors.ink2 : theme.colors.lineStrong,
        backgroundColor: pressed ? theme.colors.active : theme.flags.monoUi ? "transparent" : theme.colors.hover,
      }]}>
      <AppText size={theme.type.ui + 1} style={{ color: theme.colors.ink, fontVariant: ["tabular-nums"] }}>{value}</AppText>
      {open ? <ChevronUp size={14} strokeWidth={2} color={theme.colors.ink2} /> : <ChevronDown size={14} strokeWidth={2} color={theme.colors.muted} />}
    </Pressable>
  );
}

/** Two or three equal options in one track (Deliver: Post in chat / Run in background). */
export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  const theme = useTokens();
  const mono = theme.flags.monoUi;
  const outer = mono ? theme.radius.md : theme.radius.lg;
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={[styles.segmented, {
      padding: 3,
      borderRadius: outer,
      backgroundColor: mono ? "transparent" : theme.colors.hover,
      borderWidth: mono ? StyleSheet.hairlineWidth : 0,
      borderColor: theme.colors.lineStrong,
    }]}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable key={option.value} accessibilityRole="radio" accessibilityState={{ checked: selected }} accessibilityLabel={option.label}
            onPress={() => { if (!selected) { void haptics.select(); onChange(option.value); } }}
            style={[styles.segment, {
              minHeight: theme.scaledControl.normal,
              borderRadius: outer - 3,
              backgroundColor: selected ? (mono ? theme.colors.ink : theme.colors.raised) : "transparent",
              borderWidth: selected && !mono ? StyleSheet.hairlineWidth : 0,
              borderColor: theme.colors.line,
            }]}>
            <AppText numberOfLines={1} size={theme.type.ui + 0.5} weight={selected ? "medium" : "regular"}
              style={{ color: selected ? (mono ? theme.colors.canvas : theme.colors.ink) : theme.colors.muted }}>
              {option.label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Small secondary pill button ("Run now", "Open Computer", "Edit profile"). */
export function PillButton({ label, icon: Icon, onPress, disabled, busy, primary }: {
  label: string;
  icon?: LucideIcon;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  primary?: boolean;
}) {
  const theme = useTokens();
  const mono = theme.flags.monoUi;
  const ink = primary ? theme.colors.canvas : theme.colors.ink;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: Boolean(disabled || busy), busy: Boolean(busy) }}
      disabled={disabled || busy} onPress={onPress} hitSlop={4}
      style={({ pressed }) => [styles.pill, {
        minHeight: theme.scaledControl.normal,
        paddingHorizontal: theme.space["4"] - 2,
        gap: theme.space["2"] - 2,
        borderRadius: mono ? theme.radius.md : theme.radius.pill,
        backgroundColor: primary ? theme.colors.ink : mono ? "transparent" : theme.colors.hover,
        borderWidth: primary ? 0 : StyleSheet.hairlineWidth,
        borderColor: theme.colors.lineStrong,
        opacity: disabled || busy ? 0.5 : pressed ? 0.7 : 1,
      }]}>
      {Icon ? <Icon size={15} strokeWidth={1.9} color={ink} /> : null}
      <AppText numberOfLines={1} size={theme.type.ui + 0.5} weight="medium" style={{ color: ink }}>{label}</AppText>
    </Pressable>
  );
}

/**
 * The panel's own bar: back chevron on sub-pages, a centered title, and close in the side pane. The title can
 * fade in once the header identity scrolls away (`titleVisible`).
 */
export function PanelBar({ title, onBack, onClose, right, topInset = 0, titleVisible = true, divider = false }: {
  title?: string;
  onBack?: () => void;
  onClose?: () => void;
  right?: ReactNode;
  topInset?: number;
  titleVisible?: boolean;
  /** Hairline under the bar once content scrolls beneath it. */
  divider?: boolean;
}) {
  const theme = useTokens();
  return (
    <View style={[styles.bar, {
      paddingTop: topInset + 4, paddingBottom: 4, paddingHorizontal: theme.space["3"], minHeight: topInset + 52,
      borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: divider ? theme.colors.line : "transparent",
    }]}>
      <View style={styles.barSide}>
        {onBack ? <IconButton icon={ChevronLeft} label={t("common.back")} variant="glass" size={38} iconSize={20} onPress={onBack} /> : null}
      </View>
      <AppText numberOfLines={1} size={theme.type.ui + 3} weight="semibold"
        style={[styles.barTitle, { opacity: titleVisible ? 1 : 0, fontFamily: uiFont(theme, "semibold") }]}
        accessibilityRole="header" accessibilityElementsHidden={!titleVisible}>
        {title ?? ""}
      </AppText>
      <View style={[styles.barSide, styles.barEnd]}>
        {right}
        {onClose ? <IconButton icon={X} label={t("common.close")} variant="glass" size={38} iconSize={19} onPress={onClose} /> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  labelRow: { flexDirection: "row", alignItems: "center" },
  row: { flexDirection: "row", alignItems: "center" },
  titleColumn: { flex: 1, minWidth: 0, gap: 2 },
  chip: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", flexShrink: 1 },
  segmented: { flexDirection: "row", gap: 3 },
  segment: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  pill: { flexDirection: "row", alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  bar: { flexDirection: "row", alignItems: "center" },
  barSide: { width: 92, minHeight: 40, flexDirection: "row", alignItems: "center", gap: 8 },
  barEnd: { justifyContent: "flex-end" },
  barTitle: { flex: 1, textAlign: "center" },
});
