import { useLocalSearchParams } from "expo-router";
import { BotSettingsSubpage } from "../../../../src/screens/BotSettingsScreen";

export default function BotRoutineRoute() {
  const { botId, routineId } = useLocalSearchParams<{ botId: string; routineId: string }>();
  return <BotSettingsSubpage key={`${botId}:${routineId}`} botId={botId} page={{ kind: "routine", routineId }} />;
}
