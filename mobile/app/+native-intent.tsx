import { Dimensions } from "react-native";
import { wideBotSettingsPath } from "../src/bots/settingsPane";

/** Rewrites incoming system links before navigation. A Bot settings link on a wide window opens the chat with its pane. */
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  try {
    return wideBotSettingsPath(path, Dimensions.get("window").width) ?? path;
  } catch {
    return path;
  }
}
