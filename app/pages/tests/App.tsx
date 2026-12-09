import { Storage, Text, View, effect, keymap, mount, signal, untracked } from "nsh";
import { Button as Pressable } from "nsh/base";
import { Window } from "nsh/desktop";
import { hydrateSession, sessionUser, transport } from "../../lib/state";
import { ComputerDockContent } from "../../shell/ComputerDock";
import { SessionSearchModal } from "../SessionSearchModal";
import type { AppRoute, SidebarThreadSummary } from "../routeTypes";

const NOW = "2026-12-09T12:00:00Z";

const DEFAULT_THREADS: SidebarThreadSummary[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "direct",
    title: "Release Readiness Review",
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "direct",
    title: "Renderer Field Notes",
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
  },
];

/**
 * Headless test host for S07 (`SessionSearchModal`) and N06 (`ComputerDockContent`).
 * Reads `harness.mode` (`search` | `computer-dock`) from Storage.
 */
function Harness() {
  const ready = signal(false);
  const mode = signal<"search" | "computer-dock">("search");
  const searchOpen = signal(false);
  const lastAction = signal("none");

  effect(() => {
    untracked(() => {
      void Promise.all([Storage.getItem("harness.mode"), hydrateSession()]).then(([saved]) => {
        if (saved === "computer-dock") mode.set("computer-dock");
        ready.set(true);
      });
    });
  });

  effect(() => {
    return keymap.bind(
      {
        f8: () => {
          void hydrateSession();
        },
        f9: () => {
          searchOpen.set(false);
        },
      },
      { when: "always", overFocused: true },
    );
  });

  const recordRoute = (route: AppRoute) => {
    lastAction.set(`route:${JSON.stringify(route)}`);
  };

  return (
    <View class="flex-1 flex-row bg-background">
      <If when={ready() && mode() === "search"}>
        <View class="flex-1 p-4 gap-3 bg-background">
          <Pressable
            accessibilityLabel="Open search"
            onPress={() => searchOpen.set(true)}
            style={{ height: 40 }}
          >
            <Text>Open search</Text>
          </Pressable>
          <Text testID="search-action">{`action:${lastAction()}`}</Text>
          <Text testID="search-open">{`open:${searchOpen()}`}</Text>
          <Text testID="search-user">{`user:${sessionUser()?.id ?? "none"}`}</Text>
          <SessionSearchModal
            open={searchOpen()}
            threads={DEFAULT_THREADS}
            bots={[]}
            projects={[]}
            routines={[]}
            onNavigate={recordRoute}
            onNewChat={() => lastAction.set("new-chat")}
            onOpenComputer={() => lastAction.set("open-computer")}
            onToggleSidebar={() => lastAction.set("toggle-sidebar")}
            onClose={() => searchOpen.set(false)}
          />
        </View>
      </If>

      <If when={ready() && mode() === "computer-dock"}>
        <View class="flex-1 flex-row bg-background">
          <View class="w-[260px] h-full border-r border-border bg-sidebar" />
          <View class="flex-1 h-full bg-background" />
          <View class="w-[386px] h-full shrink-0 overflow-hidden bg-background">
            <ComputerDockContent
              assistantId="00000000-0000-4000-8000-000000000001"
              onClose={() => lastAction.set("close-computer")}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

mount(() => (
  <Window id="main" title="pages-harness">
    <Harness />
  </Window>
));
