import { View, host, mount, signal } from "nsh";
import { hydrateSession, hydrateStoredPreferences, sessionUser } from "../../../lib/state";
import { AdminPage, type AdminRoute } from "../../AdminPage";

function Fixture() {
  const route = signal<AdminRoute>({ page: "admin", section: String(host.params.section ?? "providers") });
  void hydrateStoredPreferences().then(() => hydrateSession());
  return (
    <View class="flex-1">
      <If when={sessionUser()}>
        <AdminPage
          route={route()}
          activeId={null}
          threads={[]}
          bots={[]}
          onNavigate={(page) => {
            if (page.page === "admin") route.set(page);
          }}
          onOpenComputer={() => {}}
          onToggleSidebar={() => {}}
          onOpenSearch={() => {}}
          onRefreshThreads={() => {}}
          onRefreshSidebarData={() => {}}
        />
      </If>
    </View>
  );
}

mount(() => <Fixture />);
