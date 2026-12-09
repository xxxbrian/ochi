import {
  Storage,
  host,
  Text,
  UrlScheme,
  View,
  cleanup,
  computed,
  effect,
  keyboardFrame,
  keymap,
  platform,
  reduceMotion,
  safeArea,
  signal,
  untracked,
  windowSize,
  type JSX,
  type Accessor,
  type Signal,
} from "nsh";
import { Button as Pressable, NavPage, NavStack, createNavStack } from "nsh/base";
import {
  Application,
  Menu,
  Window,
  isAvailable as desktopAvailable,
} from "nsh/desktop";
import { t } from "nsh/i18n";
import { BackHandler } from "nsh/mobile";
import { Head } from "nsh/web";
import { OchiInfo } from "ochi/core";
import {
  activeLocale,
  activeLook,
  isAuthenticated,
  lookMetrics,
  preferences,
  serverOrigin,
  sessionUser,
  setServerSpeechSettings,
  transport,
} from "../lib/state";
import { logFailure } from "../lib/log";
import { OchiApiError } from "../lib/transport";
import { canvasMode, isNativeMobile } from "../lib/displayPreferences";
import { legacyPalette } from "../theme/looks";
import { ClientDownloadsDialog } from "../pages/LoginPage";
import { SessionSearchModal } from "../pages/SessionSearchModal";
import { androidUpdateNotice, dismissAndroidUpdateNotice } from "../pages/settings/androidClientUpdates";
import {
  parsePathToRoute,
  routeActiveId,
  routeToPath,
  type AppRoute,
  type NavigateOptions,
  type PageComponentProps,
  type RouteSlotMap,
  type SidebarBotEntry,
  type SidebarProjectSummary,
  type SidebarRoutineSummary,
  type SidebarThreadSummary,
} from "../pages/routeTypes";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
} from "../ui";
import { ComputerDockContent, ComputerWindowHost } from "./ComputerDock";
import { NativeDrawerFrame, nativeDrawerWidth } from "./NativeDrawerFrame";
import { NATIVE_RAIL_WIDTH, NATIVE_SIDEBAR_WIDTH, NativeSidebar } from "./NativeSidebar";
import { nativeHairline, nativeTextStyle } from "./NativeSidebarChrome";
import {
  DEFAULT_SIDEBAR_WIDTH,
  RAIL_SIDEBAR_WIDTH,
  Sidebar,
} from "./Sidebar";

const STORAGE_SIDEBAR_WIDTH = "assistant.sidebar.w.v1";
const WIDE_BREAKPOINT = 720;
const DOCK_SIDE_BY_SIDE_BREAKPOINT = 1200;
const THREAD_PAGE_SIZE = 40;

export interface AppShellProps {
  slots: RouteSlotMap;
}

interface RawBotDto {
  id: string;
  name: string;
  avatar?: string | null;
  description?: string | null;
  direct_thread_id?: string | null;
  last_message_preview?: string | null;
  live_status?: "running" | "waiting" | null;
  run_status?: string | null;
  waiting?: boolean;
  waiting_kind?: string | null;
  last_activity_at?: string | null;
  updated_at?: string | null;
  archived_at?: string | null;
}

interface RawBotGroupDto {
  id: string;
  name?: string;
  title?: string;
  members?: { id: string; avatar?: string | null }[];
  member_assistant_ids?: string[];
  last_message_preview?: string | null;
  live_status?: "running" | "waiting" | null;
  run_status?: string | null;
  waiting?: boolean;
  waiting_kind?: string | null;
  excerpt_bot_name?: string | null;
  last_activity_at?: string | null;
  updated_at?: string | null;
}

function pageHeading(route: AppRoute): string {
  switch (route.page) {
    case "chat":
      return OchiInfo.appName();
    case "bots":
      return t("bots.title");
    case "bot_chat":
      return t("bots.title");
    case "bot_group":
      return t("groups.title");
    case "projects":
      return t("projects.title");
    case "routines":
      return t("tasks.title");
    case "computer":
      return t("computer.title");
    case "memory":
      return t("memory.title");
    case "settings":
      return t("settings.title");
    case "admin":
      return t("nav.sidebar.admin");
  }
}

/** The last chat (home included), Bot or Bot-group address is remembered per browser tab, server
 * origin and account, so Back to chat survives a reload or a direct Administration URL without
 * crossing accounts, and a fresh tab starts at home. The page host owns the tab storage. */
function lastChatOwner(): string | null {
  const user = sessionUser();
  return user ? `${serverOrigin()}\n${user.id}` : null;
}

/** The account's last ordinary chat, which a Web start at `/` reopens until New chat clears it.
 * Unlike the tab route above it outlives the tab and sign-out. */
const selectedChatKey = (owner: string) => `ochi.selectedChat.v1.${owner}`;

