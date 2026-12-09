import { formatListTime } from "../lib/chatTime";
import {
  AnimatedValue,
  List,
  Text,
  View,
  computed,
  effect,
  platform,
  safeArea,
  signal,
  token,
  windowSize,
  type JSX,
  type ViewRef,
} from "nsh";
import { AlertDialog, Button as Pressable, ContextMenu, type MenuButtonItem } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { OchiInfo } from "ochi/core";
import { exportTranscript } from "../lib/exports";
import { activeLook, lookMetrics, logout, sessionUser, transport } from "../lib/state";
import type { AppRoute, SidebarBotEntry, SidebarThreadSummary } from "../pages/routeTypes";
import { legacyPalette } from "../theme/looks";
import {
  BotAvatar,
  Button,
  GroupAvatar,
  Icon,
  InputField,
  LoadingDots,
  OchiContextMenu,
  OchiDialog,
  SkeletonRow,
  toast,
  type IconName,
  type OchiMenuEntry,
} from "../ui";
import { NativeAnchoredMenu, type NativeAnchoredMenuItem } from "./NativeAnchoredMenu";
import {
  NativeGlassSurface,
  NativeIcon,
  NativeIconButton,
  NativeSessionWave,
  buildNativeDrawerRows,
  firstLine,
  nativeHairline,
  nativeReducedMotion,
  nativeTextStyle,
  plainPreview,
  sectionLabel,
  sessionActivity,
  waitingPreview,
  type NativeDrawerRow,
  type NativeGlyphName,
  type NativeHistorySection,
} from "./NativeSidebarChrome";

export const NATIVE_SIDEBAR_WIDTH = 264;
export const NATIVE_RAIL_WIDTH = 56;
const DRAWER_BOT_ROWS = 6;

export interface NativeSidebarProps {
  route: AppRoute;
  width: number;
  wide: boolean;
  rail: boolean;
  enabled: boolean;
  computerOpen: boolean;
  threads: readonly SidebarThreadSummary[];
  bots: readonly SidebarBotEntry[];
  loading: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onRefresh: () => void;
  onNavigate: (route: AppRoute) => void;
  onNewChat: () => void;
  onSearch: () => void;
  onComputer: () => void;
  onToggle: () => void;
  onDeleted: (id: string) => void;
}

