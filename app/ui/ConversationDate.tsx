import { Text, View } from "nsh";
import { formatTranscriptTime } from "../lib/chatTime";
import { activeLook, lookMetrics } from "../lib/state";
import { nativeTextStyle } from "../shell/NativeSidebarChrome";
import { legacyPalette } from "../theme/looks";

export function ConversationDate(props: { at: string; first?: boolean; native?: boolean }) {
  const palette = () => legacyPalette(activeLook());
  return (
    <View
      class={`items-center ${props.native ? "" : `pb-2.5 ${props.first ? "pt-2" : "pt-[18px]"}`}`}
      style={props.native ? { marginTop: palette().space["4"], marginBottom: palette().space["2"] } : {}}
    >
      <Text role="header" class="text-xs text-subtle" style={{
        ...(props.native ? nativeTextStyle(palette().type.xs, "regular") : {
          fontSize: lookMetrics().fontSize.xs,
          lineHeight: lookMetrics().fontSize.xs * 1.5,
        }),
        fontVariant: ["tabular-nums"],
      }}>{formatTranscriptTime(props.at)}</Text>
    </View>
  );
}
