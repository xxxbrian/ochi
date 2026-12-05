import { errorForDisplay, type DisplayError } from "../lib/errors";
import { t, useI18n, type MessageKey } from "../lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewInstance,
} from "react-native";
import {
  Bot as BotIcon,
  ChevronRight,
  MessageSquare,
  Plus,
  CalendarClock,
  Download,
  Folder,
  LogOut,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Search,
  Settings,
  Shield,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { brand } from "../../brand.config";
import { api } from "../lib/api";
import { exportTranscript } from "../lib/exportTranscript";
import { haptics } from "../lib/haptics";
import type { Session } from "../lib/types";
import { useApp, useSessionList } from "../providers/AppProvider";
import {
  appendSessionPage,
  compareSessions,
  mergeFirstSessionPage,
  sessionActivity,
  type DrawerSessionList,
} from "../lib/sessionList";
import { groupSessions, type SessionGroupKey } from "../../../shared/sessionGroups";
import { GlassSurface } from "../ui/GlassSurface";
import { IconButton } from "../ui/IconButton";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { LongPressMenu } from "../ui/LongPressMenu";
import { SessionTitleDialog } from "../ui/SessionTitleDialog";
import { LoadingDots, SessionWave, SkelRows, toast, uiFont, useTokens } from "../ui/Primitives";
import { AppText, ErrorNotice } from "./ScreenChrome";
import { SessionSearch } from "./SessionSearch";
import { useBotDirectory, recentConversations } from "../bots/data";
import { BotRow, GroupRow, groupMembers } from "../bots/BotRows";
import { BotProfileSheet } from "../bots/BotProfileSheet";

const groupLabels: Record<SessionGroupKey, MessageKey> = {
  today: "sidebar.group.today",
  yesterday: "sidebar.group.yesterday",
  week: "sidebar.group.week",
  older: "sidebar.group.older",
};

type DrawerRow =
  | { type: "section"; key: string; label: string }
  | { type: "session"; key: string; item: Session };

/** Pinned rows first, then the remaining history bucketed by local day like Web's sidebar. */
function drawerRows(items: readonly Session[]): DrawerRow[] {
  const pinned = items.filter((item) => Boolean(item.pinned_at));
  const unpinned = items.filter((item) => !item.pinned_at);
  const rows: DrawerRow[] = [];
  if (pinned.length) {
    rows.push({ type: "section", key: "section:pinned", label: t("sidebar.pinned") });
    pinned.forEach((item) => rows.push({ type: "session", key: item.id, item }));
  }
  for (const group of groupSessions(unpinned)) {
    rows.push({ type: "section", key: `section:${group.key}`, label: t(groupLabels[group.key]) });
    group.items.forEach((item) => rows.push({ type: "session", key: item.id, item }));
  }
  return rows;
}

export function SessionDrawer({
  open,
  canAct,
  onNavigate,
  onSelectSession,
  onNewChat,
  onDeletedSession,
  activeId,
  activeGroupId,
  wide = false,
  collapsed = false,
  onToggleCollapse,
  computerOpen = false,
  onToggleComputer,
  onExportSession,
}: {
  open: boolean;
  canAct: () => boolean;
  onNavigate: (path: string) => boolean;
  onSelectSession: (sessionId: string) => void;
  onNewChat: () => void;
  onDeletedSession: (sessionId: string) => void;
  activeId?: string;
  /** The open group chat, so its row shows selected. */
  activeGroupId?: string;
  wide?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  computerOpen?: boolean;
  onToggleComputer?: () => void;
  onExportSession?: (session: Session) => void;
}) {
  useI18n();
  const { user, invalidateLists, signOut } = useApp();
  const theme = useTokens();
  const { colors, radius } = theme;
  const { page, refreshing, error: listError, cache } = useSessionList();
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();
  const rail = wide && collapsed;
  const geometry = `${viewport.width}:${viewport.height}:${insets.left}:${insets.top}:${wide}:${rail}`;
  const menuGeometry = useRef(geometry);
  menuGeometry.current = geometry;
  const [retained, setRetained] = useState(() => ({ cache, list: mergeFirstSessionPage({ items: [], paged: false }, page ?? { items: [] }) }));
  const list: DrawerSessionList = retained.cache === cache ? retained.list : { items: page?.items ?? [], cursor: page?.next_cursor, paged: false };
  const { items, cursor } = list;
  const rows = useMemo(() => drawerRows(items), [items]);
  const loading = !page && refreshing;
  const [pulling, setPulling] = useState(false);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const [search, setSearch] = useState(false);
  const [accountMenu, setAccountMenu] = useState(false);
  const [anchor, setAnchor] = useState({ x: 0, y: 0, width: 44, height: 44 });
  const [renaming, setRenaming] = useState<Session | null>(null);
  const loadingMore = useRef(false);
  const refreshingList = useRef(false);
  const sequence = useRef(0);
  const account = useRef<ViewInstance>(null);
  const searchSelection = useRef(onSelectSession);
  useEffect(() => { setAccountMenu(false); }, [geometry]);
  useEffect(() => {
    if (open && canAct()) return;
    setSearch(false);
    setAccountMenu(false);
    setRenaming(null);
  }, [open, canAct]);
  useEffect(() => {
    if (open && canAct()) void cache.refresh();
  }, [open, cache, canAct]);
  useEffect(() => {
    if (!page || !open || !canAct()) return;
    setRetained((current) => ({ cache, list: mergeFirstSessionPage(current.cache === cache ? current.list : { items: [], paged: false }, page) }));
  }, [page, cache, open, canAct]);
  useEffect(() => {
    loadingMore.current = false;
    refreshingList.current = false;
    setPaging(false);
    setPulling(false);
    return () => {
      sequence.current += 1;
    };
  }, [cache]);
  async function refresh() {
    if (!open || !canAct() || refreshingList.current) return;
    const current = ++sequence.current;
    refreshingList.current = true;
    loadingMore.current = false;
    setPaging(false);
    setPulling(true);
    try {
      const updated = await cache.refresh();
      if (current === sequence.current && updated) {
        setRetained({ cache, list: mergeFirstSessionPage({ items: [], paged: false }, updated) });
        setError("");
      }
    } finally {
      if (current === sequence.current) {
        refreshingList.current = false;
        setPulling(false);
      }
    }
  }
  async function more() {
    if (!open || !canAct() || !cursor || loadingMore.current || refreshingList.current || refreshing) return;
    const current = sequence.current;
    loadingMore.current = true;
    setPaging(true);
    try {
      const page = await api.sessionsPage({ cursor, limit: 40 });
      if (current === sequence.current) {
        setRetained((previous) => previous.cache === cache ? { cache, list: appendSessionPage(previous.list, page) } : previous);
        setError("");
      }
    } catch (reason) {
      if (current === sequence.current)
        setError(errorForDisplay(reason, "error.load"));
    } finally {
      if (current === sequence.current) {
        loadingMore.current = false;
        setPaging(false);
      }
    }
  }
  function navigate(path: string) {
    try {
      onNavigate(path);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.openPage"));
    }
  }
  function openSearch() {
    if (!canAct()) return;
    searchSelection.current = onSelectSession;
    setSearch(true);
  }
  function openAccountMenu() {
    if (!canAct()) return;
    const owner = canAct;
    const measuredGeometry = menuGeometry.current;
    account.current?.measureInWindow((x, y, width, height) => {
      if (!owner() || measuredGeometry !== menuGeometry.current) return;
      setAnchor({ x, y, width, height });
      setAccountMenu(true);
    });
  }
  function patchRetained(updated: Session) {
    setRetained((current) => {
      const next = current.list.items.map((item) => item.id === updated.id
        ? { ...item, title: updated.title, title_source: updated.title_source, pinned_at: updated.pinned_at ?? null }
        : item);
      const reorder = current.list.items.some((item) => item.id === updated.id && (item.pinned_at ?? null) !== (updated.pinned_at ?? null));
      if (reorder) next.sort(compareSessions);
      return { ...current, list: { ...current.list, items: next } };
    });
  }
  async function rename(title: string) {
    if (!renaming) return;
    const owner = sequence.current;
    const updated = await api.updateSession(renaming.id, { title });
    if (owner !== sequence.current) return;
    patchRetained(updated);
    cache.updateSession(updated);
    invalidateLists();
  }
  function togglePin(item: Session) {
    if (!canAct()) return;
    const owner = sequence.current;
    void api
      .updateSession(item.id, { pinned: !item.pinned_at })
      .then((updated) => {
        if (owner !== sequence.current) return;
        patchRetained(updated);
        cache.updateSession(updated);
        invalidateLists();
        void haptics.select();
        toast(t(updated.pinned_at ? "sidebar.pinnedToast" : "sidebar.unpinned"), { icon: "check" });
      })
      .catch((reason) => {
        if (owner !== sequence.current) return;
        void haptics.error();
        setError(errorForDisplay(reason, "error.action"));
      });
  }
  function exportSession(item: Session) {
    if (!canAct()) return;
    if (onExportSession) {
      onExportSession(item);
      return;
    }
    void exportTranscript(item.id, item.title || t("chat.new"))
      .then(() => {
        void haptics.success();
        toast(t("sidebar.exported"), { icon: "check" });
      })
      .catch(() => {
        void haptics.error();
        toast(t("sidebar.exportFailed"), { icon: "error" });
      });
  }
  function remove(item: Session) {
    Alert.alert(t("chat.deleteConfirm"), item.title || t("chat.new"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () => {
          if (!canAct()) return;
          const owner = sequence.current;
          void api
            .deleteSession(item.id)
            .then(() => {
              if (owner !== sequence.current) return;
              setRetained((current) => ({ ...current, list: { ...current.list, items: current.list.items.filter((existing) => existing.id !== item.id) } }));
              cache.removeSession(item.id);
              invalidateLists();
              onDeletedSession(item.id);
            })
            .catch((reason) => {
              if (owner === sequence.current) setError(errorForDisplay(reason, "error.delete"));
            });
        },
      },
    ]);
  }
  function logout() {
    setAccountMenu(false);
    Alert.alert(t("account.signOutConfirm"), undefined, [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("account.signOut"),
        onPress: () => {
          void signOut()
            .then(() => router.replace("/login"))
            .catch((reason) =>
              setError(errorForDisplay(reason, "error.signOut")),
            );
        },
      },
    ]);
  }
  const accountItems = [
    ...(user?.role === "admin"
      ? [
          {
            key: "admin",
            title: t("admin.title"),
            icon: Shield,
            onPress: () => {
              setAccountMenu(false);
              navigate("/admin");
            },
          },
        ]
      : []),
    {
      key: "logout",
      title: t("account.signOut"),
      icon: LogOut,
      separatorBefore: user?.role === "admin",
      onPress: logout,
    },
  ];
  // Wide layouts toggle the docked Computer pane; compact layouts keep the standalone route.
  const computerSplit = wide && Boolean(onToggleComputer);
  const toggleComputer = () => {
    if (!canAct()) return;
    void haptics.tap();
    onToggleComputer?.();
  };
  const avatar = (
    <View style={[styles.avatar, { backgroundColor: colors.hover, borderRadius: radius.pill }]}>
      <AppText weight="semibold" size={rail ? 15 : 18}>
        {user?.display_name?.slice(0, 1) || "O"}
      </AppText>
    </View>
  );
  const overlays = (
    <>
      <SessionSearch
        visible={search}
        onClose={() => setSearch(false)}
        onSelect={(item) => searchSelection.current(item.id)}
      />
      <AnchoredMenu
        visible={accountMenu}
        onClose={() => setAccountMenu(false)}
        anchor={anchor}
        items={accountItems}
        width={210}
      />
      <SessionTitleDialog
        key={renaming?.id ?? "closed"}
        visible={Boolean(renaming)}
        title={renaming?.title ?? ""}
        onClose={() => setRenaming(null)}
        onSave={rename}
      />
    </>
  );

  if (rail) {
    // Icon rail: history is not rendered, so it is neither hit-testable nor announced while collapsed.
    return (
      <View
        style={[
          styles.rail,
          {
            backgroundColor: colors.sidebar,
            paddingTop: insets.top + 8,
            paddingBottom: Math.max(10, insets.bottom),
            paddingLeft: insets.left,
          },
        ]}
      >
        <RailButton icon={PanelLeftOpen} label={t("sidebar.expand")} onPress={() => onToggleCollapse?.()} />
        <RailButton icon={SquarePen} label={t("chat.new")} onPress={onNewChat} />
        <RailButton icon={Search} label={t("search.chats")} onPress={openSearch} />
        <RailButton icon={BotIcon} label={t("bot.title")} onPress={() => navigate("/bots")} />
        <RailButton icon={Folder} label={t("project.title")} onPress={() => navigate("/projects")} />
        <RailButton icon={CalendarClock} label={t("schedule.title")} onPress={() => navigate("/tasks")} />
        <RailButton
          icon={Monitor}
          label={t("computer.title")}
          selected={computerSplit && computerOpen}
          onPress={computerSplit ? toggleComputer : () => navigate("/computer")}
        />
        <View style={{ flex: 1 }} />
        <RailButton icon={Settings} label={t("settings.title")} onPress={() => navigate("/settings")} />
        <Pressable
          ref={account}
          accessibilityRole="button"
          accessibilityLabel={t("account.options")}
          onPress={openAccountMenu}
          style={styles.railButton}
        >
          {avatar}
        </Pressable>
        {overlays}
      </View>
    );
  }

  const destinations: { key: string; icon: LucideIcon; title: string; selected?: boolean; onPress: () => void }[] = [
    { key: "bots", icon: BotIcon, title: t("bot.title"), onPress: () => navigate("/bots") },
    { key: "tasks", icon: CalendarClock, title: t("schedule.title"), onPress: () => navigate("/tasks") },
    { key: "projects", icon: Folder, title: t("project.title"), onPress: () => navigate("/projects") },
    {
      key: "computer",
      icon: Monitor,
      title: t("computer.title"),
      selected: computerSplit && computerOpen,
      onPress: computerSplit ? toggleComputer : () => navigate("/computer"),
    },
  ];
  return (
    <View
      style={[
        styles.drawer,
        {
          backgroundColor: colors.sidebar,
          paddingTop: insets.top + 8,
          paddingBottom: Math.max(10, insets.bottom),
          paddingLeft: (insets.left || 0) + 14,
        },
      ]}
    >
      <View style={styles.accountRow}>
        <Pressable
          ref={account}
          accessibilityRole="button"
          accessibilityLabel={t("account.options")}
          onPress={openAccountMenu}
          style={styles.account}
        >
          {avatar}
          <View style={{ flex: 1 }}>
            <AppText weight="medium" size={17} numberOfLines={1}>
              {user?.display_name || user?.username || brand.displayName}
            </AppText>
            <AppText muted size={12} numberOfLines={1}>
              {brand.displayName}
            </AppText>
          </View>
        </Pressable>
        {wide && onToggleCollapse ? (
          <IconButton
            icon={PanelLeftClose}
            label={t("sidebar.collapse")}
            iconSize={20}
            color={colors.muted}
            onPress={onToggleCollapse}
          />
        ) : null}
      </View>
      <FlatList
        style={styles.list}
        data={rows}
        extraData={activeId}
        keyExtractor={(row) => row.key}
        showsVerticalScrollIndicator={false}
        refreshing={pulling}
        onRefresh={() => void refresh()}
        onEndReached={() => void more()}
        onEndReachedThreshold={0.5}
        contentContainerStyle={{ paddingBottom: 12 }}
        ListHeaderComponent={
          <View>
            <View style={styles.destinations}>
              {destinations.map((item) => (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityState={item.selected === undefined ? undefined : { selected: item.selected }}
                  onPress={item.onPress}
                  style={[
                    styles.destination,
                    { borderRadius: radius.md },
                    item.selected && { backgroundColor: colors.hover },
                  ]}
                >
                  <View style={styles.destinationIcon}>
                    <item.icon size={21} color={item.selected ? colors.ink : colors.muted} strokeWidth={1.8} />
                  </View>
                  <AppText size={15.5} numberOfLines={1} style={{ flexShrink: 1 }}>{item.title}</AppText>
                </Pressable>
              ))}
            </View>
            <DrawerBots open={open} activeId={activeId} activeGroupId={activeGroupId} navigate={navigate} canAct={canAct} />
            <ErrorNotice error={error || listError} />
          </View>
        }
        renderItem={({ item: row }) =>
          row.type === "section" ? (
            <AppText
              size={11}
              accessibilityRole="header"
              style={[
                styles.label,
                { color: colors.subtle, fontFamily: uiFont(theme, "medium") },
              ]}
            >
              {row.label.toLocaleUpperCase()}
            </AppText>
          ) : (
            <DrawerSession
              item={row.item}
              selected={activeId === row.item.id}
              onPress={() => onSelectSession(row.item.id)}
              onTogglePin={() => togglePin(row.item)}
              onExport={() => exportSession(row.item)}
              onRename={() => {
                if (canAct()) setRenaming(row.item);
              }}
              onDelete={() => remove(row.item)}
            />
          )
        }
        ListEmptyComponent={
          loading ? <SkelRows count={5} style={styles.skeleton} /> : undefined
        }
        ListFooterComponent={
          paging ? (
            <View style={styles.footer}>
              <LoadingDots color={colors.muted} />
            </View>
          ) : undefined
        }
      />
      <View style={styles.bottom}>
        <IconButton
          icon={Settings}
          label={t("settings.title")}
          variant="glass"
          onPress={() => navigate("/settings")}
        />
        <GlassSurface interactive style={[styles.search, { borderRadius: radius.pill }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("search.chats")}
            onPress={openSearch}
            style={styles.searchInner}
          >
            <Search size={20} color={colors.muted} />
            <AppText muted size={15}>
              {t("common.search")}</AppText>
          </Pressable>
        </GlassSurface>
        <IconButton
          icon={SquarePen}
          label={t("chat.new")}
          variant="filled"
          onPress={onNewChat}
        />
      </View>
      {overlays}
    </View>
  );
}

