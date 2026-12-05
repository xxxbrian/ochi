import { useMemo } from "react";
import { View } from "react-native";
import { ComputerEmbed } from "../components/ComputerEmbed";
import { router } from "expo-router";
import { BotSettingsPanel, PanelPageView } from "../bots/settings/BotSettingsPanel";
import { routeNav, type PanelPage } from "../bots/settings/PanelFrame";
import { useBotDirectory } from "../bots/data";
import { useApp, useTheme } from "../providers/AppProvider";

/** `/bots/:id/settings`: the Bot panel as a full page. */
export function BotSettingsScreen({ botId }: { botId: string }) {
  return <BotSettingsPanel key={botId} botId={botId} presentation="page" />;
}

/** `/bots/:id/routines/:routineId`, `/bots/:id/files`, `/bots/:id/memory`: panel sub-pages as routes. */
export function BotSettingsSubpage({ botId, page }: { botId: string; page: PanelPage }) {
  const nav = useMemo(() => routeNav(botId), [botId]);
  return <PanelPageView nav={nav} page={page} />;
}

/** `/bots/:id/computer`: the existing Computer viewer for the Bot's own session. */
export function BotComputerScreen({ botId }: { botId: string }) {
  const { user } = useApp();
  const { colors } = useTheme();
  const bot = useBotDirectory(user?.id).all.find((item) => item.id === botId);
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      {bot ? <ComputerEmbed showHeader sessionId={bot.session_id} applySafeBottom applySafeRight
        onClose={() => (router.canGoBack() ? router.back() : router.replace(`/bots/${encodeURIComponent(botId)}` as never))} /> : null}
    </View>
  );
}
