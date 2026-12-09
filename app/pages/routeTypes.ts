import type { JSX } from "nsh";

/**
 * Handoff context passed when transitioning from an ordinary Session into a Bot chat.
 */
export interface BotHandoffDraft {
  sourceThreadId: string;
  sourceTitle?: string;
  prompt: string;
  sourceMessageIds: string[];
  excerpts: { id: string; role: string; text: string }[];
  attachmentIds: string[];
}

/**
 * Canonical route union shared across the Ochi NSH application shell and all feature pages.
 *
 * Sibling pages (Bots, Projects, Routines, Computer, Memory, Settings, Admin) consume
 * `AppRoute` and `PageComponentProps` so they plug directly into `AppShell`.
 */
export type AppRoute =
  | { page: "chat"; threadId?: string | null; projectId?: string | null; draftId?: string }
  | { page: "bots"; create?: boolean }
  | { page: "bot_chat"; botId: string; openPanel?: boolean; handoff?: BotHandoffDraft }
  | { page: "bot_group"; groupId: string }
  | { page: "projects"; projectId?: string | null }
  | { page: "routines"; routineId?: string | null; runId?: string | null }
  | { page: "computer"; assistantId?: string | null }
  | { page: "memory" }
  | { page: "settings"; section?: string }
  | { page: "admin"; section?: string };

export type AppRoutePage = AppRoute["page"];

/** Lightweight thread item rendered in sidebar history and command search. */
export interface SidebarThreadSummary {
  id: string;
  kind: "direct" | "bot_direct" | "bot_group";
  assistant_id?: string | null;
  project_id?: string | null;
  title: string;
  title_source?: string;
  model_id?: string | null;
  effort?: string;
  workspace_path?: string;
  computer_enabled?: boolean;
  memory_enabled?: boolean;
  pinned_at?: string | null;
  created_at: string;
  updated_at: string;
  latest_run_status?: string | null;
  active_run_id?: string | null;
  queued_count?: number;
  member_assistant_ids?: string[];
  excerpt?: string | null;
  project_name?: string | null;
}

/** Lightweight Bot or Bot-group entry displayed in the sidebar Bots section (top 6 recent). */
export interface SidebarBotEntry {
  kind: "bot" | "group";
  id: string;
  name: string;
  avatar?: string | null;
  description?: string | null;
  threadId?: string | null;
  members?: { id: string; avatar?: string | null }[];
  lastMessage?: string | null;
  waitingKind?: string | null;
  excerptBotName?: string | null;
  liveStatus?: "running" | "waiting" | null;
  updatedAt?: string | null;
  archived?: boolean;
}

/** Lightweight project entry surfaced in the command palette and sidebar. */
export interface SidebarProjectSummary {
  id: string;
  name: string;
  description?: string | null;
}

/** Lightweight routine entry surfaced in the command palette. */
export interface SidebarRoutineSummary {
  id: string;
  name: string;
  enabled?: boolean;
}

/** Navigation options supported by `onNavigate`. */
export interface NavigateOptions {
  /** Replace browser history entry instead of pushing (Web only). */
  replace?: boolean;
}

/**
 * Standard props passed by `AppShell` to every mounted page component.
 * Sibling pages built in parallel implement this signature to integrate seamlessly.
 */
export interface PageComponentProps<R extends AppRoute = AppRoute> {
  route: R;
  /** Active entity ID for the current route (threadId, botId, groupId, projectId, routineId). */
  activeId: string | null;
  /** Navigate to any destination in the application. */
  onNavigate: (next: AppRoute, options?: NavigateOptions) => void;
  /** The page began creating a chat here; a pending startup restore must not replace it. */
  onKeepRoute?: () => void;
  /** Open the Computer pane (docked on wide screens, sheet/fullscreen on compact, or pop-out on desktop). */
  onOpenComputer: (assistantId?: string | null) => void;
  /** Close the docked Computer pane (keeps mutual exclusion with right-hand side panels like Bot settings). */
  onCloseComputer?: () => void;
  /** Whether the Computer dock is currently open (allows right-hand panels to stay mutually exclusive). */
  computerDockOpen?: () => boolean;
  /** Toggle or open the navigation sidebar/drawer. */
  onToggleSidebar: () => void;
  /** Open the global Cmd/Ctrl+K command & session search palette. */
  onOpenSearch: () => void;
  /** Notify the shell that the thread list changed (e.g., created, renamed, pinned, deleted). */
  onRefreshThreads: () => void;
  /** Notify the shell that bots/projects/routines metadata changed. */
  onRefreshSidebarData: () => void;
  onCloseSettings?: () => void;
  onCloseAdmin?: () => void;
  /** Currently cached sidebar threads (available for quick lookups & handoffs). */
  threads: readonly SidebarThreadSummary[];
  /** Currently cached sidebar bots/groups (available for handoff banners & mentions). */
  bots: readonly SidebarBotEntry[];
}

