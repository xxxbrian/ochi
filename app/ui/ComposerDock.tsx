import { Scroll, View, cleanup, colorScheme, keyboardFrame, platform, safeArea, signal, token, windowSize, type JSX, type ScrollRef, type ViewStyle } from "nsh";
import { activeLook } from "../lib/state";
import { legacyPalette } from "../theme/looks";

export function ComposerDock(props: {
  floating: boolean;
  native: boolean;
  inlineClass?: string;
  onHeight: (height: number) => void;
  children?: JSX.Element;
}) {
  let scroll: ScrollRef | undefined;
  let viewportHeight = 0;
  let contentHeight = 0;
  // The scroll viewport gets an explicit height (content, capped to the window) so a resting
  // composer never depends on the native scroll view's intrinsic size: a stale first measurement
  // there hid the input row and swallowed the bottom safe-area inset on iPad.
  const measuredContent = signal(0);
  let layoutFrame: number | undefined;
  const revealActions = () => {
    if (layoutFrame !== undefined) return;
    // Apply the offset after the native scroll view receives its new content size.
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = undefined;
      if (viewportHeight > 0 && contentHeight > viewportHeight) {
        scroll?.scrollTo({ y: contentHeight - viewportHeight, animated: false });
      }
    });
  };
  cleanup(() => { if (layoutFrame !== undefined) cancelAnimationFrame(layoutFrame); });
  const nativeBottomPadding = () => {
    const keyboard = keyboardFrame().height;
    return keyboard > 0 ? keyboard + 6 : Math.max(safeArea().bottom, 8);
  };
  const scrollHeight = () => {
    const content = measuredContent();
    if (content <= 0) return undefined;
    const available = windowSize().height - safeArea().top - nativeBottomPadding() - 56;
    return Math.max(96, Math.min(content, available));
  };
  return (
    <View
      testID="conversation-composer"
      class={props.floating ? "absolute inset-x-0 bottom-0 z-[4]" : props.inlineClass ?? "shrink-0"}
      style={props.native ? {
        pointerEvents: "box-none", maxHeight: "100%", paddingBottom: nativeBottomPadding(),
      } : props.floating ? { pointerEvents: "box-none" } : undefined}
      onLayout={({ bounds }) => props.onHeight(Math.ceil(bounds.size.height))}
    >
      <If when={props.floating && !props.native}>
        <View class="absolute inset-x-0 bottom-0 -top-10" accessible={false}
          style={{ pointerEvents: "none", backgroundImage: `linear-gradient(0deg, ${token("canvas")} 52%, transparent)` }} />
      </If>
      {props.native ? (
        <Scroll
          ref={(node) => { scroll = node; }}
          class="shrink min-h-0 w-full"
          style={{ height: scrollHeight() }}
          scrollbar={false}
          bounces={false}
          scrollsToTop={false}
          keyboardShouldPersistTaps="always"
          onLayout={({ bounds }) => {
            const height = Math.round(bounds.size.height);
            if (height === viewportHeight) return;
            viewportHeight = height;
            revealActions();
          }}
        >
          <View class="w-full" onLayout={({ bounds }) => {
            const height = Math.ceil(bounds.size.height);
            if (height === contentHeight) return;
            contentHeight = height;
            measuredContent.set(height);
            revealActions();
          }}>
            {props.children}
          </View>
        </Scroll>
      ) : props.children}
    </View>
  );
}

export function transcriptBottomInset(composerHeight: number, native: boolean): number {
  return native ? composerHeight + 20 : Math.max(200, composerHeight + 24);
}

export function nativeComposerMaterial(): ViewStyle {
  const dark = colorScheme() === "dark";
  if (platform.os === "ios") {
    return {
      glassEffect: "regular",
      borderCurve: "continuous",
      backdropFilter: "blur(30px)",
      backgroundColor: dark ? "rgba(0, 0, 0, 0.005)" : undefined,
    };
  }
  const colors = legacyPalette(activeLook()).colors;
  return Number(platform.version) >= 31
    ? { backdropFilter: "blur(18px)", backgroundColor: dark ? colors.glass.androidDarkVeil : colors.glass.fill }
    : { backgroundColor: colors.raised };
}
