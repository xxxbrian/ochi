import { Storage, Text, View, effect, mount, signal, untracked, type ViewRef } from "nsh";
import { Button as Pressable } from "nsh/base";
import { Window } from "nsh/desktop";
import { hydrateSession } from "../../lib/state";
import type { AppRoute } from "../../pages/routeTypes";
import { ToastHost } from "../../ui";
import { NativeAnchoredMenu } from "../NativeAnchoredMenu";
import { NATIVE_RAIL_WIDTH, NATIVE_SIDEBAR_WIDTH, NativeSidebar } from "../NativeSidebar";

/**
 * Headless test host for `NativeSidebar` + `NativeAnchoredMenu` (`nsh test app/shell/tests`).
 * Reads `harness.mode` (`compact` | `wide` | `rail` | `order`) from Storage and records events.
 */
function Harness() {
  const ready = signal(false);
  const mode = signal<"compact" | "wide" | "rail" | "order">("compact");
  const navigated = signal("none");
  const route = signal<AppRoute>({ page: "chat" });
  const orderOpen = signal(false);
  const orderAnchor = signal<ViewRef | null>(null);
  const orderLog = signal<string[]>([]);

  effect(() => {
    untracked(() => {
      void Promise.all([Storage.getItem("harness.mode"), hydrateSession()]).then(([saved]) => {
        if (saved === "wide" || saved === "rail" || saved === "order") mode.set(saved);
        ready.set(true);
      });
    });
  });

  const width = () => {
    if (mode() === "rail") return NATIVE_RAIL_WIDTH;
    if (mode() === "wide") return NATIVE_SIDEBAR_WIDTH;
    return 320;
  };

  return (
    <View class="flex-1 flex-row bg-background">
      <If when={ready() && mode() !== "order"}>
        <NativeSidebar
          route={route()}
          width={width()}
          wide={mode() !== "compact"}
          rail={mode() === "rail"}
          enabled
          computerOpen={false}
          threads={[]}
          bots={[]}
          loading={false}
          loadingMore={false}
          onLoadMore={() => undefined}
          onRefresh={() => undefined}
          onNavigate={(next) => {
            navigated.set(JSON.stringify(next));
            route.set(next);
          }}
          onNewChat={() => navigated.set("new-chat")}
          onSearch={() => navigated.set("search")}
          onComputer={() => navigated.set("computer")}
          onToggle={() => mode.set(mode() === "rail" ? "wide" : "rail")}
          onDeleted={() => undefined}
        />
      </If>
      <If when={ready() && mode() === "order"}>
        <View class="flex-1 p-6 gap-4">
          <Pressable
            ref={(node) => orderAnchor.set(node)}
            accessibilityLabel="Open order menu"
            style={{ width: 160, height: 44 }}
            onPress={() => {
              orderLog.update((items) => [...items, "open"]);
              orderOpen.set(true);
            }}
          >
            <Text>Open</Text>
          </Pressable>
          <Text testID="order-log">{`log:${orderLog().join(",")}`}</Text>
          <NativeAnchoredMenu
            open={orderOpen()}
            anchor={orderAnchor()}
            width={210}
            testID="order-menu"
            items={[
              {
                key: "admin",
                label: "Administration",
                icon: "shield",
                onPress: () => {
                  orderLog.update((items) => [
                    ...items,
                    orderOpen() ? "action-while-open" : "action-after-close",
                  ]);
                },
              },
            ]}
            onClose={() => {
              orderLog.update((items) => [...items, "close"]);
              orderOpen.set(false);
            }}
          />
        </View>
      </If>
      <View class="flex-1 bg-background p-4">
        <Text testID="nav-state">{`nav:${navigated()}`}</Text>
      </View>
      <ToastHost />
    </View>
  );
}

mount(() => (
  <Window id="main" title="native-sidebar-harness">
    <Harness />
  </Window>
));
