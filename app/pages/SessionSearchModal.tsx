import { Text, View, computed, effect, platform, signal, untracked } from "nsh";
import type { CommandEntry, CommandItem } from "nsh/base";
import { t } from "nsh/i18n";
import { sessionUser, transport } from "../lib/state";
import { OchiCommandPalette } from "../ui";
import {
  SEARCH_DEBOUNCE_MS,
  SessionSearchWeb,
  loadThreadSearchPage,
  normalizeSearchExcerpt,
  type SearchThread,
} from "./SessionSearchWeb";
import type {
  AppRoute,
  SidebarBotEntry,
  SidebarProjectSummary,
  SidebarRoutineSummary,
  SidebarThreadSummary,
} from "./routeTypes";
import { logFailure } from "../lib/log";

export interface SessionSearchModalProps {
  open: boolean;
  sidebarExpanded?: boolean;
  threads: readonly SidebarThreadSummary[];
  bots: readonly SidebarBotEntry[];
  projects: readonly SidebarProjectSummary[];
  routines: readonly SidebarRoutineSummary[];
  loading?: boolean;
  onNavigate: (route: AppRoute) => void;
  onNewChat: () => void;
  onOpenComputer: () => void;
  onToggleSidebar: () => void;
  onClose: () => void;
}

/**
 * Global `Cmd/Ctrl+K` command & session search palette.
 * Jumps directly to threads, Bots, groups, projects, routines, or quick shell actions.
 */
export function SessionSearchModal(props: SessionSearchModalProps) {
  return platform.os === "ios" || platform.os === "android"
    ? <NativeSessionSearch {...props} />
    : <SessionSearchWeb {...props} />;
}

function matchesLocalItem(item: CommandItem, term: string): boolean {
  if (!term) return true;
  if (item.label.toLocaleLowerCase().includes(term)) return true;
  return Boolean(item.keywords?.some((keyword) => keyword.toLocaleLowerCase().includes(term)));
}

