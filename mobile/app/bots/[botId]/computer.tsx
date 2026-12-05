import { useLocalSearchParams } from "expo-router";
import { BotComputerScreen } from "../../../src/screens/BotSettingsScreen";

export default function BotComputerRoute() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  return <BotComputerScreen key={botId} botId={botId} />;
}