function activityTimestamp(iso?: string | null): number {
  const parsed = Date.parse(iso ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

export function NativeSidebar(props: NativeSidebarProps) {
  const accountOpen = signal(false);
  const drawerAccountRef = signal<ViewRef | null>(null);
  const railAccountRef = signal<ViewRef | null>(null);
  const rename = signal<SidebarThreadSummary | null>(null);
  const title = signal("");
  const renameError = signal<string | null>(null);
  const saving = signal(false);
  const pulling = signal(false);
  const pendingPins = signal<Map<string, string | null>>(new Map());
  const searchScale = new AnimatedValue(1);
  const isIOS = platform.os === "ios";
  let actionEpoch = 0;

  const settleSearch = (pressed: boolean) => {
    if (isIOS || nativeReducedMotion()) return;
    void searchScale.spring(pressed ? 1.035 : 1, lookMetrics().motion.pressSpring);
  };

  // Close transient overlays when geometry changes or drawer loses input focus (matches Expo SessionDrawer).
  effect(() => {
    void windowSize().width;
    void windowSize().height;
    void safeArea().left;
    void safeArea().top;
    void props.wide;
    void props.rail;
    accountOpen.set(false);
  });

  effect(() => {
    if (props.enabled) return;
    actionEpoch += 1;
    accountOpen.set(false);
    rename.set(null);
    renameError.set(null);
  });

  effect(() => {
    if (!props.loading && pulling()) pulling.set(false);
  });

  const botsById = computed(
    () =>
      new Map(
        props.bots
          .filter((entry) => entry.kind === "bot")
          .map((bot) => [bot.id, bot]),
      ),
  );

  const recentBots = computed(() =>
    props.bots
      .filter((entry) => !entry.archived)
      .slice()
      .sort(
        (a, b) =>
          activityTimestamp(b.updatedAt) - activityTimestamp(a.updatedAt) ||
          a.name.localeCompare(b.name),
      ),
  );

  const rows = computed<NativeDrawerRow[]>(() =>
    buildNativeDrawerRows(props.threads, pendingPins()),
  );

  // Inner row width for finite iOS context-menu preview bounds (matches Expo LongPressMenu.ios.tsx).
  const rowPreviewWidth = computed(() =>
    Math.max(180, Math.round(props.width - safeArea().left - 28)),
  );

  const cancelAction = () => ({
    id: "cancel",
    label: t("common.cancel"),
    role: "cancel" as const,
  });

  const act = (operation: () => void) => {
    if (!props.enabled) return;
    Haptics.impact("light");
    operation();
  };

  const navigate = (route: AppRoute) => act(() => props.onNavigate(route));

  const saveTitle = async (thread: SidebarThreadSummary, next: string): Promise<boolean> => {
    const trimmed = next.trim();
    if (!trimmed || saving()) return false;
    const owner = actionEpoch;
    saving.set(true);
    renameError.set(null);
    try {
      await transport.patch(`/api/v1/threads/${encodeURIComponent(thread.id)}`, {
        title: trimmed,
      });
      if (owner !== actionEpoch) return false;
      rename.set(null);
      props.onRefresh();
      return true;
    } catch {
      if (owner === actionEpoch) renameError.set(t("error.saveRetry"));
      return false;
    } finally {
      if (owner === actionEpoch) saving.set(false);
    }
  };

  const promptRenameIOS = async (
    thread: SidebarThreadSummary,
    initialValue: string,
    message?: string,
  ): Promise<void> => {
    const owner = actionEpoch;
    const result = await AlertDialog.show({
      title: t("chat.rename"),
      description: message ?? null,
      input: {
        defaultValue: initialValue,
        required: true,
        selectTextOnFocus: true,
      },
      actions: [cancelAction(), { id: "confirm", label: t("common.confirm") }],
    });
    if (owner !== actionEpoch || result.action !== "confirm") return;
    const raw = result.value ?? "";
    const trimmed = raw.trim();
    if (!trimmed) {
      await promptRenameIOS(thread, raw, t("error.emptyTitle"));
      return;
    }
    const ok = await saveTitle(thread, trimmed);
    if (!ok && owner === actionEpoch) {
      await promptRenameIOS(thread, raw, t("error.saveRetry"));
    }
  };

  const togglePin = async (thread: SidebarThreadSummary) => {
    if (!props.enabled || pendingPins().has(thread.id)) return;
    const owner = actionEpoch;
    const nextPinned = !thread.pinned_at;
    const optimistic = nextPinned ? new Date().toISOString() : null;
    pendingPins.update((current) => {
      const next = new Map(current);
      next.set(thread.id, optimistic);
      return next;
    });
    try {
      await transport.patch(`/api/v1/threads/${encodeURIComponent(thread.id)}`, {
        pinned: nextPinned,
      });
      if (owner !== actionEpoch) return;
      Haptics.selection();
      toast({
        title: t(nextPinned ? "nav.sidebar.pinnedToast" : "nav.sidebar.unpinned"),
        tone: "success",
      });
      props.onRefresh();
    } catch {
      if (owner === actionEpoch) {
        Haptics.notification("error");
        toast({ title: t("error.update"), tone: "danger" });
      }
    } finally {
      pendingPins.update((current) => {
        const next = new Map(current);
        next.delete(thread.id);
        return next;
      });
    }
  };

  const exportThread = async (thread: SidebarThreadSummary) => {
    if (!props.enabled) return;
    const label = thread.title || t("chat.new");
    try {
      if (!await exportTranscript(thread.id, label)) return;
      Haptics.notification("success");
      toast({ title: t("nav.sidebar.exported"), tone: "success" });
    } catch (error) {
      Haptics.notification("error");
      toast({ title: error instanceof Error ? error.message : t("nav.sidebar.exportFailed"), tone: "danger" });
    }
  };

  const deleteThread = async (thread: SidebarThreadSummary) => {
    if (!props.enabled) return;
    const owner = actionEpoch;
    const result = await AlertDialog.show({
      title: t("chat.deleteConfirm"),
      description: thread.title || t("chat.new"),
      actions: [
        cancelAction(),
        { id: "delete", label: t("common.delete"), role: "destructive" },
      ],
    });
    if (owner !== actionEpoch || result.action !== "delete") return;
    try {
      await transport.delete(`/api/v1/threads/${encodeURIComponent(thread.id)}`);
      if (owner !== actionEpoch) return;
      props.onDeleted(thread.id);
      props.onRefresh();
    } catch {
      if (owner === actionEpoch) {
        Haptics.notification("error");
        toast({ title: t("error.update"), tone: "danger" });
      }
    }
  };

  const threadAction = async (action: string, thread: SidebarThreadSummary) => {
    if (!props.enabled) return;
    switch (action) {
      case "pin":
        await togglePin(thread);
        break;
      case "export":
        await exportThread(thread);
        break;
      case "rename":
        if (platform.os === "ios") {
          await promptRenameIOS(thread, thread.title);
        } else {
          title.set(thread.title);
          renameError.set(null);
          rename.set(thread);
        }
        break;
      case "delete":
        await deleteThread(thread);
        break;
    }
  };

  const confirmSignOut = async () => {
    if (!props.enabled) return;
    const owner = actionEpoch;
    const result = await AlertDialog.show({
      title: t("auth.signOutConfirm"),
      actions: [
        cancelAction(),
        { id: "sign-out", label: t("auth.signOut") },
      ],
    });
    if (owner !== actionEpoch || result.action !== "sign-out") return;
    try {
      await logout();
    } catch {
      if (owner === actionEpoch) {
        Haptics.notification("error");
        toast({ title: t("error.signOut"), tone: "danger" });
      }
    }
  };

  const accountName = () =>
    sessionUser()?.display_name || sessionUser()?.username || OchiInfo.appName();
  const isAdmin = () => sessionUser()?.role === "admin";

  const toggleAccountMenu = () => {
    if (!props.enabled) return;
    accountOpen.set(!accountOpen());
  };

  const accountItems = (): NativeAnchoredMenuItem[] => [
    ...(isAdmin()
      ? [
          {
            key: "admin",
            label: t("nav.sidebar.admin"),
            icon: "shield" as const,
            onPress: () => navigate({ page: "admin", section: "providers" }),
          },
        ]
      : []),
    {
      key: "logout",
      label: t("auth.signOut"),
      icon: "log-out" as const,
      separatorBefore: isAdmin(),
      onPress: () => void confirmSignOut(),
    },
  ];

  const avatar = () => (
    <View
      style={{
        width: 36,
        height: 36,
        borderRadius: lookMetrics().radius.pill,
        backgroundColor: token("hover") as string,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        class="text-foreground"
        style={nativeTextStyle(props.rail ? 15 : 18, "semibold")}
      >
        {accountName().slice(0, 1) || "O"}
      </Text>
    </View>
  );

  const accountTrigger = () => (
    <Pressable
      ref={(node) => {
        if (props.rail) railAccountRef.set(node);
        else drawerAccountRef.set(node);
      }}
      accessibilityLabel={t("auth.options")}
      hasPopup
      expanded={accountOpen()}
      selected={props.rail ? accountOpen() : undefined}
      activeStyle={props.rail ? { backgroundColor: token("hover") } : { opacity: 0.65 }}
      selectedStyle={props.rail ? { backgroundColor: token("hover") } : undefined}
      style={
        props.rail
          ? {
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: lookMetrics().radius.md,
            }
          : {
              width: "100%",
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingVertical: 8,
            }
      }
      onPress={toggleAccountMenu}
    >
      {avatar()}
      <If when={!props.rail}>
        <View class="flex-1 min-w-0">
          <Text
            class="text-foreground truncate"
            style={nativeTextStyle(17, "medium")}
          >
            {accountName()}
          </Text>
          <Text
            class="text-muted-foreground truncate"
            style={nativeTextStyle(12, "regular")}
          >
            {OchiInfo.appName()}
          </Text>
        </View>
      </If>
    </Pressable>
  );

  // Expanded drawer destination order matches Expo `SessionDrawer.tsx` lines 433-444.
  const drawerDestinations = (): {
    key: string;
    label: string;
    icon?: IconName;
    glyph?: NativeGlyphName;
    selected?: boolean;
    run: () => void;
  }[] => [
    { key: "bots", label: t("bots.title"), glyph: "bot", run: () => navigate({ page: "bots" }) },
    {
      key: "tasks",
      label: t("tasks.title"),
      glyph: "calendarClock",
      run: () => navigate({ page: "routines" }),
    },
    {
      key: "projects",
      label: t("projects.title"),
      icon: "folder",
      run: () => navigate({ page: "projects" }),
    },
    {
      key: "computer",
      label: t("computer.title"),
      icon: "monitor",
      selected: props.wide && props.computerOpen,
      run: () => act(props.onComputer),
    },
  ];

  // Wide rail destination order matches Expo `SessionDrawer.tsx` lines 408-416 (Bots, Projects, Tasks, Computer).
  const railDestinations = (): {
    key: string;
    label: string;
    icon?: IconName;
    glyph?: NativeGlyphName;
    selected?: boolean;
    run: () => void;
  }[] => [
    { key: "bots", label: t("bots.title"), glyph: "bot", run: () => navigate({ page: "bots" }) },
    {
      key: "projects",
      label: t("projects.title"),
      icon: "folder",
      run: () => navigate({ page: "projects" }),
    },
    {
      key: "tasks",
      label: t("tasks.title"),
      glyph: "calendarClock",
      run: () => navigate({ page: "routines" }),
    },
    {
      key: "computer",
      label: t("computer.title"),
      icon: "monitor",
      selected: props.wide && props.computerOpen,
      run: () => act(props.onComputer),
    },
  ];

  const openSettings = () => navigate({ page: "settings" });
  const handlePullRefresh = () => {
    if (!props.enabled) return;
    pulling.set(true);
    props.onRefresh();
  };

  const listHeader = () => (
    <View>
      <View style={{ paddingVertical: 12, gap: 1 }}>
        <Each of={drawerDestinations()} key={(item) => item.key}>
          {(item) => {
            const isSelected = () => Boolean(item().selected);
            return (
              <Pressable
                accessibilityLabel={item().label}
                selected={isSelected()}
                activeStyle={{ backgroundColor: token("hover") }}
                selectedStyle={{ backgroundColor: token("hover") }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 44,
                  paddingHorizontal: 10,
                  borderRadius: lookMetrics().radius.md,
                }}
                onPress={() => item().run()}
              >
                <View style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}>
                  <NativeIcon
                    icon={item().icon}
                    glyph={item().glyph}
                    size={21}
                    color={token(isSelected() ? "foreground" : "muted-foreground") as string}
                  />
                </View>
                <Text
                  class="flex-1 text-foreground truncate"
                  style={nativeTextStyle(15.5, "regular")}
                >
                  {item().label}
                </Text>
              </Pressable>
            );
          }}
        </Each>
      </View>

      {/* Bots & Bot groups section (matches Expo DrawerBots: max 6 recent rows + "+"). */}
      <View style={{ paddingBottom: 6, gap: 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 6,
            marginBottom: 2,
            paddingRight: 2,
          }}
        >
          <Text
            role="header"
            class="text-subtle"
            style={{
              paddingLeft: 10,
              letterSpacing: 0.6,
              ...nativeTextStyle(11, "medium"),
            }}
          >
            {t("bots.title").toLocaleUpperCase()}
          </Text>
          <NativeIconButton
            icon="plus"
            label={t("bots.new")}
            size={32}
            iconSize={17}
            color={token("muted-foreground") as string}
            onPress={() => navigate({ page: "bots", create: true })}
          />
        </View>

        <Each of={recentBots().slice(0, DRAWER_BOT_ROWS)} key={(bot) => `${bot.kind}:${bot.id}`}>
          {(bot) => (
            <NativeBotRow
              bot={bot()}
              botsById={botsById()}
              route={props.route}
              previewWidth={rowPreviewWidth()}
              onNavigate={navigate}
            />
          )}
        </Each>

        <If when={recentBots().length > DRAWER_BOT_ROWS}>
          <Pressable
            accessibilityLabel={t("bots.allBots")}
            activeStyle={{ backgroundColor: token("hover") }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 40,
              paddingHorizontal: 10,
              borderRadius: lookMetrics().radius.md,
            }}
            onPress={() => navigate({ page: "bots" })}
          >
            <View style={{ width: 40, alignItems: "center" }}>
              <Icon name="chevron-right" size={18} tone="muted" strokeWidth={1.8} />
            </View>
            <Text class="text-muted-foreground" style={nativeTextStyle(14.5, "regular")}>
              {t("bots.allBots")}
            </Text>
          </Pressable>
        </If>
      </View>
    </View>
  );

  const sectionOf = (row: NativeDrawerRow): NativeHistorySection | null =>
    row.kind === "section" ? row.section : null;
  const threadOf = (row: NativeDrawerRow): SidebarThreadSummary | null =>
    row.kind === "thread" ? row.thread : null;

  return (
    <View
      class="h-full bg-sidebar"
      style={{
        width: props.width,
        paddingTop: safeArea().top + 8,
        paddingBottom: Math.max(10, safeArea().bottom),
        paddingLeft: safeArea().left + (props.rail ? 0 : 14),
        paddingRight: props.rail ? 0 : 14,
        borderRightWidth: props.wide ? nativeHairline() : 0,
        borderRightColor: token("border") as string,
      }}
    >
      {/* Wide collapsed icon rail: history is unmounted so it is neither hit-testable nor announced. */}
      <If when={props.rail}>
        <View
          testID="native-rail"
          accessibilityElementsHidden={accountOpen()}
          importantForAccessibility={accountOpen() ? "no-hide-descendants" : "auto"}
          style={{ flex: 1, alignItems: "center", gap: 4 }}
        >
          <RailButton
            glyph="panelLeftOpen"
            label={t("nav.sidebar.expand")}
            onPress={() => act(props.onToggle)}
          />
          <RailButton
            glyph="squarePen"
            label={t("chat.new")}
            onPress={() => act(props.onNewChat)}
          />
          <RailButton
            icon="search"
            label={t("nav.search.chats")}
            onPress={() => act(props.onSearch)}
          />
          <Each of={railDestinations()} key={(item) => item.key}>
            {(item) => (
              <RailButton
                icon={item().icon}
                glyph={item().glyph}
                label={item().label}
                selected={item().selected}
                onPress={() => item().run()}
              />
            )}
          </Each>
          <View class="flex-1" />
          <RailButton icon="settings" label={t("settings.title")} onPress={openSettings} />
          {accountTrigger()}
        </View>
      </If>

      {/* Expanded sidebar (wide) or compact sliding drawer. */}
      <If when={!props.rail}>
        <View
          class="flex-1"
          testID="native-sidebar"
          accessibilityElementsHidden={accountOpen()}
          importantForAccessibility={accountOpen() ? "no-hide-descendants" : "auto"}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View class="flex-1 min-w-0">{accountTrigger()}</View>
            <If when={props.wide}>
              <NativeIconButton
                glyph="panelLeftClose"
                label={t("nav.sidebar.collapse")}
                iconSize={20}
                color={token("muted-foreground") as string}
                onPress={() => act(props.onToggle)}
              />
            </If>
          </View>

          <List
            class="flex-1"
            contentStyle={{ paddingBottom: 12 }}
            scrollbar={false}
            each={rows()}
            keyExtractor={(row) => row.key}
            header={listHeader}
            empty={() => (
              <If when={props.loading}>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={{ paddingHorizontal: 10, paddingVertical: 14 }}
                >
                  <SkeletonRow lines={5} />
                </View>
              </If>
            )}
            footer={() => (
              <If when={props.loadingMore}>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={{ alignItems: "center", justifyContent: "center", paddingVertical: 12 }}
                >
                  <LoadingDots size={4} />
                </View>
              </If>
            )}
            accessibilityLabel={t("nav.sidebar.conversationList")}
            onRefresh={handlePullRefresh}
            refreshing={pulling()}
            onLoadMore={() => {
              if (props.enabled) props.onLoadMore();
            }}
            loadMoreThreshold={0.5}
          >
            {(row) => (
              <View>
                <If when={sectionOf(row())}>
                  {(section) => (
                    <Text
                      role="header"
                      class="text-subtle"
                      style={{
                        marginTop: 14,
                        marginBottom: 6,
                        paddingLeft: 10,
                        letterSpacing: 0.6,
                        ...nativeTextStyle(11, "medium"),
                      }}
                    >
                      {sectionLabel(section()).toLocaleUpperCase()}
                    </Text>
                  )}
                </If>
                <If when={threadOf(row())}>
                  {(thread) => (
                    <NativeHistoryRow
                      thread={thread()}
                      selected={props.route.page === "chat" && props.route.threadId === thread().id}
                      previewWidth={rowPreviewWidth()}
                      onPress={() => navigate({ page: "chat", threadId: thread().id })}
                      onAction={(action) => void threadAction(action, thread())}
                    />
                  )}
                </If>
              </View>
            )}
          </List>

          {/* Bottom floating bar: Settings (glass), Search pill (glass), New Chat (filled). */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 10 }}>
            <NativeIconButton
              icon="settings"
              label={t("settings.title")}
              variant="glass"
              iconSize={22}
              onPress={openSettings}
            />
            <Pressable
              accessibilityLabel={t("nav.search.chats")}
              onPress={() => act(props.onSearch)}
              onPressDown={() => settleSearch(true)}
              onPressUp={() => settleSearch(false)}
              activeStyle={isIOS ? undefined : { opacity: 0.85 }}
              style={{
                flex: 1,
                borderRadius: lookMetrics().radius.pill,
                transform: isIOS ? undefined : [{ scale: searchScale }],
              }}
            >
              <NativeGlassSurface
                interactive
                style={{
                  width: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 9,
                  paddingHorizontal: 12,
                  height: 44,
                }}
              >
                <Icon name="search" size={20} tone="muted" strokeWidth={1.8} />
                <Text
                  class="text-muted-foreground truncate"
                  style={nativeTextStyle(15, "regular")}
                >
                  {t("common.search")}
                </Text>
              </NativeGlassSurface>
            </Pressable>
            <NativeIconButton
              glyph="squarePen"
              label={t("chat.new")}
              variant="filled"
              iconSize={22}
              onPress={() => act(props.onNewChat)}
            />
          </View>
        </View>
      </If>

      {/* Anchored account glass menu (matches Expo SessionDrawer + AnchoredMenu). */}
      <NativeAnchoredMenu
        open={accountOpen()}
        anchor={props.rail ? railAccountRef() : drawerAccountRef()}
        items={accountItems()}
        width={210}
        placement={props.rail ? "top" : "bottom"}
        align="start"
        accessibilityLabel={t("nav.sidebar.accountMenu")}
        testID="native-account-menu"
        onClose={() => accountOpen.set(false)}
      />

      {/* Android themed centered rename dialog (iOS uses native AlertDialog prompt with input). */}
      <OchiDialog
        open={rename() !== null}
        title={t("chat.rename")}
        maxWidth={350}
        onClose={() => {
          if (!saving()) {
            rename.set(null);
            renameError.set(null);
          }
        }}
        footer={
          <>
            <Button
              variant="ghost"
              label={t("common.cancel")}
              disabled={saving()}
              onPress={() => {
                rename.set(null);
                renameError.set(null);
              }}
            />
            <Button
              variant="primary"
              label={t("common.confirm")}
              disabled={!title().trim()}
              loading={saving()}
              onPress={() => {
                const target = rename();
                if (target) void saveTitle(target, title());
              }}
            />
          </>
        }
      >
        <InputField
          label={t("chat.title")}
          autoFocus
          selectTextOnFocus
          returnKeyType="done"
          disabled={saving()}
          value={title()}
          error={renameError()}
          onChange={({ value }) => {
            title.set(value);
            if (renameError()) renameError.set(null);
          }}
          onSubmit={() => {
            const target = rename();
            if (target) void saveTitle(target, title());
          }}
        />
      </OchiDialog>
    </View>
  );
}

