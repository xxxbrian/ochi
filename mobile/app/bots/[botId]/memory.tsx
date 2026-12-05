import { useLocalSearchParams } from "expo-router";
import { BotSettingsSubpage } from "../../../src/screens/BotSettingsScreen";

export default function BotMemoryRoute() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  return <BotSettingsSubpage key={botId} botId={botId} page={{ kind: "memory" }} />;
}