function RailButton({
  icon: Icon,
  label,
  selected,
  onPress,
}: {
  icon: LucideIcon;
  label: string;
  selected?: boolean;
  onPress: () => void;
}) {
  const { colors, radius } = useTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected === undefined ? undefined : { selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.railButton,
        { borderRadius: radius.md },
        (selected || pressed) && { backgroundColor: colors.hover },
      ]}
    >
      <Icon size={20} color={selected ? colors.ink : colors.muted} strokeWidth={1.8} />
    </Pressable>
  );
}

function DrawerSession({
  item,
  selected,
  onPress,
  onTogglePin,
  onExport,
  onRename,
  onDelete,
}: {
  item: Session;
  selected: boolean;
  onPress: () => void;
  onTogglePin: () => void;
  onExport: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  useI18n();
  const { colors, radius } = useTokens();
  const activity = sessionActivity(item);
  const pinned = Boolean(item.pinned_at);
  const content = <>
    <View style={styles.sessionTitle}>
      {pinned ? <Pin size={12} color={colors.subtle} strokeWidth={1.8} /> : null}
      <AppText size={15} numberOfLines={1} style={{ flex: 1 }}>
        {item.title || t("chat.new")}
      </AppText>
      {activity?.spinning ? (
        <SessionWave color={colors.muted} />
      ) : activity ? (
        <View style={[styles.statusDot, { backgroundColor: colors.muted, borderRadius: radius.pill }]} />
      ) : null}
    </View>
    {activity ? <AppText muted size={11} numberOfLines={1}>{activity.label}</AppText> : null}
  </>;
  const preview = (
    <View style={[styles.session, { backgroundColor: colors.hover, borderRadius: radius.md }]}>
      {content}
    </View>
  );
  return (
    <LongPressMenu
      label={activity ? `${item.title || t("chat.new")}，${activity.label}` : item.title}
      selected={selected}
      onPress={onPress}
      preview={preview}
      previewRadius={radius.md}
      style={styles.sessionTrigger}
      items={[
        { key: "pin", title: t(pinned ? "sidebar.unpin" : "sidebar.pin"), icon: pinned ? PinOff : Pin, onPress: onTogglePin },
        { key: "export", title: t("sidebar.export"), icon: Download, onPress: onExport },
        { key: "rename", title: t("common.rename"), icon: Pencil, onPress: onRename },
        {
          key: "delete",
          title: t("common.delete"),
          icon: Trash2,
          danger: true,
          separatorBefore: true,
          onPress: onDelete,
        },
      ]}
    >
      <View
        style={[
          styles.session,
          { borderRadius: radius.md },
          selected && { backgroundColor: colors.hover },
        ]}
      >
        {content}
      </View>
    </LongPressMenu>
  );
}

const DRAWER_BOT_ROWS = 6;

/** Bots and group chats, newest activity first, as Rakazo chat-list rows; "+" creates a Bot. */
function DrawerBots({ open, activeId, activeGroupId, navigate, canAct }: {
  open: boolean;
  activeId?: string;
  activeGroupId?: string;
  navigate: (path: string) => void;
  canAct: () => boolean;
}) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const { user } = useApp();
  const directory = useBotDirectory(user?.id, open ? 15_000 : false);
  const [creating, setCreating] = useState(false);
  const rows = useMemo(() => recentConversations(directory.bots, directory.groups), [directory.bots, directory.groups]);
  if (!directory.loaded && !rows.length) return null;
  const now = Date.now();
  const shown = rows.slice(0, DRAWER_BOT_ROWS);
  return (
    <View style={styles.bots}>
      <View style={styles.botsHeader}>
        <AppText size={11} accessibilityRole="header"
          style={[styles.botsLabel, { color: colors.subtle, fontFamily: uiFont(theme, "medium") }]}>
          {t("bot.title").toLocaleUpperCase()}
        </AppText>
        <IconButton icon={Plus} label={t("bot.new")} size={32} iconSize={17} color={colors.muted}
          onPress={() => { if (canAct()) setCreating(true); }} />
      </View>
      {shown.map((row) => row.kind === "bot" ? (
        <BotRow key={`bot:${row.id}`} bot={row.bot} size={40} now={now} selected={activeId === row.bot.session_id}
          onPress={() => navigate(`/bots/${encodeURIComponent(row.id)}`)}
          menu={[
            { key: "open", title: t("bot.chat"), icon: MessageSquare, onPress: () => navigate(`/bots/${encodeURIComponent(row.id)}`) },
            { key: "settings", title: t("bot.settings"), icon: Settings, onPress: () => navigate(`/bots/${encodeURIComponent(row.id)}/settings`) },
          ]} />
      ) : (
        <GroupRow key={`group:${row.id}`} group={row.group} members={groupMembers(row.group, directory.all)} size={40} now={now}
          selected={activeGroupId === row.id} onPress={() => navigate(`/bots/groups/${encodeURIComponent(row.id)}`)} />
      ))}
      {rows.length > DRAWER_BOT_ROWS ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("bot.allBots")} onPress={() => navigate("/bots")}
          style={({ pressed }) => [styles.allBots, { borderRadius: theme.radius.md }, pressed && { backgroundColor: colors.hover }]}>
          <View style={styles.allBotsIcon}><ChevronRight size={18} color={colors.muted} strokeWidth={1.8} /></View>
          <AppText size={14.5} style={{ color: colors.muted }}>{t("bot.allBots")}</AppText>
        </Pressable>
      ) : null}
      <BotProfileSheet visible={creating} onClose={() => setCreating(false)}
        onSaved={(bot) => { setCreating(false); navigate(`/bots/${encodeURIComponent(bot.id)}?focus=1`); }} />
    </View>
  );
}

