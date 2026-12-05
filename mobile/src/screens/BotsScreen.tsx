/*
 * Bot directory.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0): the inbox list and its
 * archived section. See THIRD_PARTY_NOTICES.md.
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Archive, ChevronDown, ChevronRight, MessageSquare, Plus, Settings, Trash2, Users } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { botsApi } from "../lib/api";
import { errorForDisplay, type DisplayError } from "../lib/errors";
import { haptics } from "../lib/haptics";
import { t, useI18n } from "../lib/i18n";
import { useApp } from "../providers/AppProvider";
import { IconButton } from "../ui/IconButton";
import { toast, uiFont, useTokens } from "../ui/Primitives";
import { AppText, Button, ErrorNotice, LoadingState, PageHeader } from "../components/ScreenChrome";
import { BotAvatar } from "../bots/BotAvatar";
import { BotRow, GroupRow, groupMembers } from "../bots/BotRows";
import { BotProfileSheet } from "../bots/BotProfileSheet";
import { GroupSheet } from "../bots/GroupSheet";
import { activityTime, patchBotDirectory, saveBotProfile, useBotDirectory, type BotListing, type GroupListing } from "../bots/data";
import { firstLine } from "../bots/format";
import { requestBotSettingsPane, WIDE_WINDOW } from "../bots/settingsPane";

export function BotsScreen() {
  useI18n();
  const theme = useTokens();
  const { colors, space, radius } = theme;
  const insets = useSafeAreaInsets();
  const { user } = useApp();
  const directory = useBotDirectory(user?.id, 15_000);
  const [creating, setCreating] = useState(false);
  const [grouping, setGrouping] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<DisplayError>("");
  const { width } = useWindowDimensions();
  // Wide windows show settings as a pane beside the Bot's chat (spec §4); compact windows push the page.
  function openSettings(botId: string) {
    if (width < WIDE_WINDOW) {
      router.push(`/bots/${botId}/settings` as never);
      return;
    }
    router.push(`/bots/${botId}` as never);
    requestBotSettingsPane(botId);
  }
  const [now, setNow] = useState(Date.now);
  useFocusEffect(useCallback(() => {
    setNow(Date.now());
    void directory.refresh();
  }, [directory.refresh]));
  useEffect(() => { if (!directory.archived.length) setShowArchived(false); }, [directory.archived.length]);
  const bots = [...directory.bots].sort((a, b) => activityTime(b) - activityTime(a) || a.name.localeCompare(b.name));
  const groups = [...directory.groups].sort((a, b) => activityTime(b) - activityTime(a));
  async function setArchived(bot: BotListing, archived: boolean) {
    if (busy) return;
    setBusy(bot.id);
    setError("");
    try {
      const saved = await saveBotProfile({ ...bot, archived });
      patchBotDirectory({ bot: saved });
      void haptics.success();
      toast(t(archived ? "bot.archived" : "bot.restore"), { icon: "check" });
      void directory.refresh();
    } catch (reason) {
      setError(errorForDisplay(reason, "error.save"));
    } finally {
      setBusy("");
    }
  }
  function archive(bot: BotListing) {
    Alert.alert(t("bot.archiveConfirm", { name: bot.name }), t("bot.archiveBody"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("bot.archive"), style: "destructive", onPress: () => void setArchived(bot, true) },
    ]);
  }
  function removeGroup(group: GroupListing) {
    Alert.alert(t("bot.deleteConfirm", { name: group.name }), undefined, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("common.delete"), style: "destructive", onPress: () => {
        void botsApi.deleteGroup(group.id).then(() => {
          patchBotDirectory({ removeGroup: group.id });
          void haptics.success();
        }).catch((reason) => setError(errorForDisplay(reason, "error.delete")));
      } },
    ]);
  }
  const empty = directory.loaded && !directory.all.length && !groups.length;
  const header = (
    <PageHeader title={t("bot.title")} right={
      <IconButton icon={Plus} label={t("bot.new")} variant="glass" size={40} iconSize={20} onPress={() => setCreating(true)} />
    } />
  );
  const section = (label: string, action?: { label: string; onPress: () => void; disabled?: boolean }) => (
    <View style={[styles.section, { paddingHorizontal: space["2"] + 2, marginTop: space["5"], marginBottom: space["1"] }]}>
      <AppText size={theme.type.sm} accessibilityRole="header"
        style={{ color: colors.muted, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
      {action ? (
        <Pressable accessibilityRole="button" accessibilityLabel={action.label} disabled={action.disabled} hitSlop={8}
          onPress={action.onPress} style={({ pressed }) => [styles.sectionAction, { opacity: action.disabled ? 0.4 : pressed ? 0.6 : 1 }]}>
          <Plus size={15} color={colors.ink2} strokeWidth={2} />
          <AppText size={theme.type.sm} style={{ color: colors.ink2, fontFamily: uiFont(theme, "medium") }}>{action.label}</AppText>
        </Pressable>
      ) : null}
    </View>
  );
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      {header}
      {!directory.loaded ? <LoadingState /> : empty ? (
        <EmptyDirectory onCreate={() => setCreating(true)} />
      ) : (
        <ScrollView
          refreshControl={<RefreshControl refreshing={pulling} tintColor={colors.muted} onRefresh={() => {
            setPulling(true);
            void directory.refresh().finally(() => setPulling(false));
          }} />}
          contentContainerStyle={[styles.content, {
            paddingLeft: insets.left + space["3"], paddingRight: insets.right + space["3"], paddingBottom: insets.bottom + space["8"],
          }]}>
          <ErrorNotice error={error || directory.error} />
          {bots.map((bot) => (
            <BotRow key={bot.id} bot={bot} size={44} now={now}
              preview={firstLine(bot.description) || undefined}
              onPress={() => router.push(`/bots/${bot.id}` as never)}
              menu={[
                { key: "open", title: t("bot.chat"), icon: MessageSquare, onPress: () => router.push(`/bots/${bot.id}` as never) },
                { key: "settings", title: t("bot.settings"), icon: Settings, onPress: () => openSettings(bot.id) },
                { key: "archive", title: t("bot.archive"), icon: Archive, danger: true, separatorBefore: true, onPress: () => archive(bot) },
              ]} />
          ))}
          {section(t("bot.groups"), { label: t("bot.newGroup"), onPress: () => setGrouping(true), disabled: bots.length < 2 })}
          {groups.length ? groups.map((group) => (
            <GroupRow key={group.id} group={group} members={groupMembers(group, directory.all)} size={44} now={now}
              onPress={() => router.push(`/bots/groups/${group.id}` as never)}
              menu={[
                { key: "open", title: t("bot.chat"), icon: MessageSquare, onPress: () => router.push(`/bots/groups/${group.id}` as never) },
                { key: "delete", title: t("bot.deleteGroup"), icon: Trash2, danger: true, separatorBefore: true, onPress: () => removeGroup(group) },
              ]} />
          )) : (
            <View style={[styles.note, { paddingHorizontal: space["2"] + 2, gap: space["2"] }]}>
              <Users size={16} color={colors.subtle} />
              <AppText muted size={theme.type.sm} style={{ flex: 1 }}>{t(bots.length < 2 ? "bot.needTwoBots" : "bot.groupEmpty")}</AppText>
            </View>
          )}
          {directory.archived.length ? (
            <>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: showArchived }}
                onPress={() => setShowArchived((open) => !open)}
                style={[styles.section, { paddingHorizontal: space["2"] + 2, marginTop: space["6"], minHeight: 36, justifyContent: "flex-start", gap: space["1"] }]}>
                {showArchived ? <ChevronDown size={15} color={colors.muted} /> : <ChevronRight size={15} color={colors.muted} />}
                <AppText size={theme.type.sm} style={{ color: colors.muted, fontFamily: uiFont(theme, "medium") }}>
                  {t("bot.archivedSection")} · {directory.archived.length}
                </AppText>
              </Pressable>
              {showArchived ? directory.archived.map((bot) => (
                <View key={bot.id} style={[styles.archived, { gap: space["3"], paddingHorizontal: space["2"] + 2, minHeight: 60, borderRadius: radius.md }]}>
                  <View style={{ opacity: 0.55 }}><BotAvatar bot={bot} size={36} /></View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <AppText numberOfLines={1} size={theme.type.ui + 1} weight="medium" style={{ color: colors.ink2 }}>{bot.name}</AppText>
                    {bot.description ? <AppText numberOfLines={1} muted size={theme.type.sm}>{firstLine(bot.description)}</AppText> : null}
                  </View>
                  <Button secondary busy={busy === bot.id} onPress={() => void setArchived(bot, false)} style={styles.restore}>
                    {t("bot.restoreAction")}
                  </Button>
                </View>
              )) : null}
            </>
          ) : null}
        </ScrollView>
      )}
      <BotProfileSheet visible={creating} onClose={() => setCreating(false)} onSaved={(bot) => {
        setCreating(false);
        router.push({ pathname: "/bots/[botId]", params: { botId: bot.id, focus: "1" } } as never);
      }} />
      <GroupSheet visible={grouping} bots={bots} onClose={() => setGrouping(false)} onSaved={(group) => {
        setGrouping(false);
        router.push(`/bots/groups/${group.id}` as never);
      }} />
    </View>
  );
}

function EmptyDirectory({ onCreate }: { onCreate: () => void }) {
  const theme = useTokens();
  const { space } = theme;
  return (
    <View style={[styles.empty, { gap: space["4"], padding: space["6"] }]}>
      <View style={styles.cluster} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={[styles.clusterItem, { left: 0, top: 22 }]}><BotAvatar choice={{ shape: "puff", color: "orange" }} size={56} /></View>
        <View style={[styles.clusterItem, { left: 46, top: 0 }]}><BotAvatar choice={{ shape: "drop", color: "blue" }} size={64} life="live" /></View>
        <View style={[styles.clusterItem, { left: 100, top: 26 }]}><BotAvatar choice={{ shape: "cloud", color: "green" }} size={52} /></View>
      </View>
      <View style={{ alignItems: "center", gap: space["1"] }}>
        <AppText size={Math.round(theme.type.prose * 1.25)} weight="semibold" style={{ textAlign: "center" }}>{t("bot.emptyTitle")}</AppText>
        <AppText muted size={theme.type.ui} style={{ textAlign: "center" }}>{t("bot.emptyBody")}</AppText>
      </View>
      <Button onPress={onCreate} style={{ minWidth: 160 }}>{t("bot.new")}</Button>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { width: "100%", maxWidth: 760, alignSelf: "center", paddingTop: 4 },
  section: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 32 },
  sectionAction: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32 },
  note: { flexDirection: "row", alignItems: "center", minHeight: 44 },
  archived: { flexDirection: "row", alignItems: "center" },
  restore: { minHeight: 36, paddingVertical: 6, paddingHorizontal: 14 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center" },
  cluster: { width: 152, height: 86 },
  clusterItem: { position: "absolute" },
});
