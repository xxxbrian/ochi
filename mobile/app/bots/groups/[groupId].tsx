import { useLocalSearchParams } from "expo-router";
import { BotGroupScreen } from "../../../src/screens/BotGroupScreen";

export default function BotGroupRoute() {
  const { groupId } = useLocalSearchParams<{ groupId: string }>();
  return <BotGroupScreen id={groupId} key={groupId} />;
}
