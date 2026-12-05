import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Platform, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { ChevronLeft, Pencil, Users, X } from "lucide-react-native";
import { KeyboardAvoidingView, useKeyboardContext, useKeyboardState } from "react-native-keyboard-controller";
import Reanimated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { BotGroupMessage, Message, WaitingInput } from "../../../shared/contracts";
import { EVERYONE_ID } from "../../../shared/botMessages";
import { api, botsApi } from "../lib/api";
import { t, useI18n } from "../lib/i18n";
import { errorForDisplay, type DisplayError } from "../lib/errors";
import { haptics } from "../lib/haptics";
import { useApp } from "../providers/AppProvider";
import { uiFont, useTokens } from "../ui/Primitives";
import { BlurScene, GlassSurface } from "../ui/GlassSurface";
import { Sheet } from "../ui/Sheet";
import { AppText, ErrorNotice, LoadingState } from "../components/ScreenChrome";
import { ChatMessages, type RunCard } from "../components/ChatMessages";
import { Composer, type ComposerSubmission } from "../components/Composer";
import { BotAvatar, GroupAvatar } from "../bots/BotAvatar";
import { BotRow, groupMembers } from "../bots/BotRows";
import { GroupSheet } from "../bots/GroupSheet";
import { patchBotDirectory, useBotDirectory } from "../bots/data";
import { firstLine } from "../bots/format";
import { BotHeaderPill } from "../bots/chat/BotChatHeader";
import { chipRadius, PillButton } from "../bots/chat/chrome";
import type { BotChatPresentation } from "../bots/chat/context";
import type { MentionRow } from "../bots/chat/MentionPicker";
import { WIDE_WINDOW } from "../bots/settingsPane";

const POLL_MS = 2500;

/** Group rows in the shared transcript shape: the reader's turns as user rows, each Bot's run as its reply. */
function groupTranscript(items: readonly BotGroupMessage[]): Message[] {
  return items.map((item) => item.bot_id ? {
    id: item.id,
    role: "assistant",
    content: item.body,
    created_at: item.created_at,
    run_id: item.run_id,
    run_status: item.status,
    sender_id: item.bot_id,
    attachments: item.attachments,
    has_process: Boolean(item.run_id),
    decisions: item.decisions,
  } : {
    id: item.id,
    role: "user",
    content: item.body,
    created_at: item.created_at,
    attachments: item.attachments,
  });
}

/**
 * Group chat on the shared chat skeleton (spec §5–§6): header pill with the group avatar, Rakazo
 * bubbles with sender avatar and name per run, long-press Reply, `@` picker in the composer.
 */
