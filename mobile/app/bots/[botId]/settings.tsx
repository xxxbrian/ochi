import { useEffect, useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { BotSettingsScreen } from "../../../src/screens/BotSettingsScreen";
import { requestBotSettingsPane, WIDE_WINDOW } from "../../../src/bots/settingsPane";
import { useApp } from "../../../src/providers/AppProvider";

/**
 * `/bots/:id/settings`: a full-screen page on compact windows. Opened on a wide window it becomes the Bot's chat with
 * the settings pane beside it (system links are rewritten earlier in `+native-intent`; this covers in-app pushes).
 */
export default function BotSettingsRoute() {
  // An archived Bot has no chat to sit beside: its chat route sends it here as a page.
  const { botId, archived } = useLocalSearchParams<{ botId: string; archived?: string }>();
  const { colors } = useApp();
  const { width } = useWindowDimensions();
  // Decided once on mount: rotating an open settings page must not swap it out from under the user.
  const [asPane] = useState(() => width >= WIDE_WINDOW && archived !== "1");
  useEffect(() => {
    if (!asPane || !botId) return;
    requestBotSettingsPane(botId);
    router.replace(`/bots/${encodeURIComponent(botId)}` as never);
  }, [asPane, botId]);
  if (asPane) return <View style={{ flex: 1, backgroundColor: colors.canvas }} />;
  return <BotSettingsScreen key={botId} botId={botId} />;
}
