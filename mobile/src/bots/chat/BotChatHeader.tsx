import { memo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { t, useI18n } from "../../lib/i18n";
import { uiFont, useTokens } from "../../ui/Primitives";
import { GlassSurface } from "../../ui/GlassSurface";
import { AppText } from "../../components/ScreenChrome";
import { BotAvatar, GroupAvatar, type BotLike } from "../BotAvatar";
import { chipRadius } from "./chrome";

/**
 * Centered chat-header pill (Rakazo): avatar 20 with life + name. A button: on wide layouts it toggles
 * the Bot settings pane, on compact ones it pushes settings. Group pills carry the group avatar and,
 * when `subtitle` is given (wide), the member count inside the pill.
 */
export const BotHeaderPill = memo(function BotHeaderPill({ bot, members, name, subtitle, busy, waiting, selected, onPress, label, status, statusTone = "muted" }: {
  bot?: BotLike;
  members?: readonly BotLike[];
  name: string;
  subtitle?: string;
  busy?: boolean;
  waiting?: boolean;
  selected?: boolean;
  onPress: () => void;
  label: string;
  status?: string;
  statusTone?: "muted" | "danger";
}) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const radius = chipRadius(theme);
  return (
    <View style={styles.center}>
      <GlassSurface interactive style={[styles.pill, { borderRadius: radius }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: selected }}
          onPress={onPress}
          hitSlop={{ top: 4, bottom: 4 }}
          style={({ pressed }) => [styles.pillBody, {
            borderRadius: radius,
            backgroundColor: selected ? colors.active : pressed ? colors.hover : undefined,
          }]}
        >
          {members ? <GroupAvatar members={members} size={22} /> : bot ? <BotAvatar bot={bot} size={22} life="live" busy={busy} waiting={waiting} /> : null}
          <AppText size={15} weight="medium" numberOfLines={1} style={{ color: colors.ink, fontFamily: uiFont(theme, "medium"), flexShrink: 1 }}>{name}</AppText>
          {subtitle ? <AppText size={theme.scaledType.xs} numberOfLines={1} style={{ color: colors.muted, fontFamily: uiFont(theme) }}>{subtitle}</AppText> : null}
        </Pressable>
      </GlassSurface>
      <View accessibilityLiveRegion="polite" style={styles.status}>
        {status ? (
          <AppText size={11} numberOfLines={1} style={{ color: statusTone === "danger" ? colors.danger : colors.muted, fontFamily: uiFont(theme) }}>{status}</AppText>
        ) : null}
      </View>
    </View>
  );
});

/** Bot empty chat: avatar 72, name, responsibilities, and where the messages stay. */
export const BotEmptyChat = memo(function BotEmptyChat({ bot, description }: { bot: BotLike & { name: string }; description?: string }) {
  useI18n();
  const theme = useTokens();
  const line = (description ?? "").trim();
  return (
    <View style={[styles.empty, { gap: theme.space["2"], paddingTop: 48 }]}>
      <BotAvatar bot={bot} size={72} life="live" />
      <AppText size={20} weight="semibold" numberOfLines={2} style={{ color: theme.colors.ink, textAlign: "center", marginTop: theme.space["2"], fontFamily: uiFont(theme, "semibold") }}>{bot.name}</AppText>
      {line ? <AppText size={theme.scaledType.prose} numberOfLines={3} style={{ color: theme.colors.ink2, textAlign: "center" }}>{line}</AppText> : null}
      <AppText size={theme.scaledType.sm} style={{ color: theme.colors.muted, textAlign: "center", marginTop: theme.space["1"] }}>{t("bot.emptyChat", { name: bot.name })}</AppText>
    </View>
  );
});

const styles = StyleSheet.create({
  center: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center" },
  pill: { maxWidth: "100%", minHeight: 40 },
  pillBody: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40, paddingLeft: 10, paddingRight: 14 },
  status: { minHeight: 0, marginTop: 2 },
  empty: { alignItems: "center", paddingHorizontal: 32, width: "100%", maxWidth: 520, alignSelf: "center" },
});