export function BotGroupScreen({ id }: { id: string }) {
  useI18n();
  const theme = useTokens();
  const { colors, radius } = theme;
  const { user } = useApp();
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();
  const wide = viewport.width >= WIDE_WINDOW;
  const directory = useBotDirectory(user?.id, 20_000);
  const group = directory.groups.find((item) => item.id === id);
  const members = useMemo(() => group ? groupMembers(group, directory.all) : [], [group, directory.all]);
  const [items, setItems] = useState<BotGroupMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const [reply, setReply] = useState<Message | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const editNext = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [composerHeight, setComposerHeight] = useState(120);
  const [bodyHeight, setBodyHeight] = useState(0);
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { reanimated: keyboard } = useKeyboardContext();
  const androidKeyboardPadding = useAnimatedStyle(() => ({ paddingBottom: Math.max(0, -keyboard.height.value) }));
  const owner = useRef(0);
  const reload = useCallback((signal?: AbortSignal) => botsApi.groupMessages(id, signal).then((next) => {
    if (signal?.aborted) return;
    setItems((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    setLoaded(true);
    setError("");
  }), [id]);
  useFocusEffect(useCallback(() => {
    const request = new AbortController();
    const load = () => void reload(request.signal).catch((reason) => {
      if (!request.signal.aborted) { setLoaded(true); setError(errorForDisplay(reason, "error.load")); }
    });
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { request.abort(); clearInterval(timer); };
  }, [reload]));
  useEffect(() => { if (!group && directory.loaded) void directory.refresh(); }, [group, directory.loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const messages = useMemo(() => groupTranscript(items), [items]);
  const runCards = useMemo<RunCard[]>(() => items.filter((item) => item.run_id && item.bot_id).map((item) => ({
    runId: item.run_id!, status: item.status, waiting: item.status === "waiting_user" ? item.waiting_input : undefined, updatedAt: item.created_at,
  })).filter((card) => card.waiting), [items]);
  const presentation = useMemo<BotChatPresentation>(() => ({
    kind: "group",
    group,
    bots: directory.all,
    mentionNames: members.map((member) => member.name),
    onOpenBot: (bot) => router.push(`/bots/${bot}` as never),
    onReply: (message) => { void haptics.select(); setReply(message); },
    processVisible: directory.processVisible,
  }), [group, directory.all, members, directory.processVisible]);
  function confirmDelete() {
    if (!group) return;
    void haptics.warning();
    Alert.alert(t("bot.deleteConfirm", { name: group.name }), t("bot.deleteGroupBody"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("bot.deleteGroup"), style: "destructive", onPress: () => {
        setDeleting(true);
        void botsApi.deleteGroup(group.id).then(() => {
          patchBotDirectory({ removeGroup: group.id });
          setMembersOpen(false);
          router.back();
        }).catch((reason) => setError(errorForDisplay(reason, "error.save"))).finally(() => setDeleting(false));
      } },
    ]);
  }
  const replyTo = reply ? members.find((member) => member.id === reply.sender_id) ?? directory.all.find((bot) => bot.id === reply.sender_id) : undefined;
  const mentions = useMemo<MentionRow[]>(() => members.map((member) => ({
    id: member.id, name: member.name, description: firstLine(member.description),
    leading: <BotAvatar bot={member} size={24} />,
  })), [members]);
  const everyone = useMemo<MentionRow>(() => ({
    id: EVERYONE_ID, name: t("bot.everyone"), description: t("bot.everyoneHint"),
    leading: <GroupAvatar members={members} size={24} />,
  }), [members]);
  const submit = useCallback(async ({ text }: ComposerSubmission) => {
    const epoch = ++owner.current;
    setError("");
    try {
      await botsApi.sendGroup(id, text, reply?.run_id);
      if (epoch === owner.current) setReply(null);
      void reload().catch(() => undefined);
      return true;
    } catch (reason) {
      setError(errorForDisplay(reason, "error.send"));
      throw reason;
    }
  }, [id, reply?.run_id, reload]);
  const resumeRun = useCallback(async (runId: string, answer: string, waiting: WaitingInput) => {
    await api.resumeRun(runId, answer, waiting.id);
    void reload().catch(() => undefined);
  }, [reload]);
  const composer = (
    <View style={[styles.composerArea, { maxHeight: bodyHeight || undefined }]} onLayout={(event) => {
      const height = Math.ceil(event.nativeEvent.layout.height);
      setComposerHeight((current) => current === height ? current : height);
    }}>
      <View style={{ paddingBottom: keyboardVisible ? 6 : Math.max(insets.bottom, 8) }}>
        <Composer
          draftKey={`group-${id}`}
          variant="group"
          botName={group?.name ?? ""}
          mentions={mentions}
          everyone={everyone}
          accessory={reply ? (
            <View style={[styles.replyRow, { paddingHorizontal: 12, paddingTop: 10 }]}>
              <View style={[styles.replyChip, { borderRadius: chipRadius(theme), borderColor: colors.line, backgroundColor: colors.sunken }]}>
                {replyTo ? <BotAvatar bot={replyTo} size={18} /> : null}
                <AppText size={theme.scaledType.xs} numberOfLines={1} style={{ color: colors.ink2, fontFamily: uiFont(theme), flexShrink: 1 }}>
                  {t("bot.replyingTo", { name: replyTo?.name ?? t("bot.anotherBot") })}</AppText>
                <Pressable accessibilityRole="button" accessibilityLabel={t("bot.cancelReply")} hitSlop={10}
                  onPress={() => { void haptics.tap(); setReply(null); }} style={styles.replyClose}>
                  <X size={13} strokeWidth={2.2} color={colors.muted} />
                </Pressable>
              </View>
            </View>
          ) : null}
          models={[]}
          modelId=""
          effort=""
          onModel={() => undefined}
          onEffort={() => undefined}
          computerEnabled={false}
          memoryEnabled={false}
          memoryGloballyEnabled
          memoryFixed
          onMemory={() => undefined}
          running={false}
          unavailable={!group}
          onStop={() => undefined}
          onSubmit={submit}
          availableHeight={bodyHeight ? Math.max(0, bodyHeight - 20) : undefined}
        />
      </View>
    </View>
  );
  const conversation = (
    <View style={{ flex: 1, minHeight: 0, paddingLeft: insets.left, paddingRight: insets.right }} onLayout={(event) => {
      const height = Math.round(event.nativeEvent.layout.height);
      setBodyHeight((current) => current === height ? current : height);
    }}>
      <BlurScene overlay={composer}>
        {!loaded ? <LoadingState /> : (
          <ChatMessages
            sessionKey={`group:${id}`}
            messages={messages}
            run={null}
            hasOlder={false}
            loadingOlder={false}
            loadOlder={async () => undefined}
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void reload().catch((reason) => setError(errorForDisplay(reason, "error.refresh"))).finally(() => setRefreshing(false));
            }}
            resume={async () => undefined}
            presentation={presentation}
            runCards={runCards}
            resumeRun={resumeRun}
            bottomInset={composerHeight + 20}
            empty={group ? (
              <View style={[styles.empty, { gap: theme.space["2"] }]}>
                <GroupAvatar members={members} size={72} />
                <AppText size={20} weight="semibold" style={{ color: colors.ink, textAlign: "center", marginTop: theme.space["2"], fontFamily: uiFont(theme, "semibold") }}>{group.name}</AppText>
                <AppText size={theme.scaledType.sm} style={{ color: colors.muted, textAlign: "center" }}>{members.map((member) => member.name).join(", ")}</AppText>
                <AppText size={theme.scaledType.sm} style={{ color: colors.muted, textAlign: "center", marginTop: theme.space["1"] }}>{t("bot.groupEmpty")}</AppText>
              </View>
            ) : null}
          />
        )}
      </BlurScene>
    </View>
  );
  const memberCount = t("bot.botCount", { count: members.length });
  return (
    <View style={[styles.root, { backgroundColor: colors.canvas }]}>
      <View style={[styles.header, { paddingTop: insets.top + 3, paddingLeft: insets.left + 12, paddingRight: insets.right + 12 }]}>
        <GlassSurface interactive style={[styles.headerButton, { borderRadius: radius.pill }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("common.back")} onPress={() => router.back()} style={styles.headerAction}>
            <ChevronLeft size={24} color={colors.ink} strokeWidth={1.8} />
          </Pressable>
        </GlassSurface>
        <BotHeaderPill members={members} name={group?.name ?? t("bot.groups")} subtitle={wide ? memberCount : undefined}
          label={t("bot.groupMembersTitle", { name: group?.name ?? "" })} selected={membersOpen}
          onPress={() => { void haptics.tap(); setMembersOpen(true); }} />
        <GlassSurface interactive style={[styles.headerButton, { borderRadius: radius.pill }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("bot.members")} onPress={() => { void haptics.tap(); setMembersOpen(true); }} style={styles.headerAction}>
            <Users size={20} color={colors.ink} strokeWidth={1.8} />
          </Pressable>
        </GlassSurface>
      </View>
      <ErrorNotice error={error || directory.error} retry={() => void reload().catch(() => undefined)} />
      {Platform.OS === "android" ? (
        <Reanimated.View style={[{ flex: 1 }, androidKeyboardPadding]}>{conversation}</Reanimated.View>
      ) : (
        <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1 }}>{conversation}</KeyboardAvoidingView>
      )}
      {!keyboardVisible && insets.bottom > 0 && (
        <View pointerEvents="none" style={[styles.bottomFill, { height: insets.bottom, backgroundColor: colors.canvas }]} />
      )}
      <Sheet visible={membersOpen} title={group?.name ?? t("bot.members")} onClose={() => setMembersOpen(false)} height="full"
        onDismissed={() => {
          // The edit sheet presents only once this one is gone (iOS refuses a second Modal mid-dismissal).
          if (!editNext.current) return;
          editNext.current = false;
          setEditing(true);
        }}>
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}>
          <View style={[styles.sheetHead, { gap: theme.space["2"], paddingVertical: theme.space["4"] }]}>
            <GroupAvatar members={members} size={72} />
            <AppText size={theme.scaledType.sm} style={{ color: colors.muted, fontFamily: uiFont(theme) }}>{memberCount}</AppText>
          </View>
          <AppText size={theme.scaledType.xs} weight="medium" style={{ color: colors.muted, paddingHorizontal: 20, paddingBottom: 6, fontFamily: uiFont(theme, "medium") }}>
            {t("bot.members")}</AppText>
          <View style={{ paddingHorizontal: 8 }}>
            {members.map((member) => (
              <BotRow key={member.id} bot={member} size={40} preview={firstLine(member.description)}
                onPress={() => { setMembersOpen(false); router.push(`/bots/${member.id}` as never); }} />
            ))}
          </View>
          <View style={{ paddingHorizontal: 20, paddingTop: theme.space["4"], flexDirection: "row" }}>
            <PillButton tone="secondary" label={t("bot.editGroup")} icon={<Pencil size={14} strokeWidth={2} color={colors.ink} />}
              onPress={() => { editNext.current = true; setMembersOpen(false); }} />
          </View>
          {group ? (
            <View style={{ paddingHorizontal: 20, paddingTop: theme.space["6"], alignItems: "flex-start" }}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("bot.deleteGroup")} disabled={deleting} onPress={confirmDelete}
                hitSlop={8} style={({ pressed }) => ({ opacity: pressed || deleting ? 0.5 : 1, paddingVertical: 6 })}>
                <AppText size={theme.scaledType.ui} style={{ color: colors.danger, fontFamily: uiFont(theme) }}>{t("bot.deleteGroup")}</AppText>
              </Pressable>
            </View>
          ) : null}
        </ScrollView>
      </Sheet>
      <GroupSheet visible={editing} group={group} bots={directory.bots} onClose={() => setEditing(false)} onSaved={(saved) => {
        patchBotDirectory({ group: saved });
        setEditing(false);
      }} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", paddingBottom: 8, gap: 10 },
  headerButton: { width: 44, height: 44 },
  headerAction: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  composerArea: { position: "absolute", bottom: 0, left: 0, right: 0, paddingTop: 6 },
  bottomFill: { position: "absolute", left: 0, right: 0, bottom: 0 },
  replyRow: { flexDirection: "row" },
  replyChip: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 8, minHeight: 30, maxWidth: "100%" },
  replyClose: { width: 30, height: 30, alignItems: "center", justifyContent: "center" },
  empty: { alignItems: "center", paddingHorizontal: 32, paddingTop: 48, width: "100%", maxWidth: 520, alignSelf: "center" },
  sheetHead: { alignItems: "center" },
});