export type PageComponent<R extends AppRoute = AppRoute> = (
  props: PageComponentProps<R>,
) => JSX.Element;

/**
 * Optional registry of feature page components mounted by `AppShell`.
 * Routes without a registered component render a clean localized fallback panel
 * until sibling pages are wired in.
 */
export interface RouteSlotMap {
  chat?: PageComponent<Extract<AppRoute, { page: "chat" }>>;
  bots?: PageComponent<Extract<AppRoute, { page: "bots" }>>;
  bot_chat?: PageComponent<Extract<AppRoute, { page: "bot_chat" }>>;
  bot_group?: PageComponent<Extract<AppRoute, { page: "bot_group" }>>;
  projects?: PageComponent<Extract<AppRoute, { page: "projects" }>>;
  routines?: PageComponent<Extract<AppRoute, { page: "routines" }>>;
  computer?: PageComponent<Extract<AppRoute, { page: "computer" }>>;
  memory?: PageComponent<Extract<AppRoute, { page: "memory" }>>;
  settings?: PageComponent<Extract<AppRoute, { page: "settings" }>>;
  admin?: PageComponent<Extract<AppRoute, { page: "admin" }>>;
}

/** Extracts the active primary identifier from any `AppRoute`. */
export function routeActiveId(route: AppRoute): string | null {
  switch (route.page) {
    case "chat":
      return route.threadId ?? null;
    case "bot_chat":
      return route.botId;
    case "bot_group":
      return route.groupId;
    case "projects":
      return route.projectId ?? null;
    case "routines":
      return route.routineId ?? null;
    case "computer":
      return route.assistantId ?? null;
    default:
      return null;
  }
}

/** Serializes an `AppRoute` into a clean relative path for Web URL/history sync. */
export function routeToPath(route: AppRoute): string {
  switch (route.page) {
    case "chat":
      return route.threadId ? `/c/${encodeURIComponent(route.threadId)}` : "/";
    case "bots":
      return "/bots";
    case "bot_chat":
      return route.openPanel
        ? `/bots/${encodeURIComponent(route.botId)}/settings`
        : `/bots/${encodeURIComponent(route.botId)}`;
    case "bot_group":
      return `/bots/groups/${encodeURIComponent(route.groupId)}`;
    case "projects":
      return route.projectId ? `/projects/${encodeURIComponent(route.projectId)}` : "/projects";
    case "routines": {
      if (!route.routineId) return "/tasks";
      const task = `/tasks/${encodeURIComponent(route.routineId)}`;
      return route.runId ? `${task}/runs/${encodeURIComponent(route.runId)}` : task;
    }
    case "computer":
      return route.assistantId
        ? `/computer?assistant=${encodeURIComponent(route.assistantId)}`
        : "/computer";
    case "memory":
      return "/memory";
    case "settings":
      return route.section ? `/settings/${encodeURIComponent(route.section)}` : "/settings";
    case "admin":
      return route.section ? `/admin/${encodeURIComponent(route.section)}` : "/admin";
  }
}

/** Parses a browser URL or path string into an `AppRoute`. */
export function parsePathToRoute(rawUrl: string | null | undefined): AppRoute {
  if (!rawUrl) return { page: "chat" };
  let pathname = rawUrl;
  let searchParams: URLSearchParams | null = null;
  try {
    const parsed = new URL(rawUrl, "https://ochi.local");
    pathname = parsed.pathname;
    searchParams = parsed.searchParams;
  } catch {
    pathname = rawUrl.split("?")[0] || "/";
  }

  const segments = pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

  if (segments.length === 0) {
    return { page: "chat" };
  }

  const [head, second, third, fourth] = segments;
  if (head === "c" || head === "chat") {
    return { page: "chat", threadId: second ?? null };
  }
  if (head === "bots") {
    if (second === "groups" && third) return { page: "bot_group", groupId: third };
    if (!second) return { page: "bots" };
    return {
      page: "bot_chat",
      botId: second,
      openPanel: third === "settings",
    };
  }
  if (head === "groups" && second) {
    return { page: "bot_group", groupId: second };
  }
  if (head === "projects") {
    return { page: "projects", projectId: second ?? null };
  }
  if (head === "routines" || head === "tasks") {
    return { page: "routines", routineId: second ?? null, runId: third === "runs" ? fourth : undefined };
  }
  if (head === "computer") {
    return { page: "computer", assistantId: searchParams?.get("assistant") ?? null };
  }
  if (head === "memory") {
    return { page: "memory" };
  }
  if (head === "settings") {
    return { page: "settings", section: second };
  }
  if (head === "admin") {
    return { page: "admin", section: second };
  }
  return { page: "chat" };
}
