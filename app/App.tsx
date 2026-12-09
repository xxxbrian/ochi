import { ErrorBoundary, Text, View, effect, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { DesktopExportHost } from "./lib/DesktopExportHost";
import { hydrateDisplayPreferences } from "./lib/displayPreferences";
import {
  hydrateSession,
  hydrateStoredPreferences,
  isAuthenticated,
} from "./lib/state";
import { AdminPage } from "./pages/AdminPage";
import { BotChatPage, BotGroupPage, BotsDirectoryPage } from "./pages/bots";
import { ChatPage } from "./pages/ChatPage";
import { ComputerPage } from "./pages/ComputerPage";
import { LoginPage } from "./pages/LoginPage";
import { MemoryPage } from "./pages/MemoryPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { RoutinesPage } from "./pages/RoutinesPage";
import { SettingsPage } from "./pages/SettingsPage";
import type { RouteSlotMap } from "./pages/routeTypes";
import { observeAndroidClientUpdates } from "./pages/settings/androidClientUpdates";
import { AppShell } from "./shell";
import { Button, LoadingDots, ToastHost } from "./ui";

/**
 * Registered route slots for `AppShell` covering all 10 production Ochi pages.
 */
const ROUTE_SLOTS: RouteSlotMap = {
  chat: ChatPage,
  bots: BotsDirectoryPage,
  bot_chat: BotChatPage,
  bot_group: BotGroupPage,
  projects: ProjectsPage,
  routines: RoutinesPage,
  computer: ComputerPage,
  memory: MemoryPage,
  settings: SettingsPage,
  admin: AdminPage,
};

function Root() {
  const booted = signal(false);
  observeAndroidClientUpdates(booted);

  effect(() => {
    void Promise.all([hydrateStoredPreferences(), hydrateDisplayPreferences()])
      .then(() => hydrateSession())
      .finally(() => {
        booted.set(true);
      });
  });

  return (
    <ErrorBoundary
      fallback={(_err, reset) => (
        <View class="flex-1 bg-background items-center justify-center p-6 gap-3">
          <Text class="text-sm font-medium text-foreground">{t("error.load")}</Text>
          <Button variant="primary" label={t("common.reload")} onPress={reset} />
        </View>
      )}
    >
      <View class="flex-1 bg-background">
        <If
          when={booted()}
          else={
            <View class="flex-1 bg-background items-center justify-center gap-3">
              <LoadingDots label={t("process.status.loading")} />
            </View>
          }
        >
          <If when={isAuthenticated()} else={<LoginPage />}>
            <AppShell slots={ROUTE_SLOTS} />
          </If>
        </If>

        <DesktopExportHost />
        <ToastHost />
      </View>
    </ErrorBoundary>
  );
}

mount(() => (
  <Window
    id="main"
    title={OchiInfo.appName()}
    defaultSize={{ width: 1200, height: 800 }}
    minSize={{ width: 360, height: 520 }}
    restoreBounds
    titleBar={{ style: "default" }}
  >
    <Root />
  </Window>
));