const styles = StyleSheet.create({
  drawer: { flex: 1, paddingHorizontal: 14 },
  rail: { flex: 1, alignItems: "center", gap: 4 },
  railButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  accountRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  account: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 8,
  },
  avatar: {
    width: 36,
    height: 36,
    justifyContent: "center",
    alignItems: "center",
  },
  list: { flex: 1 },
  destinations: { paddingVertical: 12, gap: 1 },
  destination: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 44,
    paddingHorizontal: 10,
  },
  destinationIcon: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  label: { marginTop: 14, marginBottom: 6, paddingLeft: 10, letterSpacing: 0.6 },
  bots: { paddingBottom: 6, gap: 1 },
  botsHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 6, marginBottom: 2, paddingRight: 2 },
  botsLabel: { paddingLeft: 10, letterSpacing: 0.6 },
  allBots: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 40, paddingHorizontal: 10 },
  allBotsIcon: { width: 40, alignItems: "center" },
  skeleton: { paddingHorizontal: 10, paddingVertical: 14 },
  footer: { alignItems: "center", justifyContent: "center", paddingVertical: 12 },
  sessionTrigger: { width: "100%" },
  sessionTitle: { flexDirection: "row", alignItems: "center", gap: 6 },
  statusDot: { width: 5, height: 5, marginHorizontal: 5 },
  session: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 2,
  },
  bottom: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingTop: 10,
  },
  search: { flex: 1 },
  searchInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 12,
    height: 44,
  },
});