// ── Rail Button (Matches Expo `RailButton`: 44x44, radius.md, 20px icon) ─────

function RailButton(props: {
  icon?: IconName;
  glyph?: NativeGlyphName;
  label: string;
  selected?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      selected={props.selected}
      activeStyle={{ backgroundColor: token("hover") }}
      selectedStyle={{ backgroundColor: token("hover") }}
      style={{
        width: 44,
        height: 44,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: lookMetrics().radius.md,
      }}
      onPress={props.onPress}
    >
      <NativeIcon
        icon={props.icon}
        glyph={props.glyph}
        size={20}
        color={token(props.selected ? "foreground" : "muted-foreground") as string}
      />
    </Pressable>
  );
}

// ── Bot & Group Conversation Row (Matches Expo `BotRows.tsx`) ────────────────

function NativeBotRow(props: {
  bot: SidebarBotEntry;
  botsById: ReadonlyMap<string, SidebarBotEntry>;
  route: AppRoute;
  previewWidth: number;
  onNavigate: (route: AppRoute) => void;
}) {
  const palette = () => legacyPalette(activeLook());
  const selected = () =>
    props.bot.kind === "bot"
      ? (props.route.page === "bot_chat" && props.route.botId === props.bot.id) ||
        (props.route.page === "chat" &&
          Boolean(props.bot.threadId) &&
          props.route.threadId === props.bot.threadId)
      : props.route.page === "bot_group" && props.route.groupId === props.bot.id;

  const groupMembers = () =>
    (props.bot.members ?? []).flatMap((member) => {
      const resolved = props.botsById.get(member.id);
      if (!resolved && !member.avatar) return [];
      return [
        {
          id: member.id,
          name: resolved?.name ?? "",
          avatar: member.avatar ?? resolved?.avatar ?? null,
        },
      ];
    });

  const groupMemberNames = () =>
    groupMembers()
      .map((member) => member.name)
      .filter(Boolean)
      .join(", ");

  const displayName = () =>
    props.bot.name || (props.bot.kind === "group" ? groupMemberNames() : "");

  const isWaiting = () => props.bot.liveStatus === "waiting";
  const isWorking = () => !isWaiting() && props.bot.liveStatus === "running";
  const timeText = () => formatListTime(props.bot.updatedAt, "long");

  const previewText = () => {
    if (isWaiting()) return waitingPreview(props.bot.waitingKind);
    const excerpt = plainPreview(props.bot.lastMessage);
    if (props.bot.kind === "bot") return excerpt || firstLine(props.bot.description);
    if (excerpt) {
      return props.bot.excerptBotName ? `${props.bot.excerptBotName}: ${excerpt}` : excerpt;
    }
    return groupMemberNames();
  };

  const open = (settings = false) =>
    props.onNavigate(
      props.bot.kind === "bot"
        ? { page: "bot_chat", botId: props.bot.id, openPanel: settings }
        : { page: "bot_group", groupId: props.bot.id },
    );

  const a11yLabel = () =>
    [displayName(), isWorking() ? t("bots.working") : previewText(), timeText()]
      .filter(Boolean)
      .join(", ");

  const rowBody = () => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: palette().space["3"],
        paddingHorizontal: palette().space["2"] + 2,
        paddingVertical: palette().space["2"],
        minHeight: 56,
        borderRadius: lookMetrics().radius.md,
        backgroundColor: selected() ? (token("hover") as string) : undefined,
      }}
    >
      <If
        when={props.bot.kind === "group"}
        else={
          <BotAvatar
            botId={props.bot.id}
            avatar={props.bot.avatar}
            size={40}
            mood={isWaiting() ? "waiting" : "static"}
          />
        }
      >
        <GroupAvatar members={groupMembers()} size={40} />
      </If>

      <View class="flex-1 min-w-0" style={{ gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text
            class="flex-1 min-w-0 text-foreground truncate"
            style={nativeTextStyle(palette().type.ui + 1, "medium")}
          >
            {displayName()}
          </Text>
          <If when={timeText()}>
            {(stamp) => (
              <Text
                class="text-subtle shrink-0"
                style={{
                  ...nativeTextStyle(palette().type.xs, "regular"),
                  fontVariant: ["tabular-nums"],
                }}
              >
                {stamp()}
              </Text>
            )}
          </If>
        </View>

        <If
          when={isWorking()}
          else={
            <Text
              class="truncate"
              style={{
                ...nativeTextStyle(palette().type.sm, isWaiting() ? "medium" : "regular"),
                color: token(isWaiting() ? "ink-2" : "muted-foreground") as string,
              }}
            >
              {previewText()}
            </Text>
          }
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 18 }}>
            <NativeSessionWave color={token("muted-foreground") as string} size={12} />
            <Text
              class="text-muted-foreground truncate"
              style={{ ...nativeTextStyle(palette().type.sm, "regular"), flexShrink: 1 }}
            >
              {t("bots.working")}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );

  const trigger = (
    <Pressable
      selected={selected()}
      accessibilityLabel={a11yLabel()}
      activeStyle={{ opacity: 0.6 }}
      onPress={() => open(false)}
      style={{ width: "100%" }}
    >
      {rowBody()}
    </Pressable>
  );

  if (props.bot.kind === "group") return trigger;

  const iosItems: MenuButtonItem[] = [
    { id: "chat", label: t("bots.chat"), icon: "bubble.left" },
    { id: "settings", label: t("bots.settings"), icon: "gearshape" },
  ];
  const androidEntries = (): OchiMenuEntry[] => [
    { id: "chat", label: t("bots.chat"), icon: "message", onSelect: () => open(false) },
    { id: "settings", label: t("bots.settings"), icon: "settings", onSelect: () => open(true) },
  ];

  return platform.os === "ios" ? (
    <ContextMenu
      trigger={trigger}
      items={iosItems}
      preview={
        <View
          style={{
            width: props.previewWidth,
            backgroundColor: token("raised") as string,
            borderRadius: lookMetrics().radius.md,
          }}
        >
          {rowBody()}
        </View>
      }
      onPreviewPress={() => open(false)}
      onSelect={({ id }) => open(id === "settings")}
    />
  ) : (
    <OchiContextMenu trigger={trigger} entries={androidEntries()} />
  );
}

