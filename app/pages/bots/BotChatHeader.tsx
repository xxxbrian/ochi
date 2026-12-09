import { Text, View, colorScheme, platform, safeArea, signal, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { lookMetrics, activeLook } from "../../lib/state";
import { NativeGlassSurface } from "../../shell/NativeSidebarChrome";
import { legacyPalette } from "../../theme/looks";
import { Icon, IconButton, type IconName } from "../../ui";
import { nativeBotUI } from "./BotPanelFrame";
import { hapticLight } from "./kit";

const chipRadius = () => (lookMetrics().monoUi ? lookMetrics().radius.sm : lookMetrics().radius.pill);
const glassFill = () =>
  platform.os === "android" && colorScheme() === "dark"
    ? legacyPalette(activeLook()).colors.glass.androidDarkVeil
    : undefined;

export function BotHeaderAction(props: {
  icon: IconName;
  label: string;
  selected?: boolean;
  onPress: () => void;
}) {
  if (nativeBotUI) {
    return (
      <NativeGlassSurface
        interactive
        style={{
          width: 44,
          height: 44,
          borderRadius: lookMetrics().radius.pill,
          backgroundColor: glassFill(),
          flexShrink: 0,
        }}
      >
        <BaseButton
          accessibilityLabel={props.label}
          accessibilityState={{ selected: Boolean(props.selected) }}
          selected={props.selected}
          onPress={() => {
            hapticLight();
            props.onPress();
          }}
          class={`w-11 h-11 rounded-(--radius-pill) items-center justify-center ${
            props.selected ? "bg-accent-soft" : "active:bg-active"
          }`}
        >
          <Icon
            name={props.icon}
            size={props.icon === "chevron-left" ? 23 : 20}
            strokeWidth={props.selected ? 2.1 : 1.8}
            tone={props.selected ? "primary" : "foreground"}
          />
        </BaseButton>
      </NativeGlassSurface>
    );
  }
  return (
    <IconButton
      icon={props.icon}
      size="sm"
      accessibilityLabel={props.label}
      selected={props.selected}
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
    />
  );
}

export function BotChatHeader(props: {
  name: string;
  label: string;
  avatar: JSX.Element;
  status?: string;
  subtitle?: string;
  selected: boolean;
  onPress: () => void;
  leading?: JSX.Element;
  trailing: JSX.Element;
}) {
  const width = signal(0);
  const side = () => (nativeBotUI ? 44 : width() >= 640 && props.status ? 170 : 76);
  const top = () => (nativeBotUI ? safeArea().top : 0);
  const insets = safeArea();
  const pillBody = (
    <BaseButton
      accessibilityLabel={props.label}
      accessibilityState={{ expanded: props.selected }}
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      class={`max-w-full flex-row items-center gap-2 pl-2.5 pr-3.5 ${
        nativeBotUI
          ? `min-h-[40px] active:bg-hover ${props.selected ? "bg-active" : ""}`
          : `h-[34px] rounded-(--radius-bubble) border border-border bg-raised hover:bg-hover ${props.selected ? "bg-active" : ""}`
      }`}
      style={nativeBotUI ? { borderRadius: chipRadius() } : undefined}
    >
      {props.avatar}
      <Text
        class={`${nativeBotUI ? "text-[15px]" : "text-[14px]"} shrink min-w-0 font-medium text-foreground truncate`}
        style={nativeBotUI ? { numberOfLines: 1 } : undefined}
      >
        {props.name}
      </Text>
      <If when={props.subtitle}>
        <Text
          class="text-xs text-muted-foreground truncate"
          style={nativeBotUI ? { numberOfLines: 1 } : undefined}
        >
          {props.subtitle}
        </Text>
      </If>
    </BaseButton>
  );
  return (
    <View
      class={`relative flex-row items-center ${nativeBotUI ? "gap-2.5 pb-2" : "gap-2 px-3"}`}
      style={
        nativeBotUI
          ? {
              minHeight: top() + 55,
              paddingTop: top() + 3,
              paddingLeft: insets.left + 12,
              paddingRight: insets.right + 12,
            }
          : { height: 48 }
      }
      onLayout={({ bounds }) => width.set(bounds.size.width)}
    >
      <View class="flex-row items-center" style={{ width: side() }}>
        {props.leading}
      </View>
      <View class="flex-1 min-w-0 items-center justify-center">
        <If when={nativeBotUI} else={pillBody}>
          <NativeGlassSurface
            interactive
            style={{
              maxWidth: "100%",
              minHeight: 40,
              borderRadius: chipRadius(),
              backgroundColor: glassFill(),
            }}
          >
            {pillBody}
          </NativeGlassSurface>
        </If>
        <If when={nativeBotUI && props.status}>
          <Text class="mt-0.5 text-[11px] text-muted-foreground truncate" accessibilityLiveRegion="polite">
            {props.status}
          </Text>
        </If>
      </View>
      <View class="flex-row items-center justify-end gap-1" style={{ width: side() }}>
        <If when={!nativeBotUI && side() > 76}>
          <Text
            class="shrink min-w-0 pr-1 text-[11px] text-muted-foreground truncate"
            accessibilityLiveRegion="polite"
          >
            {props.status}
          </Text>
        </If>
        {props.trailing}
      </View>
    </View>
  );
}
