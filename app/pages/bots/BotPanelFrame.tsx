import {
  Animated,
  AnimatedValue,
  Easing,
  Scroll,
  Text,
  View,
  effect,
  keymap,
  pixelRatio,
  platform,
  reduceMotion,
  safeArea,
  signal,
  untracked,
  type JSX,
} from "nsh";
import { BackHandler } from "nsh/mobile";
import { t } from "nsh/i18n";
import { lookMetrics, preferences } from "../../lib/state";
import { NativeIconButton } from "../../shell/NativeSidebarChrome";
import { IconButton } from "../../ui";
import { hapticLight, type PanelLayout } from "./kit";

export const nativeBotUI = platform.os === "ios" || platform.os === "android";

const hairline = () => {
  const ratio = pixelRatio();
  return ratio > 0 ? 1 / ratio : 0.5;
};

export function BotPanelFrame(props: {
  variant: PanelLayout;
  title?: string;
  scrollTitle?: string;
  pageKey?: string;
  direction?: 1 | -1;
  modalOpen?: boolean;
  label: string;
  onClose: () => void;
  onBack?: () => void;
  actions?: JSX.Element;
  /** Pinned below the scrolling page, e.g. a transient Undo row that must stay visible. */
  footer?: JSX.Element;
  children: JSX.Element;
}) {
  const full = () => props.variant === "page";
  const top = () => (nativeBotUI ? safeArea().top : 0);
  const offset = signal(0);
  const reduced = () => reduceMotion() || preferences().ui.reduced_motion;
  const animate = !nativeBotUI && !untracked(reduced);
  const opacity = new AnimatedValue(animate ? 0 : 1);
  const shift = new AnimatedValue(animate ? 24 : 0);
  const pageOpacity = new AnimatedValue(1);
  const pageShift = new AnimatedValue(0);

  effect(() => {
    if (!animate) return;
    const duration = untracked(() => lookMetrics().motion.slow);
    const entrance = Animated.parallel([
      Animated.timing(opacity, { toValue: 1, duration }),
      Animated.timing(shift, { toValue: 0, duration, easing: Easing.out(Easing.cubic) }),
    ]);
    entrance.start();
    return () => entrance.stop();
  });

  let mountedPage = false;
  let lastPageKey = props.pageKey;
  effect(() => {
    const key = props.pageKey;
    void props.title;
    offset.set(0);
    if (!mountedPage) {
      mountedPage = true;
      lastPageKey = key;
      return;
    }
    if (key === lastPageKey) return;
    lastPageKey = key;
    if (untracked(reduced)) return;
    const dir = untracked(() => props.direction ?? 1);
    const duration = untracked(() => lookMetrics().motion.base);
    pageOpacity.set(0.35);
    pageShift.set((nativeBotUI ? 24 : 16) * dir);
    const anim = Animated.parallel([
      Animated.timing(pageOpacity, { toValue: 1, duration }),
      Animated.timing(pageShift, { toValue: 0, duration, easing: Easing.out(Easing.cubic) }),
    ]);
    anim.start();
    return () => anim.stop();
  });

  effect(() => {
    if (platform.os !== "android" || !full()) return;
    return BackHandler.on("press", () => {
      (props.onBack ?? props.onClose)();
      return true;
    });
  });

  effect(() => {
    if (nativeBotUI || props.variant === "column" || props.modalOpen) return;
    return keymap.bind({
      escape: () => (props.onBack ?? props.onClose)(),
    });
  });

  const leftShowsBack = () => Boolean(props.onBack || (full() && nativeBotUI));
  const rightShowsClose = () => !nativeBotUI || !full();
  const hasActions = () => Boolean(props.actions);

  return (
    <View
      class={`flex-1 min-h-0 ${nativeBotUI ? "bg-sunken" : "bg-background"}`}
      accessibilityLabel={props.label}
      style={animate ? { opacity, transform: [{ translateX: shift }] } : undefined}
    >
      <View
        class="flex-row items-center gap-1 px-3 border-border"
        style={{
          minHeight: (nativeBotUI ? 52 : 52) + top(),
          paddingTop: top() + (nativeBotUI ? 4 : 0),
          paddingBottom: nativeBotUI ? 4 : 0,
          borderBottomWidth: offset() > 4 ? (nativeBotUI ? hairline() : 1) : 0,
        }}
      >
        <View
          class="flex-row items-center"
          style={{ width: !nativeBotUI && hasActions() && rightShowsClose() ? 72 : nativeBotUI ? 44 : 36 }}
        >
          <If when={leftShowsBack()}>
            <If
              when={nativeBotUI}
              else={
                <IconButton
                  icon="chevron-left"
                  accessibilityLabel={t("bots.back")}
                  onPress={() => {
                    hapticLight();
                    (props.onBack ?? props.onClose)();
                  }}
                />
              }
            >
              <NativeIconButton
                icon="chevron-left"
                label={t("bots.back")}
                variant="glass"
                size={38}
                iconSize={20}
                onPress={() => {
                  hapticLight();
                  (props.onBack ?? props.onClose)();
                }}
              />
            </If>
          </If>
        </View>
        <Text
          class={`flex-1 min-w-0 font-semibold text-center text-foreground truncate ${nativeBotUI ? "text-[16px]" : "text-[14px]"}`}
        >
          {props.title ?? (offset() > (nativeBotUI ? 120 : 100) ? props.scrollTitle : "")}
        </Text>
        <View
          class="flex-row items-center justify-end gap-1"
          style={{ width: !nativeBotUI && hasActions() && rightShowsClose() ? 72 : nativeBotUI ? 44 : 36 }}
        >
          {props.actions}
          <If when={rightShowsClose()}>
            <If
              when={nativeBotUI}
              else={
                <IconButton
                  icon="x"
                  accessibilityLabel={t("common.close")}
                  onPress={() => {
                    hapticLight();
                    props.onClose();
                  }}
                />
              }
            >
              <NativeIconButton
                icon="x"
                label={t("common.close")}
                variant="glass"
                size={38}
                iconSize={19}
                onPress={() => {
                  hapticLight();
                  props.onClose();
                }}
              />
            </If>
          </If>
        </View>
      </View>
      <View
        class="flex-1 min-h-0"
        style={{ opacity: pageOpacity, transform: [{ translateX: pageShift }] }}
      >
        <Scroll
          onScroll={({ offset: position }) => offset.set(position.y)}
          class="flex-1"
          contentClass={`w-full max-w-[640px] self-center ${nativeBotUI ? "gap-6 px-4 pt-2" : "gap-[22px] px-[18px]"}`}
          style={{ paddingBottom: safeArea().bottom + 32 }}
        >
          {props.children}
        </Scroll>
      </View>
      {props.footer}
    </View>
  );
}
