/*
 * Chat-list rows for Bots and groups.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0):
 * apps/mobile/components/inbox/inbox-rows.tsx. See THIRD_PARTY_NOTICES.md.
 * Changes: Ochi tokens and run states, one-line names that never break inside a word.
 */
import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { t, useI18n } from "../lib/i18n";
import { SessionWave, uiFont, useTokens } from "../ui/Primitives";
import { LongPressMenu } from "../ui/LongPressMenu";
import type { MenuItem } from "../ui/AnchoredMenu";
import { AppText } from "../components/ScreenChrome";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import type { BotListing, GroupListing, WaitingKind } from "./data";
import { firstLine, listTime } from "./format";

/** Strips the Markdown marks a one-line preview cannot render. */
export function plainPreview(value: string | undefined) {
  return (value ?? "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function waitingPreview(kind?: WaitingKind) {
  if (kind === "approval") return t("bot.needsApproval");
  if (kind === "question") return t("bot.waitingAnswer");
  if (kind === "computer_permission") return t("bot.needsComputer");
  if (kind === "uncertain") return t("bot.checkAction");
  return t("bot.needsAttention");
}

export function isWorking(status?: string) {
  return status === "running" || status === "queued" || status === "waiting_resource" || status === "cancelling";
}

type RowProps = {
  avatar: ReactNode;
  name: string;
  time?: string;
  preview: string;
  working?: boolean;
  waiting?: string;
  selected?: boolean;
  onPress: () => void;
  menu?: MenuItem[];
  /** Avatar size; the row height follows it. */
  size: number;
  trailing?: ReactNode;
};

export const ConversationRow = memo(function ConversationRow({
  avatar, name, time, preview, working, waiting, selected, onPress, menu, size, trailing,
}: RowProps) {
  useI18n();
  const theme = useTokens();
  const { colors, radius } = theme;
  const second = working ? (
    <View style={styles.status}>
      <SessionWave color={colors.muted} />
      <AppText numberOfLines={1} size={theme.type.sm} style={{ color: colors.muted, flexShrink: 1 }}>{t("bot.working")}</AppText>
    </View>
  ) : (
    <AppText numberOfLines={1} size={theme.type.sm}
      style={waiting ? { color: colors.ink2, fontFamily: uiFont(theme, "medium") } : { color: colors.muted }}>
      {waiting || preview}
    </AppText>
  );
  const body = (
    <View style={[styles.row, {
      gap: theme.space["3"],
      paddingHorizontal: theme.space["2"] + 2,
      paddingVertical: size >= 44 ? theme.space["3"] - 2 : theme.space["2"],
      minHeight: size + (size >= 44 ? 20 : 16),
      borderRadius: radius.md,
      backgroundColor: selected ? colors.hover : undefined,
    }]}>
      {avatar}
      <View style={styles.text}>
        <View style={styles.top}>
          <AppText numberOfLines={1} ellipsizeMode="tail" textBreakStrategy="simple" size={theme.type.ui + 1}
            weight="medium" style={styles.name}>
            {name}
          </AppText>
          {time ? (
            <AppText numberOfLines={1} size={theme.type.xs}
              style={{ color: colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums"] }}>
              {time}
            </AppText>
          ) : null}
        </View>
        {second}
      </View>
      {trailing}
    </View>
  );
  const label = [name, working ? t("bot.working") : waiting || preview, time].filter(Boolean).join(", ");
  if (menu?.length) {
    return (
      <LongPressMenu label={label} items={menu} onPress={onPress} selected={selected} previewRadius={radius.md}
        preview={<View style={{ backgroundColor: colors.raised, borderRadius: radius.md }}>{body}</View>}
        style={styles.trigger}>
        {body}
      </LongPressMenu>
    );
  }
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: Boolean(selected) }}
      onPress={onPress} style={({ pressed }) => [styles.trigger, pressed && { opacity: 0.6 }]}>
      {body}
    </Pressable>
  );
});

export function BotRow({ bot, size, selected, onPress, menu, now, preview, trailing }: {
  bot: BotListing;
  size: number;
  selected?: boolean;
  onPress: () => void;
  menu?: MenuItem[];
  now?: number;
  /** Overrides the activity preview (the directory shows responsibilities). */
  preview?: string;
  trailing?: ReactNode;
}) {
  const theme = useTokens();
  const page = selected ? theme.colors.hover : undefined;
  return (
    <ConversationRow
      size={size}
      avatar={<BotAvatar bot={bot} size={size} waiting={bot.waiting} page={page} />}
      name={bot.name}
      time={listTime(bot.last_activity_at, now)}
      preview={preview ?? (plainPreview(bot.excerpt) || firstLine(bot.description))}
      working={!bot.waiting && isWorking(bot.run_status)}
      waiting={bot.waiting ? waitingPreview(bot.waiting_kind) : undefined}
      selected={selected}
      onPress={onPress}
      menu={menu}
      trailing={trailing}
    />
  );
}

export function GroupRow({ group, members, size, selected, onPress, menu, now }: {
  group: GroupListing;
  members: readonly BotListing[];
  size: number;
  selected?: boolean;
  onPress: () => void;
  menu?: MenuItem[];
  now?: number;
}) {
  const excerpt = plainPreview(group.excerpt);
  return (
    <ConversationRow
      size={size}
      avatar={<GroupAvatar members={members} size={size} />}
      name={group.name}
      time={listTime(group.last_activity_at, now)}
      preview={excerpt ? (group.excerpt_bot_name ? `${group.excerpt_bot_name}: ${excerpt}` : excerpt)
        : members.map((member) => member.name).join(", ")}
      working={!group.waiting && isWorking(group.run_status)}
      waiting={group.waiting ? waitingPreview(group.waiting_kind) : undefined}
      selected={selected}
      onPress={onPress}
      menu={menu}
    />
  );
}

/** Member bots for a group, in the group's order, skipping archived or unknown ids. */
export function groupMembers(group: { members: readonly string[] }, bots: readonly BotListing[]) {
  return group.members.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is BotListing => Boolean(bot));
}

const styles = StyleSheet.create({
  trigger: { width: "100%" },
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 1 },
  top: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  name: { flex: 1, minWidth: 0 },
  status: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 18 },
});
