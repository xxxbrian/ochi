import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Alert, AppState, Pressable, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import Animated, { SlideInRight, SlideOutRight } from "react-native-reanimated";
import { router, useFocusEffect } from "expo-router";
import { Archive, ArchiveRestore, Brain, Clock, FolderOpen, Monitor, Pencil, Plus } from "lucide-react-native";
import type { BotAccess, BotMemory, BotRoutine, ComputerState } from "../../../../shared/contracts";
import type { Plugin } from "../../lib/types";
import { api, botsApi, request } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { errorForDisplay, errorText, type DisplayError } from "../../lib/errors";
import { useApp } from "../../providers/AppProvider";
import { SkelRows, toast, useTokens } from "../../ui/Primitives";
import { AppText, ErrorNotice } from "../../components/ScreenChrome";
import { BotAvatar } from "../BotAvatar";
import { BotProfileSheet } from "../BotProfileSheet";
import { isWorking } from "../BotRows";
import { patchBotDirectory, useBotDirectory, type BotListing } from "../data";
import { routineSummary } from "../format";
import { InsetCard, InsetRow, InsetSection, InsetSwitch, PillButton } from "./Inset";
import { PanelFrame, PanelNavProvider, routeNav, type PanelNav, type PanelPage } from "./PanelFrame";
import { RoutineDetail } from "./RoutineDetail";
import { ProjectFilesPage } from "./ProjectFiles";
import { BotMemoryPage } from "./BotMemory";

export type PanelDetails = { access: BotAccess; plugins: Plugin[]; memories: BotMemory[]; routines: BotRoutine[] };

export async function loadPanelDetails(botId: string): Promise<PanelDetails> {
  const [access, plugins, memories, routines] = await Promise.all([
    botsApi.access(botId), api.plugins(), botsApi.memories(botId), botsApi.routines(botId),
  ]);
  return { access, plugins, memories, routines };
}

export const computerState = (sessionId: string) =>
  request<ComputerState>(`/api/computer/state?session_id=${encodeURIComponent(sessionId)}`);

function computerStatus(state: ComputerState | null, sessionId: string) {
  if (!state) return "";
  if (!state.available) return t("bot.computerOff");
  if (state.busy && state.owner_session_id === sessionId) return t("bot.computerInUse");
  return t("bot.computerReady");
}

/**
 * The Bot panel. On a page it is the `/bots/:id/settings` route and sub-pages are routes; in the wide chat's side
 * pane it keeps its own stack so the chat stays put.
 */
export function BotSettingsPanel({ botId, presentation, onClose }: { botId: string; presentation: "page" | "pane"; onClose?: () => void }): JSX.Element {
  const page = useMemo(() => routeNav(botId), [botId]);
  if (presentation === "page") return <BotPanelMain nav={page} />;
  return <PaneStack key={botId} botId={botId} onClose={onClose} />;
}

function PaneStack({ botId, onClose }: { botId: string; onClose?: () => void }) {
  const [pages, setPages] = useState<PanelPage[]>([]);
  const [generation, setGeneration] = useState(0);
  const nav = useMemo<PanelNav>(() => ({
    botId,
    presentation: "pane",
    push: (page) => setPages((current) => [...current, page]),
    back: () => {
      setPages((current) => current.slice(0, -1));
      setGeneration((value) => value + 1);
    },
    close: onClose,
  }), [botId, onClose]);
  return (
    <PanelNavProvider value={nav}>
      <View style={styles.fill}>
        <BotPanelMain nav={nav} generation={generation} />
        {pages.map((page, index) => (
          <Animated.View key={`${index}:${page.kind}`} entering={SlideInRight.springify().damping(28).stiffness(280).mass(0.85)}
            exiting={SlideOutRight.duration(200)} style={StyleSheet.absoluteFill}>
            <PanelPageView nav={nav} page={page} />
          </Animated.View>
        ))}
      </View>
    </PanelNavProvider>
  );
}

export function PanelPageView({ nav, page }: { nav: PanelNav; page: PanelPage }) {
  if (page.kind === "routine") return <RoutineDetail nav={nav} routineId={page.routineId} />;
  if (page.kind === "files") return <ProjectFilesPage nav={nav} />;
  return <BotMemoryPage nav={nav} />;
}