function NativeSessionSearch(props: SessionSearchModalProps) {
  const query = signal("");
  const search = computed(() => query().trim());
  const accountKey = computed(() => `${transport.effectiveOrigin}|${sessionUser()?.id ?? ""}`);
  const remoteThreads = signal<SearchThread[]>([]);
  const remoteQuery = signal("");
  const remoteLoading = signal(false);
  const remoteFailed = signal(false);
  let requestSeq = 0;

  effect(() => {
    const open = props.open;
    const account = accountKey();
    const signedIn = Boolean(sessionUser()?.id && transport.effectiveOrigin);
    const value = search();
    const seq = ++requestSeq;

    if (!open) {
      query.set("");
      remoteThreads.set([]);
      remoteQuery.set("");
      remoteLoading.set(false);
      remoteFailed.set(false);
      return;
    }

    if (!value || !signedIn) {
      remoteThreads.set([]);
      remoteQuery.set("");
      remoteLoading.set(false);
      remoteFailed.set(false);
      return;
    }

    const controller = new AbortController();
    remoteThreads.set([]);
    remoteLoading.set(true);
    remoteFailed.set(false);

    const isCurrent = () =>
      !controller.signal.aborted &&
      seq === requestSeq &&
      untracked(() => props.open) &&
      untracked(accountKey) === account &&
      untracked(search) === value;

    const timer = setTimeout(() => {
      void loadThreadSearchPage(value, null, controller.signal)
        .then((page) => {
          if (!isCurrent()) return;
          remoteThreads.set(page.items ?? []);
          remoteQuery.set(value);
          remoteFailed.set(false);
        })
        .catch((reason) => {
          if (!isCurrent()) return;
          logFailure("Searching conversations")(reason);
          remoteThreads.set([]);
          remoteQuery.set(value);
          remoteFailed.set(true);
        })
        .finally(() => {
          if (isCurrent()) remoteLoading.set(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
      if (seq === requestSeq) requestSeq += 1;
    };
  });

  const threadExcerpts = computed(() => {
    const excerpts = new Map<string, string>();
    if (!search() || remoteQuery() !== search() || remoteFailed()) return excerpts;
    for (const thread of remoteThreads()) {
      const snippet = normalizeSearchExcerpt(thread.excerpt);
      if (snippet) excerpts.set(`thread:${thread.id}`, snippet);
    }
    return excerpts;
  });

  const searchingRemote = computed(() =>
    Boolean(props.open && search() && sessionUser()?.id && transport.effectiveOrigin && (remoteLoading() || remoteQuery() !== search())),
  );

  const items = computed<CommandItem[]>(() => {
    const out: CommandItem[] = [];
    const value = search();
    const term = value.toLocaleLowerCase();
    const pushLocal = (item: CommandItem) => {
      if (matchesLocalItem(item, term)) out.push(item);
    };
    const commandsGroup = t("nav.palette.commands");
    const conversationsGroup = t("nav.palette.conversations");
    const botsGroup = t("bots.title");
    const projectsGroup = t("projects.title");
    const routinesGroup = t("routines.title");

    // Quick actions
    for (const command of [
      {
        id: "cmd:new_chat",
        label: t("chat.new"),
        group: commandsGroup,
        shortcut: "mod+n",
        keywords: ["new", "chat", "conversation", "session"],
      },
      {
        id: "cmd:computer",
        label: t("computer.title"),
        group: commandsGroup,
        keywords: ["computer", "desktop", "workspace"],
      },
      {
        id: "cmd:bots",
        label: t("bots.allBots"),
        group: commandsGroup,
        keywords: ["bots", "assistants", "groups"],
      },
      {
        id: "cmd:projects",
        label: t("projects.title"),
        group: commandsGroup,
        keywords: ["projects", "files"],
      },
      {
        id: "cmd:routines",
        label: t("routines.title"),
        group: commandsGroup,
        keywords: ["routines", "schedule", "tasks"],
      },
      {
        id: "cmd:memory",
        label: t("memory.title"),
        group: commandsGroup,
        keywords: ["memory", "notes"],
      },
      {
        id: "cmd:settings",
        label: t("settings.title"),
        group: commandsGroup,
        shortcut: "mod+,",
        keywords: ["settings", "preferences", "appearance", "theme"],
      },
      {
        id: "cmd:toggle_sidebar",
        label: t("nav.sidebar.collapse"),
        group: commandsGroup,
        shortcut: "mod+b",
        keywords: ["sidebar", "toggle"],
      },
    ]) {
      pushLocal(command);
    }

    if (sessionUser()?.role === "admin") {
      pushLocal({
        id: "cmd:admin",
        label: t("nav.sidebar.admin"),
        group: commandsGroup,
        keywords: ["admin", "administration", "system", "providers", "users"],
      });
    }

    // Bots & groups
    for (const bot of props.bots) {
      if (bot.archived) continue;
      pushLocal({
        id: bot.kind === "group" ? `group:${bot.id}` : `bot:${bot.id}`,
        label: bot.name,
        group: botsGroup,
        keywords: [bot.kind, bot.lastMessage ?? ""].filter(Boolean),
      });
    }

    // Projects
    for (const project of props.projects) {
      pushLocal({
        id: `project:${project.id}`,
        label: project.name,
        group: projectsGroup,
        keywords: project.description ? [project.description] : [],
      });
    }

    // Routines
    for (const routine of props.routines) {
      pushLocal({
        id: `routine:${routine.id}`,
        label: routine.name,
        group: routinesGroup,
        keywords: ["routine", "schedule"],
      });
    }

    // Conversations
    if (!value) {
      for (const thread of props.threads) {
        out.push({
          id: `thread:${thread.id}`,
          label: thread.title || t("chat.newConversation"),
          group: conversationsGroup,
          keywords: [thread.pinned_at ? "pinned" : ""].filter(Boolean),
        });
      }
    } else if (remoteQuery() === value && !remoteFailed()) {
      const seen = new Set<string>();
      for (const thread of remoteThreads()) {
        seen.add(thread.id);
        const snippet = normalizeSearchExcerpt(thread.excerpt);
        out.push({
          id: `thread:${thread.id}`,
          label: thread.title || t("chat.newConversation"),
          group: conversationsGroup,
          keywords: [thread.pinned_at ? "pinned" : "", snippet].filter(Boolean),
        });
      }
      for (const thread of props.threads) {
        if (seen.has(thread.id)) continue;
        pushLocal({
          id: `thread:${thread.id}`,
          label: thread.title || t("chat.newConversation"),
          group: conversationsGroup,
          keywords: [thread.pinned_at ? "pinned" : ""].filter(Boolean),
        });
      }
    } else {
      for (const thread of props.threads) {
        pushLocal({
          id: `thread:${thread.id}`,
          label: thread.title || t("chat.newConversation"),
          group: conversationsGroup,
          keywords: [thread.pinned_at ? "pinned" : ""].filter(Boolean),
        });
      }
    }

    return out;
  });

  const handleSelect = (id: string) => {
    query.set("");
    if (id === "cmd:new_chat") {
      props.onNewChat();
      return;
    }
    if (id === "cmd:computer") {
      props.onOpenComputer();
      return;
    }
    if (id === "cmd:bots") {
      props.onNavigate({ page: "bots" });
      return;
    }
    if (id === "cmd:projects") {
      props.onNavigate({ page: "projects" });
      return;
    }
    if (id === "cmd:routines") {
      props.onNavigate({ page: "routines" });
      return;
    }
    if (id === "cmd:memory") {
      props.onNavigate({ page: "memory" });
      return;
    }
    if (id === "cmd:settings") {
      props.onNavigate({ page: "settings" });
      return;
    }
    if (id === "cmd:admin") {
      props.onNavigate({ page: "admin" });
      return;
    }
    if (id === "cmd:toggle_sidebar") {
      props.onToggleSidebar();
      return;
    }
    if (id.startsWith("thread:")) {
      props.onNavigate({ page: "chat", threadId: id.slice("thread:".length) });
      return;
    }
    if (id.startsWith("bot:")) {
      props.onNavigate({ page: "bot_chat", botId: id.slice("bot:".length) });
      return;
    }
    if (id.startsWith("group:")) {
      props.onNavigate({ page: "bot_group", groupId: id.slice("group:".length) });
      return;
    }
    if (id.startsWith("project:")) {
      props.onNavigate({ page: "projects", projectId: id.slice("project:".length) });
      return;
    }
    if (id.startsWith("routine:")) {
      props.onNavigate({ page: "routines", routineId: id.slice("routine:".length) });
    }
  };

  const renderItem = (entry: CommandEntry) => {
    const snippet = threadExcerpts().get(entry.id);
    return (
      <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-[13px] text-popover-foreground truncate">{entry.label}</Text>
          <If when={snippet}>
            {(text) => <Text class="text-[11px] text-muted-foreground truncate">{text()}</Text>}
          </If>
        </View>
        <If when={entry.shortcutLabel}>
          {(shortcut) => <Text class="text-[11px] text-muted-foreground shrink-0">{shortcut()}</Text>}
        </If>
      </View>
    );
  };

  return (
    <OchiCommandPalette
      open={props.open}
      items={items()}
      query={query()}
      filterable={false}
      loading={Boolean(props.loading || searchingRemote())}
      placeholder={t("nav.palette.placeholder")}
      emptyLabel={t("nav.palette.empty")}
      renderItem={renderItem}
      onQueryChange={(q) => query.set(q)}
      onSelect={handleSelect}
      onClose={() => {
        query.set("");
        props.onClose();
      }}
    />
  );
}