function forgetSelectedChat(): void {
  const owner = lastChatOwner();
  if (platform.os === "web" && owner) void Storage.removeItem(selectedChatKey(owner)).catch(logFailure("Forgetting the selected chat"));
}

function atHomeAddress(url: string | null): boolean {
  return !url || new URL(url, "https://ochi.local").pathname === "/";
}

const tabRouteAvailable = () => platform.os === "web" && host.available();

async function readLastChat(owner: string | null): Promise<AppRoute | null> {
  if (!owner || !tabRouteAvailable()) return null;
  try {
    const saved = await host.call("ochi.tabRoute", { action: "get" }) as { owner?: unknown; path?: unknown } | null;
    if (!saved || saved.owner !== owner || typeof saved.path !== "string") return null;
    const route = parsePathToRoute(saved.path);
    return route.page === "chat" || route.page === "bot_chat" || route.page === "bot_group" ? route : null;
  } catch (reason) {
    logFailure("Reading the last chat")(reason);
    return null;
  }
}

/** Web and desktop use the Web layout. The native stack retains its chat and
 * sidebar under pushed destinations so a back gesture restores both. */
export function AppShell(props: AppShellProps) {
  const initialRoute = (): AppRoute => {
    if (platform.os === "web") {
      return parsePathToRoute(UrlScheme.url());
    }
    return { page: "chat" };
  };

  const initial = initialRoute();
  const route = signal<AppRoute>(initial.page === "settings" ? { page: "chat" } : initial);
  const settingsRoute = signal<Extract<AppRoute, { page: "settings" }> | null>(initial.page === "settings" ? initial : null);
  const nativeChat = signal<AppRoute>({ page: "chat" });
  const nativeStack = createNavStack([0]);
  const nativePages = new Map<number, Signal<AppRoute>>([[0, nativeChat]]);
  let nextNativePage = 0;
  let adminReturn: AppRoute | null = null;
  let adminReturnOwner: string | null = null;
  const sidebarWidth = signal<number>(DEFAULT_SIDEBAR_WIDTH);
  const sidebarCollapsed = signal<boolean>(false);
  const drawerOpen = signal<boolean>(false);
  const searchOpen = signal<boolean>(false);
  const downloadsOpen = signal<boolean>(false);
  const computerDockOpen = signal<boolean>(false);
  const computerWindowOpen = signal<boolean>(false);
  const computerAssistantId = signal<string | null>(null);

  const threads = signal<SidebarThreadSummary[]>([]);
  const threadsCursor = signal<string | null>(null);
  const loadingMore = signal(false);
  const bots = signal<SidebarBotEntry[]>([]);
  const projects = signal<SidebarProjectSummary[]>([]);
  const routines = signal<SidebarRoutineSummary[]>([]);
  const loadingThreads = signal<boolean>(false);
  let threadsRevision = 0;
  // Counts explicit and browser navigation, and a page keeping its route for a first send,
  // so the startup restore never overrides them.
  let navigationRevision = 0;

  let draftCounter = 0;

  const isCompact = computed(() => windowSize().width < WIDE_BREAKPOINT);
  const paper = computed(() => !isNativeMobile && !isCompact() && canvasMode() === "paper" && route().page !== "admin");
  const compactWebDrawerWidth = computed(() => Math.min(300, windowSize().width * 0.86));
  const canDockSideBySide = computed(() => windowSize().width >= (isNativeMobile ? WIDE_BREAKPOINT : DOCK_SIDE_BY_SIDE_BREAKPOINT));
  const clientUpdateNotice = () => platform.os === "android" && route().page !== "settings" && keyboardFrame().height === 0
    ? androidUpdateNotice()
    : null;
  const createBot = () => navigate({ page: "bots", create: true });

  // Mobile uses the fixed width and rail from the Expo layout.
  effect(() => {
    if (isNativeMobile) return;
    void Storage.getItem(STORAGE_SIDEBAR_WIDTH).then((w) => {
      if (w) {
        const parsed = Number(w);
        if (Number.isFinite(parsed) && parsed >= 220 && parsed <= 340) {
          sidebarWidth.set(parsed);
        }
      }
    }).catch(logFailure("Reading the sidebar width"));
  });

  const navigate = (next: AppRoute, options?: NavigateOptions) => {
    navigationRevision += 1;
    if (isNativeMobile) {
      const active = nativeStack.routes().at(-1) ?? 0;
      const current = nativePages.get(active);
      route.set(next);
      if (next.page === "chat" && !next.projectId) {
        nativeChat.set(next);
        nativeStack.popToRoot();
        drawerOpen.set(false);
      } else if (active !== 0 && current && next.page === current().page
        && (routeToPath(next) === routeToPath(current()) || next.page === "admin")) {
        current.set(next);
      } else {
        const id = ++nextNativePage;
        nativePages.set(id, signal(next));
        if (active !== 0 && options?.replace) nativeStack.replace(id);
        else nativeStack.push(id);
      }
      return;
    }

    if (next.page === "settings") {
      settingsRoute.set(next);
      return;
    }
    // Leaving an open chat for home is New chat, including after deleting that chat.
    const leaving = route();
    if (next.page === "chat" && !next.threadId && !next.projectId && leaving.page === "chat" && leaving.threadId) {
      forgetSelectedChat();
    }
    if (next.page === "admin" && route().page !== "admin") {
      adminReturn = route();
      adminReturnOwner = lastChatOwner();
    }
    if (next.page === "bots" || next.page === "projects" || next.page === "routines" || next.page === "admin") {
      closeComputerDock();
    }
    settingsRoute.set(null);
    route.set(next);
    drawerOpen.set(false);
    if (platform.os === "web") {
      const nextPath = routeToPath(next);
      const current = new URL(UrlScheme.url() ?? "/", "https://ochi.local");
      if (current.pathname + current.search !== nextPath) {
        UrlScheme.setUrl(nextPath, {
          history: options?.replace ? "replace" : "push",
        });
      }
    }
  };

  const openNewChat = () => {
    forgetSelectedChat();
    draftCounter += 1;
    navigate({ page: "chat", threadId: null, draftId: `draft:${draftCounter}` });
  };

  const toggleSidebar = () => {
    if (isNativeMobile && nativeStack.routes().length > 1) {
      nativeStack.pop();
      return;
    }
    if (isCompact()) {
      drawerOpen.update((v) => !v);
      return;
    }
    sidebarCollapsed.update((collapsed) => !collapsed);
  };

  const closeComputerDock = () => {
    computerDockOpen.set(false);
  };

  const openComputer = (assistantId?: string | null) => {
    computerAssistantId.set(assistantId ?? null);
    if (isCompact() && isNativeMobile) {
      navigate({ page: "computer", assistantId: assistantId ?? null });
      return;
    }
    if (desktopAvailable && computerWindowOpen()) {
      Window.get("computer")?.focus();
      return;
    }
    computerDockOpen.set(true);
  };
  const toggleComputerDock = () => {
    if (computerDockOpen()) closeComputerDock();
    else {
      drawerOpen.set(false);
      openComputer();
    }
  };

  const popOutComputerWindow = () => {
    if (!desktopAvailable) return;
    computerDockOpen.set(false);
    computerWindowOpen.set(true);
  };

  const loadThreads = async (append = false) => {
    if (!isAuthenticated()) return;
    const cursor = append ? threadsCursor() : null;
    if (append && (!cursor || loadingMore() || loadingThreads())) return;
    const revision = append ? threadsRevision : ++threadsRevision;
    if (append) loadingMore.set(true);
    else {
      loadingMore.set(false);
      loadingThreads.set(true);
    }
    try {
      const query = new URLSearchParams({ kind: "direct", limit: String(THREAD_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await transport.get<{ items: SidebarThreadSummary[]; next_cursor?: string | null }>(
        `/api/v1/threads?${query}`,
      );
      if (revision !== threadsRevision) return;
      if (append) {
        const ids = new Set(threads().map(({ id }) => id));
        threads.update((items) => [...items, ...(page?.items ?? []).filter(({ id }) => !ids.has(id))]);
      } else {
        threads.set(page?.items ?? []);
      }
      threadsCursor.set(page?.next_cursor ?? null);
    } catch (reason) {
      // Keep the previous list on transient failures.
      logFailure("Loading conversations")(reason);
    } finally {
      if (revision === threadsRevision) {
        if (append) loadingMore.set(false);
        else loadingThreads.set(false);
      }
    }
  };
  const refreshThreads = () => loadThreads();

  const liveStatus = (item: RawBotDto | RawBotGroupDto) => {
    if (item.waiting || item.run_status === "waiting_user") return "waiting";
    if (item.run_status === "running" || item.run_status === "queued" || item.run_status === "cancelling" || item.run_status === "waiting_resource") return "running";
    return item.live_status ?? null;
  };

  const refreshSidebarData = async () => {
    if (!isAuthenticated()) return;
    const [botsRes, groupsRes, projectsRes, routinesRes, speechRes] = await Promise.allSettled([
      transport.get<{ items?: RawBotDto[] } | RawBotDto[]>("/api/v1/bots"),
      transport.get<{ items?: RawBotGroupDto[] } | RawBotGroupDto[]>("/api/v1/bot-groups"),
      transport.get<{ items?: SidebarProjectSummary[] } | SidebarProjectSummary[]>("/api/v1/projects"),
      transport.get<{ items?: SidebarRoutineSummary[] } | SidebarRoutineSummary[]>("/api/v1/routines"),
      transport.get<{ dictation?: boolean; read_aloud?: boolean }>("/api/v1/speech/capabilities"),
    ]);
    // Each section keeps what it had when its own request fails.
    for (const result of [botsRes, groupsRes, projectsRes, routinesRes, speechRes]) {
      if (result.status === "rejected") logFailure("Refreshing the sidebar")(result.reason);
    }

    const mergedBots: SidebarBotEntry[] = [];
    if (botsRes.status === "fulfilled" && botsRes.value) {
      const list = Array.isArray(botsRes.value) ? botsRes.value : botsRes.value.items ?? [];
      for (const b of list) {
        mergedBots.push({
          kind: "bot",
          id: b.id,
          name: b.name,
          avatar: b.avatar,
          description: b.description,
          threadId: b.direct_thread_id,
          lastMessage: b.last_message_preview,
          waitingKind: b.waiting_kind,
          liveStatus: liveStatus(b),
          updatedAt: b.last_activity_at ?? b.updated_at,
          archived: Boolean(b.archived_at),
        });
      }
    }
    if (groupsRes.status === "fulfilled" && groupsRes.value) {
      const list = Array.isArray(groupsRes.value) ? groupsRes.value : groupsRes.value.items ?? [];
      const avatars = new Map(mergedBots.map((bot) => [bot.id, bot.avatar]));
      for (const g of list) {
        mergedBots.push({
          kind: "group",
          id: g.id,
          name: g.name ?? g.title ?? "",
          members:
            g.members ??
            (g.member_assistant_ids ?? []).map((id) => ({ id, avatar: avatars.get(id) })),
          lastMessage: g.last_message_preview,
          waitingKind: g.waiting_kind,
          excerptBotName: g.excerpt_bot_name,
          liveStatus: liveStatus(g),
          updatedAt: g.last_activity_at ?? g.updated_at,
        });
      }
    }
    mergedBots.sort((a, b) => {
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return tb - ta;
    });
    bots.set(mergedBots);

    if (projectsRes.status === "fulfilled" && projectsRes.value) {
      const list = Array.isArray(projectsRes.value)
        ? projectsRes.value
        : projectsRes.value.items ?? [];
      projects.set(list);
    }
    if (routinesRes.status === "fulfilled" && routinesRes.value) {
      const list = Array.isArray(routinesRes.value)
        ? routinesRes.value
        : routinesRes.value.items ?? [];
      routines.set(list);
    }
    if (speechRes.status === "fulfilled" && speechRes.value) {
      setServerSpeechSettings({
        dictation_enabled: Boolean(speechRes.value.dictation),
        read_aloud_enabled: Boolean(speechRes.value.read_aloud),
      });
    }
  };

  // Load sidebar datasets when authenticated.
  effect(() => {
    if (isAuthenticated()) {
      void refreshThreads();
      void refreshSidebarData();
    }
  });

  // Web browser back/forward URL synchronization.
  effect(() => {
    if (platform.os !== "web") return;
    const syncRoute = (url: string | null) => {
      const requested = parsePathToRoute(url);
      if (requested.page === "settings") {
        navigationRevision += 1;
        settingsRoute.set(requested);
      }
      else {
        const samePage = routeToPath(requested) === routeToPath(route());
        if (samePage && !settingsRoute()) return;
        navigationRevision += 1;
        settingsRoute.set(null);
        if (!samePage) route.set(requested);
      }
      drawerOpen.set(false);
    };
    const stopChange = UrlScheme.on("change", () => syncRoute(UrlScheme.url()));
    const stopOpen = UrlScheme.on("open", ({ url }) => syncRoute(url));
    return () => {
      stopChange();
      stopOpen();
    };
  });

  // Desktop application menu bar & window reopen handling.
  effect(() => {
    if (!desktopAvailable) return;
    // Track locale reactively so native menu labels update immediately on language switch.
    void activeLocale();

    Menu.setApplicationMenu([
      {
        label: OchiInfo.appName(),
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: t("settings.title"),
            shortcut: "mod+,",
            onSelect: () => navigate({ page: "settings" }),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: t("chat.chats"),
        submenu: [
          {
            label: t("chat.new"),
            shortcut: "mod+n",
            onSelect: () => openNewChat(),
          },
          {
            label: t("nav.sidebar.search"),
            shortcut: "mod+k",
            onSelect: () => searchOpen.set(true),
          },
          { type: "separator" },
          {
            label: t("computer.title"),
            onSelect: () => {
              computerWindowOpen.set(true);
              Window.get("computer")?.focus();
            },
          },
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: t("common.edit"),
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: t("nav.sidebar.collapse"),
        submenu: [
          {
            label: sidebarCollapsed()
              ? t("nav.sidebar.expand")
              : t("nav.sidebar.collapse"),
            shortcut: "mod+b",
            onSelect: () => toggleSidebar(),
          },
          { type: "separator" },
          { role: "toggleFullScreen" },
          { role: "minimize" },
        ],
      },
    ]);

    const stopReopen = Application.on("reopen", () => {
      Window.get("main")?.show();
      Window.get("main")?.focus();
    });

    return () => {
      stopReopen();
    };
  });

  // Cross-platform keyboard shortcuts (Web + Desktop).
  effect(() => {
    if (isNativeMobile) return;
    const unbindSearch = keymap.bind("mod+k", () => searchOpen.set(true), { when: "always", overFocused: true });
    const unbind = keymap.bind({
      "mod+n": () => openNewChat(),
      "mod+b": () => toggleSidebar(),
      "mod+,": () => navigate({ page: "settings" }),
    });
    return () => {
      unbindSearch();
      unbind();
    };
  });

  // Android hardware back button handling.
  effect(() => {
    if (platform.os !== "android") return;
    const stop = BackHandler.on("press", () => {
      if (searchOpen()) {
        searchOpen.set(false);
        return true;
      }
      if (nativeStack.routes().length > 1) return false;
      if (drawerOpen()) {
        drawerOpen.set(false);
        return true;
      }
      if (computerDockOpen()) {
        computerDockOpen.set(false);
        return true;
      }
      return false;
    });
    return () => stop();
  });

  // Compute effective sidebar collapse and Computer dock width on wide viewports
  // (keep at least 320pt per pane, 50/50 split capped at 520pt).
  const effectiveSidebarCollapsed = computed(() => {
    if (isCompact()) return false;
    if (sidebarCollapsed()) return true;
    return isNativeMobile && computerDockOpen()
      && windowSize().width - NATIVE_SIDEBAR_WIDTH < 640
      && windowSize().width - NATIVE_RAIL_WIDTH >= 640;
  });
  const nativeSidebarWidth = computed(() => (effectiveSidebarCollapsed() ? NATIVE_RAIL_WIDTH : NATIVE_SIDEBAR_WIDTH) + safeArea().left);
  const dockPaneWidth = computed(() => {
    if (!computerDockOpen() || isCompact()) return 0;
    const width = windowSize().width;
    if (!isNativeMobile) return Math.min(520, width - 96);
    const remaining = Math.max(0, width - nativeSidebarWidth() - safeArea().right);
    return Math.min(520, Math.floor(remaining / 2));
  });
  const sideBySideDock = computed(() => canDockSideBySide() && (!isNativeMobile || dockPaneWidth() >= 320));

  const closeSettings = () => {
    if (isNativeMobile) nativeStack.pop();
    else settingsRoute.set(null);
  };
  const closeAdmin = () => {
    if (isNativeMobile) {
      nativeStack.pop();
      return;
    }
    const owner = lastChatOwner();
    if (adminReturn && adminReturnOwner === owner) {
      navigate(adminReturn);
      return;
    }
    void readLastChat(owner).then((saved) => {
      // The account may have changed while the stored route was loading.
      navigate(saved && lastChatOwner() === owner ? saved : { page: "chat" });
    });
  };

  // Remember the last chat, Bot or group in this tab (Web) and forget it on sign-out.
  let hadSessionUser = false;
  effect(() => {
    if (isNativeMobile || !tabRouteAvailable()) return;
    const owner = lastChatOwner();
    const current = route();
    if (!owner) {
      if (hadSessionUser) void host.call("ochi.tabRoute", { action: "clear" }).catch(logFailure("Clearing the tab route"));
      hadSessionUser = false;
      return;
    }
    hadSessionUser = true;
    if (current.page === "chat" || current.page === "bot_chat" || current.page === "bot_group") {
      void host.call("ochi.tabRoute", { action: "set", owner, path: routeToPath(current) })
        .catch(logFailure("Saving the tab route"));
    }
  });

  effect(() => {
    if (platform.os !== "web") return;
    const owner = lastChatOwner();
    const current = route();
    if (owner && current.page === "chat" && current.threadId) {
      void Storage.setItem(selectedChatKey(owner), current.threadId).catch(logFailure("Saving the selected chat"));
    }
  });

  // Starting at `/` reopens that chat once the server confirms this account still owns it.
  // The address is untouched until then; a deleted or foreign chat is dropped and home stays.
  const restoreSelectedChat = async () => {
    const owner = lastChatOwner();
    if (platform.os !== "web" || !owner || !atHomeAddress(UrlScheme.url())) return;
    const revision = navigationRevision;
    const current = () => revision === navigationRevision && owner === lastChatOwner();
    const key = selectedChatKey(owner);
    try {
      const threadId = await Storage.getItem(key);
      if (!threadId || !current()) return;
      const thread = await transport.get<SidebarThreadSummary>(`/api/v1/threads/${encodeURIComponent(threadId)}`);
      if (!current()) return;
      if (thread.kind === "direct") navigate({ page: "chat", threadId }, { replace: true });
      else await Storage.removeItem(key);
    } catch (reason) {
      // Other failures keep the selection for the next start.
      if (current() && reason instanceof OchiApiError && (reason.status === 403 || reason.status === 404)) {
        await Storage.removeItem(key).catch(logFailure("Forgetting the selected chat"));
      } else {
        logFailure("Restoring the selected chat")(reason);
      }
    }
  };
  effect(() => untracked(() => void restoreSelectedChat()));

  // A signed-in member who opens Administration is sent back to chat; the page itself
  // still refuses non-administrators.
  effect(() => {
    if (isNativeMobile) return;
    const user = sessionUser();
    if (route().page === "admin" && user && user.role !== "admin") {
      navigate({ page: "chat" }, { replace: true });
    }
  });

  const sharedPageProps = <P extends AppRoute["page"]>(
    page: P,
    source: Accessor<AppRoute>,
  ): PageComponentProps<Extract<AppRoute, { page: P }>> => {
    let lastRoute = untracked(source) as Extract<AppRoute, { page: P }>;
    const currentForPage = () => {
      const next = source();
      if (next.page === page) {
        lastRoute = next as Extract<AppRoute, { page: P }>;
      }
      return lastRoute;
    };
    return {
      get route() {
        return currentForPage();
      },
      get activeId() {
        return routeActiveId(currentForPage());
      },
      onNavigate: navigate,
      onKeepRoute: () => {
        navigationRevision += 1;
      },
      onOpenComputer: openComputer,
      onCloseComputer: closeComputerDock,
      computerDockOpen: () => computerDockOpen(),
      onToggleSidebar: toggleSidebar,
      onOpenSearch: () => searchOpen.set(true),
      onRefreshThreads: () => void refreshThreads(),
      onRefreshSidebarData: () => void refreshSidebarData(),
      onCloseSettings: closeSettings,
      onCloseAdmin: closeAdmin,
      get threads() {
        return threads();
      },
      get bots() {
        return bots();
      },
    };
  };

  const renderFallbackPage = (current: AppRoute): JSX.Element => {
    if (current.page === "computer") {
      return (
        <ComputerDockContent
          assistantId={current.assistantId}
          onPopOut={desktopAvailable ? popOutComputerWindow : undefined}
          onClose={() => navigate({ page: "chat" })}
        />
      );
    }
    return (
      <View class="flex-1 bg-background">
        <If when={isCompact()}>
          <View
            class="h-12 flex-row items-center justify-between px-3 border-b border-border bg-raised"
            style={{ paddingTop: safeArea().top }}
          >
            <IconButton
              icon="menu"
              size="sm"
              accessibilityLabel={t("nav.sidebar.open")}
              onPress={() => drawerOpen.set(true)}
            />
            <Text class="text-[14px] font-semibold text-foreground">
              {pageHeading(current)}
            </Text>
            <View class="w-7" />
          </View>
        </If>
        <View class="flex-1 items-center justify-center">
          <EmptyState
            icon={
              current.page === "bots" ||
              current.page === "bot_chat" ||
              current.page === "bot_group"
                ? "bot"
                : current.page === "projects"
                  ? "folder"
                  : current.page === "routines"
                    ? "clock"
                    : current.page === "memory"
                      ? "brain"
                      : current.page === "admin"
                        ? "shield"
                        : "settings"
            }
            title={pageHeading(current)}
            action={
              <Button
                variant="secondary"
                icon="arrow-left"
                label={t("admin.backToChat")}
                onPress={() => navigate({ page: "chat" })}
              />
            }
          />
        </View>
      </View>
    );
  };

  function renderPage<P extends AppRoute["page"]>(page: P, source: Accessor<AppRoute>): JSX.Element {
    const component = props.slots[page] as ((value: PageComponentProps<Extract<AppRoute, { page: P }>>) => JSX.Element) | undefined;
    return component ? component(sharedPageProps(page, source)) : renderFallbackPage(source());
  }

  const webPageKey = computed(() => {
    const current = route();
    if (current.page === "bot_chat" || current.page === "bot_group") return `${current.page}:${routeActiveId(current)}`;
    return current.page;
  });

  const renderActiveRoute = () => {
    if (isNativeMobile) return untracked(() => renderPage("chat", nativeChat));
    // A new page only when the key changes; route updates within it flow through its props.
    return <Each of={[webPageKey()]}>{() => untracked(() => renderPage(route().page, route))}</Each>;
  };

  const nativePageChanged = (ids: readonly number[]) => {
    const active = ids.at(-1) ?? 0;
    const top = nativePages.get(active);
    if (active === 0) route.set(nativeChat());
    else if (top) route.set(top());
    for (const id of nativePages.keys()) {
      if (!ids.includes(id)) nativePages.delete(id);
    }
  };

  cleanup(() => {
    if (desktopAvailable) {
      Menu.setApplicationMenu(null);
    }
  });

  const openSearch = () => searchOpen.set(true);
  const closeDrawer = () => drawerOpen.set(false);
  const webDrawerVisible = () => isCompact() && drawerOpen();
  const webDrawerPainted = signal(false);
  const duration = (kind: "slow" | "slower") => reduceMotion() || preferences().ui.reduced_motion ? 0 : lookMetrics().motion[kind];

  effect(() => {
    if (isNativeMobile) return;
    if (webDrawerVisible()) {
      webDrawerPainted.set(true);
      return;
    }
    const time = isCompact() ? duration("slower") : 0;
    if (time && untracked(webDrawerPainted)) {
      const timer = setTimeout(() => webDrawerPainted.set(false), time);
      return () => clearTimeout(timer);
    }
    webDrawerPainted.set(false);
  });
  effect(() => {
    if (isNativeMobile || !webDrawerVisible() || searchOpen() || settingsRoute() || downloadsOpen()) return;
    return keymap.bind("escape", closeDrawer, { when: "always" });
  });

  const webSidebar = () => (
    <Sidebar
      route={route()}
      collapsed={effectiveSidebarCollapsed()}
      compact={isCompact()}
      drawerHidden={isCompact() && !webDrawerVisible()}
      paper={paper()}
      width={isCompact() ? compactWebDrawerWidth() : sidebarWidth()}
      threads={threads()}
      bots={bots()}
      loadingThreads={loadingThreads()}
      searchActive={searchOpen()}
      computerActive={computerDockOpen()}
      moreAvailable={threadsCursor() !== null}
      moreLoading={loadingMore()}
      onLoadMore={() => void loadThreads(true)}
      onToggleCollapse={toggleSidebar}
      onResize={(next) => {
        sidebarWidth.set(next);
        void Storage.setItem(STORAGE_SIDEBAR_WIDTH, String(next)).catch(logFailure("Saving the sidebar width"));
      }}
      onResetWidth={() => {
        sidebarWidth.set(DEFAULT_SIDEBAR_WIDTH);
        void Storage.setItem(STORAGE_SIDEBAR_WIDTH, String(DEFAULT_SIDEBAR_WIDTH)).catch(logFailure("Saving the sidebar width"));
      }}
      onNavigate={navigate}
      onCreateBot={createBot}
      onNewChat={openNewChat}
      onOpenSearch={openSearch}
      onOpenComputer={toggleComputerDock}
      onOpenDownloads={() => downloadsOpen.set(true)}
      onRefreshThreads={refreshThreads}
      onCloseDrawer={isCompact() ? closeDrawer : undefined}
    />
  );

  const computer = () => (
    <ComputerDockContent
      assistantId={computerAssistantId()}
      obscured={searchOpen() || downloadsOpen() || settingsRoute() !== null}
      onPopOut={desktopAvailable ? popOutComputerWindow : undefined}
      onClose={closeComputerDock}
    />
  );
  const sheetStyle = () => paper() ? {
    borderRadius: lookMetrics().radius.xl,
    boxShadow: `0 0 0 1px ${legacyPalette(activeLook()).colors.line}, ${legacyPalette(activeLook()).shadow.sheet}`,
  } : undefined;

  const workspace = () => (
    <View class="flex-1 flex-row min-w-0 overflow-hidden" style={{
      padding: paper() ? 8 : 0,
      gap: paper() ? 8 : 0,
    }}>
      <If when={!isNativeMobile && route().page !== "admin"}>
        <If when={isCompact()}>
          <Pressable class="absolute inset-0 z-20 bg-scrim" style={{
            opacity: webDrawerVisible() ? 1 : 0,
            pointerEvents: webDrawerVisible() ? "auto" : "none",
            transitionProperty: "opacity", transitionDuration: duration("slow"),
          }} accessibilityLabel={t("chat.closeSidebar")} disabled={!webDrawerVisible()} onPress={closeDrawer} />
        </If>
        <View
          class={isCompact() ? "absolute left-0 top-0 bottom-0 z-30" : "h-full shrink-0"}
          style={{
            transform: [{ translateX: isCompact() && !webDrawerVisible() ? -compactWebDrawerWidth() * 1.02 : 0 }],
            visibility: !isCompact() || webDrawerVisible() || webDrawerPainted() ? "visible" : "hidden",
            pointerEvents: !isCompact() || webDrawerVisible() ? "auto" : "none",
            boxShadow: webDrawerVisible() ? legacyPalette(activeLook()).shadow.modal : undefined,
            transitionProperty: "transform", transitionDuration: duration("slower"),
            transitionTimingFunction: `cubic-bezier(${lookMetrics().motion.easeOut.join(",")})`,
          }}
          accessibilityElementsHidden={isCompact() && !webDrawerVisible()}
          importantForAccessibility={isCompact() && !webDrawerVisible() ? "no-hide-descendants" : "auto"}
        >
          {webSidebar()}
        </View>
      </If>
      <View class="flex-1 min-w-0 overflow-hidden bg-background" style={sheetStyle()}>
        {renderActiveRoute()}
      </View>
      <If when={computerDockOpen() && route().page !== "admin"}>
        <View class={sideBySideDock() ? "h-full shrink-0 overflow-hidden bg-background" : "absolute z-10 overflow-hidden bg-background"} style={{
          width: sideBySideDock() ? dockPaneWidth() : isNativeMobile || isCompact() ? undefined : Math.min(520, windowSize().width - 96),
          left: sideBySideDock() ? undefined : isNativeMobile ? nativeSidebarWidth() : isCompact() ? 0 : undefined,
          right: sideBySideDock() ? undefined : paper() ? 8 : 0,
          top: sideBySideDock() ? undefined : paper() ? 8 : 0,
          bottom: sideBySideDock() ? undefined : paper() ? 8 : 0,
          ...sheetStyle(),
        }}>
          {computer()}
        </View>
      </If>
    </View>
  );
  const rootNativePage = () => (
    <NativeDrawerFrame
      compact={isCompact()}
      enabled={nativeStack.routes().length === 1 && !searchOpen() && !computerDockOpen()}
      open={drawerOpen()}
      wideWidth={nativeSidebarWidth()}
      onOpenChange={drawerOpen.set}
      drawer={
        <NativeSidebar
          route={nativeChat()}
          width={isCompact() ? nativeDrawerWidth() : nativeSidebarWidth()}
          wide={!isCompact()}
          rail={effectiveSidebarCollapsed()}
          enabled={nativeStack.routes().length === 1 && (!isCompact() || drawerOpen())}
          computerOpen={computerDockOpen()}
          threads={threads()}
          bots={bots()}
          loading={loadingThreads()}
          loadingMore={loadingMore()}
          onLoadMore={() => void loadThreads(true)}
          onRefresh={refreshThreads}
          onNavigate={navigate}
          onNewChat={openNewChat}
          onSearch={openSearch}
          onComputer={toggleComputerDock}
          onToggle={toggleSidebar}
          onDeleted={(id) => {
            const current = nativeChat();
            if (current.page === "chat" && current.threadId === id) openNewChat();
          }}
        />
      }
    >
      {workspace()}
    </NativeDrawerFrame>
  );

  return (
    <View class="flex-1 bg-backdrop">
      <Head title={route().page === "chat" ? OchiInfo.appName() : `${pageHeading(route())} · ${OchiInfo.appName()}`} lang={activeLocale()} />
      {isNativeMobile ? (
        <NavStack class="flex-1" state={nativeStack} onChange={({ routes }) => nativePageChanged(routes)}>
          {(id) => <NavPage headerVisible={false} class="flex-1 bg-background">
            {id === 0 ? rootNativePage() : (() => {
              const page = nativePages.get(id);
              return page ? untracked(() => renderPage(page().page, page)) : null;
            })()}
          </NavPage>}
        </NavStack>
      ) : workspace()}

      <If when={clientUpdateNotice()}>
        {(release) => (
          // In flow below the pages, so navigation, headers and scroll
          // content keep their own space; the strip owns the bottom inset.
          <View class="flex-row items-center bg-raised border-border" style={{
            borderTopWidth: nativeHairline(),
            paddingLeft: safeArea().left,
            paddingRight: safeArea().right,
            paddingBottom: safeArea().bottom,
          }}>
            <Pressable class="flex-1 flex-row items-center gap-2.5 px-3.5 py-2 active:bg-hover"
              accessibilityLabel={t("updates.view")}
              onPress={() => navigate({ page: "settings", section: "updates" })}>
              <Icon name="download" size={19} />
              <View class="flex-1">
                <Text class="text-foreground" style={nativeTextStyle(14, "medium")}>
                  {t("updates.available", { version: release().version_name })}
                </Text>
                <Text class="text-muted-foreground" style={nativeTextStyle(12)}>{t("updates.view")}</Text>
              </View>
            </Pressable>
            <IconButton icon="x" accessibilityLabel={t("common.close")} size="lg" class="min-h-12 w-11" onPress={dismissAndroidUpdateNotice} />
          </View>
        )}
      </If>

      <If when={!isNativeMobile}>
        <If when={settingsRoute()}>
          {(settings) => untracked(() => renderPage("settings", settings))}
        </If>
      </If>

      <ComputerWindowHost open={computerWindowOpen()} assistantId={computerAssistantId()} onClose={() => computerWindowOpen.set(false)} />
      <SessionSearchModal
        open={searchOpen()}
        sidebarExpanded={isCompact() ? drawerOpen() : !effectiveSidebarCollapsed()}
        threads={threads()}
        bots={bots()}
        projects={projects()}
        routines={routines()}
        loading={loadingThreads()}
        onNavigate={navigate}
        onNewChat={openNewChat}
        onOpenComputer={() => openComputer()}
        onToggleSidebar={toggleSidebar}
        onClose={() => searchOpen.set(false)}
      />
      <ClientDownloadsDialog open={downloadsOpen()} onClose={() => downloadsOpen.set(false)} />
    </View>
  );
}