// ── Recycled Thread History Row (Matches Expo `DrawerSession`) ───────────────

function NativeHistoryRow(props: {
  thread: SidebarThreadSummary;
  selected: boolean;
  previewWidth: number;
  onPress: () => void;
  onAction: (id: string) => void;
}): JSX.Element {
  const activity = () => sessionActivity(props.thread);
  const isPinned = () => Boolean(props.thread.pinned_at);
  const label = () => props.thread.title || t("chat.new");

  const content = () => (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <If when={isPinned()}>
          <Icon name="pin" size={12} tone="subtle" strokeWidth={1.8} />
        </If>
        <Text class="flex-1 text-foreground truncate" style={nativeTextStyle(15, "regular")}>
          {label()}
        </Text>
        <If when={activity()}>
          {(act) => (
            <If
              when={act().spinning}
              else={
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={{
                    width: 5,
                    height: 5,
                    marginHorizontal: 5,
                    borderRadius: lookMetrics().radius.pill,
                    backgroundColor: token("muted-foreground") as string,
                  }}
                />
              }
            >
              <NativeSessionWave color={token("muted-foreground") as string} size={12} />
            </If>
          )}
        </If>
      </View>
      <If when={activity()}>
        {(act) => (
          <Text
            class="text-muted-foreground truncate"
            style={nativeTextStyle(11, "regular")}
          >
            {act().label}
          </Text>
        )}
      </If>
    </>
  );

  const rowStyle = (bg?: string) => ({
    minHeight: 44,
    justifyContent: "center" as const,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 2,
    borderRadius: lookMetrics().radius.md,
    backgroundColor: bg,
  });

  const trigger = (
    <Pressable
      selected={props.selected}
      accessibilityLabel={[label(), activity()?.label].filter(Boolean).join(", ")}
      activeStyle={{ backgroundColor: token("hover") }}
      selectedStyle={{ backgroundColor: token("hover") }}
      style={{ width: "100%", ...rowStyle(props.selected ? (token("hover") as string) : undefined) }}
      onPress={props.onPress}
    >
      {content()}
    </Pressable>
  );

  const iosItems = (): MenuButtonItem[] => [
    {
      id: "section:actions",
      label: "",
      inline: true,
      items: [
        {
          id: "pin",
          label: t(isPinned() ? "nav.sidebar.unpin" : "nav.sidebar.pin"),
          icon: isPinned() ? "pin.slash" : "pin",
        },
        { id: "export", label: t("nav.sidebar.export"), icon: "arrow.down.to.line" },
        { id: "rename", label: t("common.rename"), icon: "pencil" },
      ],
    },
    {
      id: "section:danger",
      label: "",
      inline: true,
      items: [
        { id: "delete", label: t("common.delete"), icon: "trash", destructive: true },
      ],
    },
  ];

  const androidEntries = (): OchiMenuEntry[] => [
    {
      id: "pin",
      label: t(isPinned() ? "nav.sidebar.unpin" : "nav.sidebar.pin"),
      icon: "pin",
      onSelect: () => props.onAction("pin"),
    },
    {
      id: "export",
      label: t("nav.sidebar.export"),
      icon: "download",
      onSelect: () => props.onAction("export"),
    },
    {
      id: "rename",
      label: t("common.rename"),
      icon: "edit",
      onSelect: () => props.onAction("rename"),
    },
    { kind: "separator" },
    {
      id: "delete",
      label: t("common.delete"),
      icon: "trash",
      destructive: true,
      onSelect: () => props.onAction("delete"),
    },
  ];

  return platform.os === "ios" ? (
    <ContextMenu
      trigger={trigger}
      items={iosItems()}
      preview={
        <View style={{ width: props.previewWidth, ...rowStyle(token("hover") as string) }}>
          {content()}
        </View>
      }
      onPreviewPress={props.onPress}
      onSelect={({ id }) => props.onAction(id)}
    />
  ) : (
    <OchiContextMenu trigger={trigger} entries={androidEntries()} />
  );
}