function BotPanelMain({ nav, generation = 0 }: { nav: PanelNav; generation?: number }) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const { user } = useApp();
  const botId = nav.botId;
  const directory = useBotDirectory(user?.id, false);
  const listed = directory.all.find((item) => item.id === botId);
  const [bot, setBot] = useState<BotListing>();
  const [details, setDetails] = useState<PanelDetails>();
  const [computer, setComputer] = useState<ComputerState | null>(null);
  const [error, setError] = useState<DisplayError>("");
  const [pending, setPending] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [titleVisible, setTitleVisible] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const [fresh, info] = await Promise.all([botsApi.get(botId), loadPanelDetails(botId)]);
      if (!alive.current) return;
      setBot(fresh as BotListing);
      setDetails(info);
      setError("");
      patchBotDirectory({ bot: fresh as BotListing });
    } catch (reason) {
      if (alive.current) setError(errorForDisplay(reason, "error.load"));
    }
  }, [botId]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  useEffect(() => { if (generation) void load(); }, [generation, load]);

  const sessionId = bot?.session_id ?? listed?.session_id;
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    const read = () => {
      if (AppState.currentState !== "active") return;
      void computerState(sessionId).then((state) => { if (active) setComputer(state); }).catch(() => undefined);
    };
    void computerState(sessionId).then((state) => { if (active) setComputer(state); }).catch(() => undefined);
    const timer = setInterval(read, 10_000);
    const foreground = AppState.addEventListener("change", (status) => { if (status === "active") read(); });
    return () => { active = false; clearInterval(timer); foreground.remove(); };
  }, [sessionId]);

  const current = listed ? { ...bot, ...listed } as BotListing : bot;
  async function act(key: string, operation: () => Promise<void>) {
    if (pending) return;
    setPending(key);
    try { await operation(); }
    catch (reason) {
      void haptics.error();
      toast(errorText(errorForDisplay(reason, "error.save")), { icon: "error" });
    } finally {
      if (alive.current) setPending("");
    }
  }
  function toggleRoutine(routine: BotRoutine, enabled: boolean) {
    setDetails((value) => value && { ...value, routines: value.routines.map((item) => item.id === routine.id ? { ...item, schedule: { ...item.schedule, enabled } } : item) });
    void act(routine.id, async () => {
      try {
        const saved = await botsApi.saveRoutine(botId, { id: routine.id, version: routine.version, in_chat: routine.in_chat, schedule: { ...routine.schedule, enabled } });
        setDetails((value) => value && { ...value, routines: value.routines.map((item) => item.id === saved.id ? { ...item, ...saved } : item) });
      } catch (reason) {
        setDetails((value) => value && { ...value, routines: value.routines.map((item) => item.id === routine.id ? routine : item) });
        throw reason;
      }
    });
  }
  function togglePlugin(plugin: Plugin, enabled: boolean) {
    setDetails((value) => value && { ...value, access: { ...value.access, plugins: enabled ? [...value.access.plugins, plugin.id] : value.access.plugins.filter((id) => id !== plugin.id) } });
    void act(plugin.id, async () => {
      try { await botsApi.setPlugin(botId, plugin.id, enabled); }
      catch (reason) { void load(); throw reason; }
    });
  }
  const plugins = details?.plugins.filter((plugin) => plugin.effective_enabled || details.access.plugins.includes(plugin.id)) ?? [];
  const archived = Boolean(current?.archived_at);

  function setArchived(next: boolean) {
    if (!current) return;
    const run = () => void act("archive", async () => {
      const saved = await botsApi.save({
        id: current.id, version: current.version, name: current.name, description: current.description,
        instructions: current.instructions, avatar: current.avatar, archived: next,
      });
      patchBotDirectory({ bot: saved as BotListing });
      setBot(saved as BotListing);
      void haptics.success();
      if (next) {
        nav.close?.();
        router.navigate("/bots" as never);
      }
    });
    if (!next) return run();
    Alert.alert(t("bot.archiveConfirm", { name: current.name }), t("bot.archiveBody"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("bot.archive"), style: "destructive", onPress: run },
    ]);
  }
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const visible = event.nativeEvent.contentOffset.y > 120;
    if (visible !== titleVisible) setTitleVisible(visible);
  };

  return (
    <>
      <PanelFrame nav={nav} root title={current?.name} titleVisible={titleVisible} onScroll={onScroll}>
        {current ? (
          <View style={[styles.identity, { gap: theme.space["2"] }]}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("bot.editProfile")} disabled={archived}
              onPress={() => setProfileOpen(true)} style={({ pressed }) => pressed && { opacity: 0.75 }}>
              <BotAvatar bot={current} size={72} life="live" busy={!current.waiting && isWorking(current.run_status)}
                waiting={current.waiting} page={colors.sunken} />
            </Pressable>
            <AppText accessibilityRole="header" size={theme.type.prose + 6.5} weight="semibold" numberOfLines={2}
              style={{ textAlign: "center", marginTop: theme.space["1"] }}>
              {current.name}
            </AppText>
            {current.description ? (
              <AppText size={theme.type.ui + 0.5} numberOfLines={3} style={{ color: colors.muted, textAlign: "center", maxWidth: 420 }}>
                {current.description}
              </AppText>
            ) : null}
            {!archived ? (
              <View style={{ marginTop: theme.space["2"] }}>
                <PillButton icon={Pencil} label={t("bot.editProfile")} onPress={() => setProfileOpen(true)} />
              </View>
            ) : null}
          </View>
        ) : <View style={styles.identity}><SkelRows count={2} /></View>}
        <ErrorNotice error={error} />
        {archived ? (
          <InsetSection footer={t("bot.archiveBody")}>
            <InsetCard>
              <InsetRow icon={ArchiveRestore} title={t("bot.restore")} tinted disabled={Boolean(pending)} onPress={() => setArchived(false)} />
            </InsetCard>
          </InsetSection>
        ) : (
          <>
            <InsetSection label={t("computer.title")}>
              <InsetCard>
                <InsetRow icon={Monitor} title={computerStatus(computer, sessionId ?? "") || t("computer.title")} detail={t("bot.computerHint")}
                  titleLines={1}
                  trailing={<PillButton label={t("bot.openComputer")} onPress={() => router.push(`/bots/${encodeURIComponent(botId)}/computer` as never)} />}
                />
              </InsetCard>
            </InsetSection>
            <InsetSection label={t("bot.routines")}>
              <InsetCard>
                {details ? details.routines.map((routine) => (
                  <InsetRow key={routine.id} icon={Clock} title={routine.schedule.name} titleLines={1} detail={routineSummary(routine.schedule)} detailLines={1}
                    onPress={() => nav.push({ kind: "routine", routineId: routine.id })}
                    trailing={<InsetSwitch value={routine.schedule.enabled} label={t("bot.active") + ", " + routine.schedule.name}
                      disabled={pending === routine.id} onChange={(enabled) => toggleRoutine(routine, enabled)} />}
                  />
                )) : [<View key="skel" style={{ padding: theme.space["4"] }}><SkelRows count={1} /></View>]}
                <InsetRow key="new" title={t("bot.newRoutine")} onPress={() => nav.push({ kind: "routine" })}
                  trailing={<Plus size={19} strokeWidth={1.9} color={colors.ink} />} />
              </InsetCard>
            </InsetSection>
            <InsetSection label={t("bot.connections")} footer={t("bot.accessNote")}>
              <InsetCard>
                {plugins.map((plugin) => {
                  const enabled = Boolean(details?.access.plugins.includes(plugin.id));
                  return <InsetRow key={plugin.id} title={plugin.name} titleLines={1} detail={plugin.description} detailLines={1}
                    trailing={<InsetSwitch value={enabled} label={plugin.name} disabled={pending === plugin.id} onChange={(value) => togglePlugin(plugin, value)} />} />;
                })}
                <InsetRow key="files" icon={FolderOpen} title={t("bot.projectFiles")} chevron
                  value={details ? t("bot.fileCount", { count: details.access.files.length }) : undefined}
                  onPress={() => nav.push({ kind: "files" })} />
              </InsetCard>
            </InsetSection>
            <InsetSection>
              <InsetCard>
                <InsetRow icon={Brain} title={t("bot.memory")} chevron
                  value={details ? t("bot.memoryCount", { count: details.memories.length }) : undefined}
                  onPress={() => nav.push({ kind: "memory" })} />
              </InsetCard>
            </InsetSection>
            <InsetSection>
              <InsetCard>
                <InsetRow icon={Archive} title={t("bot.archive")} destructive disabled={!current || Boolean(pending)} onPress={() => setArchived(true)} />
              </InsetCard>
            </InsetSection>
          </>
        )}
      </PanelFrame>
      <BotProfileSheet visible={profileOpen} bot={current} onClose={() => setProfileOpen(false)}
        onSaved={(saved) => { setBot((value) => ({ ...value, ...saved })); setProfileOpen(false); }} />
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, overflow: "hidden" },
  identity: { alignItems: "center", paddingTop: 4 },
});
