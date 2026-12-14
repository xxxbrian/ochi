import { Storage, Text, View, effect, mount, signal, untracked } from "nsh";
import { Window } from "nsh/desktop";
// The pages follow the server's event streams; this answers them for the headless host.
import "../../../tests/fakeEvents";
import { hydrateSession } from "../../../lib/state";
import { ToastHost } from "../../../ui";
import type { AppRoute, BotHandoffDraft, PageComponentProps } from "../../routeTypes";
import { MemoryPage } from "../../MemoryPage";
import { ProjectsPage } from "../../ProjectsPage";
import { RoutinesPage } from "../../RoutinesPage";
import { BotChatPage } from "../BotChatPage";
import { BotGroupPage } from "../BotGroupPage";
import { BotsDirectoryPage } from "../BotsDirectoryPage";

/**
 * Headless test host for the Bot and routine pages (`nsh test app/pages/bots/tests`). It mounts one page
 * per test, chosen by the `harness.page` storage key, with the shell's props replaced by recorders:
 * `nav:` shows the last navigation and `refreshed:` counts sidebar refreshes. Not part of the app bundle.
 */
const BOT = "11111111-1111-4111-8111-111111111111";
const GROUP = "33333333-3333-4333-8333-333333333333";
const PROJECT = "12345678-0000-4000-8000-000000000001";
const SOURCE = "44444444-4444-4444-8444-444444444444";

function Harness() {
  const page = signal<string | null>(null);
  const navigated = signal("none");
  const computer = signal(false);
  const createBot = signal(false);
  const routine = signal<Extract<AppRoute, { page: "routines" }>>({ page: "routines" });
  const refreshed = signal(0);

  effect(() => {
    untracked(() => {
      void Promise.all([Storage.getItem("harness.page"), hydrateSession()]).then(([value]) => { createBot.set(value === "bots-create"); page.set(value ?? "bots"); });
    });
  });

  const base = <R extends AppRoute>(route: R): PageComponentProps<R> => ({
    route,
    activeId: null,
    onNavigate: (next) => {
      navigated.set(JSON.stringify(next));
      if (next.page === "bots") createBot.set(Boolean(next.create));
      if (next.page === "routines") routine.set(next);
    },
    onOpenComputer: (id) => { navigated.set(`computer:${id ?? ""}`); computer.set(true); },
    onCloseComputer: () => computer.set(false),
    computerDockOpen: computer,
    onToggleSidebar: () => undefined,
    onOpenSearch: () => undefined,
    onRefreshThreads: () => undefined,
    onRefreshSidebarData: () => refreshed.update((n) => n + 1),
    threads: [],
    bots: [{ kind: "bot", id: "22222222-2222-4222-8222-222222222222", name: "Nova" }],
  });

  const handoff: BotHandoffDraft = {
    sourceThreadId: SOURCE,
    sourceTitle: "Quarterly plan",
    prompt: "Please handle my previous request in this conversation.",
    sourceMessageIds: ["55555555-5555-4555-8555-555555555555"],
    excerpts: [{ id: "55555555-5555-4555-8555-555555555555", role: "user", text: "Draft the invoice reminder" }],
    attachmentIds: [],
  };

  return (
    <View class="flex-1 bg-background">
      <Text>{`nav:${navigated()}`}</Text>
      <Text>{`refreshed:${refreshed()}`}</Text>
      <View class="flex-1">
        <If when={page() === "bots" || page() === "bots-create"}>
          <BotsDirectoryPage {...base({ page: "bots" } as const)} route={{ page: "bots", create: createBot() }} />
        </If>
        <If when={page() === "chat"}>
          <BotChatPage {...base({ page: "bot_chat", botId: BOT } as const)} />
        </If>
        <If when={page() === "chat-panel"}>
          <BotChatPage {...base({ page: "bot_chat", botId: BOT, openPanel: true } as const)} />
        </If>
        <If when={page() === "chat-handoff"}>
          <BotChatPage {...base({ page: "bot_chat", botId: BOT, handoff } as const)} />
        </If>
        <If when={page() === "group"}>
          <BotGroupPage {...base({ page: "bot_group", groupId: GROUP } as const)} />
        </If>
        <If when={page() === "project"}>
          <ProjectsPage {...base({ page: "projects", projectId: PROJECT } as const)} />
        </If>
        <If when={page() === "memory"}>
          <MemoryPage {...base({ page: "memory" } as const)} embedded onBack={() => navigated.set("memory-back")} />
        </If>
        <If when={page() === "routines"}>
          <RoutinesPage {...base({ page: "routines" } as const)} route={routine()} />
        </If>
      </View>
      <ToastHost />
    </View>
  );
}

mount(() => (
  <Window id="main" title="harness">
    <Harness />
  </Window>
));
