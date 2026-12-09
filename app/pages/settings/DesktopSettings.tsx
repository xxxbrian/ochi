import { Animated, AnimatedValue, Easing, Scroll, Text, View, cleanup, effect, signal, token, untracked, windowSize, type ScrollRef, type ViewRef } from "nsh";
import { Dialog, Tab, Tabs } from "nsh/base";
import { t } from "nsh/i18n";
import { lookMetrics } from "../../lib/state";
import { Badge, Icon, IconButton, type IconName } from "../../ui";
import { SETTINGS_SECTIONS, settingsTitle, type SettingsPageProps, type SettingsSection } from "./sections";
import { AccountIdentity } from "./AccountSettings";
import { createSavedFeedback, SettingsPresentation, settingsDensity, settingsFontSize, settingsMotionReduced, type SettingsChromeProps } from "./kit";

const ICONS: Record<SettingsSection, IconName> = {
  general: "sliders", appearance: "sun", models: "cpu", memory: "brain",
  plugins: "puzzle", data: "server", account: "user",
};
const TAB_SWAP_MS = 130;

export function DesktopSettings(props: SettingsChromeProps<SettingsPageProps>) {
  const routeSection = () => SETTINGS_SECTIONS.find((id) => id === props.page.route.section);
  const selected = signal<SettingsSection>(routeSection() ?? "general");
  const shown = signal(selected());
  const width = () => Math.max(1, Math.min(880, windowSize().width - 32));
  const narrow = () => width() <= 640;
  const titleStyle = () => {
    const size = settingsFontSize("ui") * 1.15;
    return { fontSize: size, lineHeight: size * 1.5, letterSpacing: size * -0.01 };
  };
  const initialDetail = Boolean(routeSection()) || windowSize().width > 700;
  const detail = signal(initialDetail);
  const narrowProgress = new AnimatedValue(initialDetail ? 1 : 0);
  const navHidden = signal(initialDetail);
  const paneHidden = signal(!initialDetail);
  let narrowAnimation: ReturnType<typeof Animated.timing> | undefined;
  const scrolled = signal(false);
  const feedback = createSavedFeedback();
  const paneOpacity = new AnimatedValue(1);
  const paneOffset = new AnimatedValue(0);
  const popupProgress = new AnimatedValue(settingsMotionReduced() ? 1 : 0);
  const backdropProgress = new AnimatedValue(settingsMotionReduced() ? 1 : 0);
  let popupAnimation: ReturnType<typeof Animated.parallel> | undefined;
  let swapTimer: number | undefined;
  let focusTarget: ViewRef | undefined;
  let scroller: ScrollRef | undefined;
  let closing = false;
  let closed = false;

  const finishClose = () => {
    if (closed) return;
    closed = true;
    if (props.page.onCloseSettings) props.page.onCloseSettings();
    else props.page.onNavigate({ page: "chat" });
  };

  const close = () => {
    if (closing || closed) return;
    closing = true;
    popupAnimation?.stop();
    if (settingsMotionReduced()) return finishClose();
    const duration = lookMetrics().motion.base;
    popupAnimation = Animated.parallel([
      Animated.timing(popupProgress, { toValue: 0, duration, easing: Easing.out(Easing.cubic) }),
      Animated.timing(backdropProgress, { toValue: 0, duration, easing: Easing.out(Easing.cubic) }),
    ]);
    void popupAnimation.start(({ finished }) => { if (finished) finishClose(); });
  };

  const showDetail = (next: boolean) => {
    if (detail() === next) return;
    detail.set(next);
    navHidden.set(false);
    paneHidden.set(false);
    narrowAnimation?.stop();
    const finish = () => { navHidden.set(next); paneHidden.set(!next); };
    if (!narrow() || settingsMotionReduced()) {
      narrowProgress.set(next ? 1 : 0);
      finish();
      return;
    }
    narrowAnimation = Animated.timing(narrowProgress, { toValue: next ? 1 : 0, duration: lookMetrics().motion.slow, easing: Easing.out(Easing.cubic) });
    void narrowAnimation.start(({ finished }) => { if (finished) finish(); });
  };

  const select = (id: SettingsSection) => {
    const drillIn = narrow() && !detail();
    showDetail(true);
    if (id === selected()) return;
    const direction = SETTINGS_SECTIONS.indexOf(id) > SETTINGS_SECTIONS.indexOf(selected()) ? 1 : -1;
    selected.set(id);
    clearTimeout(swapTimer);
    const finish = () => {
      shown.set(id);
      scrolled.set(false);
      scroller?.scrollTo({ y: 0, animated: false });
      const animate = !settingsMotionReduced() && !drillIn;
      paneOpacity.set(animate ? 0 : 1);
      paneOffset.set(animate ? direction * 10 : 0);
      if (animate) {
        Animated.parallel([
          Animated.timing(paneOpacity, { toValue: 1, duration: lookMetrics().motion.slow }),
          Animated.timing(paneOffset, { toValue: 0, duration: lookMetrics().motion.slow, easing: Easing.out(Easing.cubic) }),
        ]).start();
      }
    };
    if (settingsMotionReduced() || drillIn) return finish();
    Animated.parallel([
      Animated.timing(paneOpacity, { toValue: 0, duration: TAB_SWAP_MS }),
      Animated.timing(paneOffset, { toValue: -6 * direction, duration: TAB_SWAP_MS }),
    ]).start();
    swapTimer = setTimeout(finish, TAB_SWAP_MS);
  };

  effect(() => {
    const id = routeSection();
    if (id) untracked(() => select(id));
  });
  cleanup(() => {
    clearTimeout(swapTimer);
    popupAnimation?.stop();
    narrowAnimation?.stop();
  });

  return (
    <Dialog
      animation="none"
      accessibilityLabel={t("settings.title")}
      closeOnBackdropPress={false}
      closeOnEscape={false}
      closeOnSwipe={false}
      onCancel={() => close()}
      backdropTestID="settings-scrim"
      backdropClass="bg-scrim"
      backdropStyle={{ backdropFilter: "blur(2px)", opacity: backdropProgress }}
      class="m-auto"
      style={{ width: width(), height: Math.max(1, Math.min(620, windowSize().height - 32)) }}
      onOpen={() => {
        focusTarget?.focus();
        if (!closing && !settingsMotionReduced()) {
          const motion = lookMetrics().motion;
          popupAnimation = Animated.parallel([
            Animated.timing(popupProgress, { toValue: 1, duration: motion.slower, easing: Easing.out(Easing.cubic) }),
            Animated.timing(backdropProgress, { toValue: 1, duration: motion.slow, easing: Easing.out(Easing.cubic) }),
          ]);
          void popupAnimation.start();
        }
      }}
      onOpenChange={({ open }) => { if (!open) finishClose(); }}
    >
      <View
        ref={(node) => { focusTarget = node; }}
        focusable
        testID="settings-popup"
        class="flex-1 flex-row bg-raised rounded-(--radius-xl)"
        style={{
          boxShadow: [{ x: 0, y: 18, blur: 52, spread: 0, color: token("scrim") }],
          opacity: popupProgress,
          transform: [
            { translateY: popupProgress.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) },
            { scale: popupProgress.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) },
          ],
        }}
      >
        <View class="flex-1 flex-row overflow-hidden rounded-(--radius-xl)">
          <View
            class="bg-sidebar border-border"
            accessibilityElementsHidden={narrow() && detail()}
            style={narrow() ? {
              position: "absolute", left: 0, right: 0, top: 0, bottom: 0, visibility: navHidden() ? "hidden" : "visible",
              pointerEvents: detail() ? "none" : "auto", opacity: narrowProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
              transform: [{ translateX: narrowProgress.mul(-width() * 0.22) }],
            } : { width: Math.max(188, width() * 0.27), borderRightWidth: 1 }}
          >
            <Scroll class="flex-1" contentClass={narrow() ? "px-4 pt-[54px] pb-4 gap-4 grow" : "px-3 pt-[18px] pb-3 gap-3 grow"}>
              <Text role="header" accessibilityLevel={2} class={narrow() ? "text-[26px] font-semibold text-foreground" : "px-2.5 pt-0.5 pb-1.5 font-semibold text-foreground"} style={narrow() ? undefined : titleStyle()}>
                {t("settings.title")}
              </Text>
              <Tabs
                orientation="vertical"
                accessibilityLabel={t("settings.categories")}
                class={narrow() ? "bg-raised rounded-(--radius-lg) shadow-sm overflow-hidden" : "gap-0.5"}
                indicatorClass={narrow() || settingsMotionReduced() ? undefined : "inset-x-0 bg-raised rounded-(--radius-md) shadow-sm"}
              >
                <Each of={SETTINGS_SECTIONS} key={(id) => id}>
                  {(id, index) => (
                    <Tab
                      selected={selected() === id()}
                      onPress={() => select(id())}
                      accessibilityLabel={settingsTitle(id())}
                      class={`flex-row items-center gap-2.5 active:bg-active ${narrow() ? "px-3.5" : "px-2.5 rounded-(--radius-md) hover:bg-hover"} ${!narrow() && settingsMotionReduced() && selected() === id() ? "bg-raised shadow-sm" : ""}`}
                      style={{ height: (narrow() ? 48 : 34) * settingsDensity(), borderTopWidth: narrow() && index() > 0 ? 1 : 0, borderColor: token("border") }}
                    >
                      <View class={narrow() ? "size-7 rounded-(--radius-sm) bg-accent-soft items-center justify-center" : ""}>
                        <Icon name={ICONS[id()]} size={16} tone={narrow() || selected() === id() ? "primary" : "muted"} />
                      </View>
                      <Text class={`flex-1 text-[13px] font-medium truncate ${narrow() || selected() === id() ? "text-foreground" : "text-muted-foreground"}`}>{settingsTitle(id())}</Text>
                      <If when={narrow()}><Icon name="chevron-right" size={14} tone="subtle" /></If>
                    </Tab>
                  )}
                </Each>
              </Tabs>
              <View class={`mt-auto px-2.5 py-2 ${narrow() ? "bg-raised rounded-(--radius-lg) shadow-sm" : ""}`}>
                <AccountIdentity compact />
              </View>
            </Scroll>
          </View>
          <View
            class="flex-1 min-w-0 bg-raised"
            accessibilityElementsHidden={narrow() && !detail()}
            style={narrow() ? {
              position: "absolute", left: 0, right: 0, top: 0, bottom: 0, visibility: paneHidden() ? "hidden" : "visible",
              pointerEvents: detail() ? "auto" : "none", transform: [{ translateX: narrowProgress.interpolate({ inputRange: [0, 1], outputRange: [width(), 0] }) }],
            } : {}}
          >
            <View class={`h-14 pr-14 flex-row gap-1.5 items-center border-b ${scrolled() ? "border-border" : "border-transparent"} ${narrow() ? "pl-3" : "pl-7"}`}>
              <If when={narrow()}>
                <IconButton icon="chevron-left" size="sm" accessibilityLabel={t("settings.back")} onPress={() => showDetail(false)} />
              </If>
              <Text role="header" accessibilityLevel={2} class="min-w-0 flex-1 truncate font-semibold text-foreground" style={{ ...titleStyle(), opacity: paneOpacity, transform: [{ translateY: paneOffset }] }}>
                {settingsTitle(shown())}
              </Text>
              <If when={feedback.saved()}>
                <View accessibilityLiveRegion="polite"><Badge icon="check" tone="success" label={t("settings.saved")} /></View>
              </If>
            </View>
            <SettingsPresentation.Provider value={{ mode: "desktop", saved: feedback.report, flashed: feedback.flashed }}>
              <Each of={[shown()]} key={(id) => id}>
                {(id) => (
                  <View class="flex-1" role="tabpanel" accessibilityLabel={settingsTitle(id())} style={{ opacity: paneOpacity, transform: [{ translateY: paneOffset }] }}>
                    {id() === "memory" ? props.renderPane(id()) : (
                      <Scroll
                        ref={(node) => { scroller = node; }}
                        class="flex-1"
                        contentClass={`${narrow() ? "px-4" : "px-7"} pb-9`}
                        contentStyle={{ paddingTop: 12 * settingsDensity(), gap: 24 * settingsDensity() }}
                        onScroll={({ offset }) => scrolled.set(offset.y > 4)}
                        keyboardShouldPersistTaps="handled"
                      >
                        {props.renderPane(id())}
                      </Scroll>
                    )}
                  </View>
                )}
              </Each>
            </SettingsPresentation.Provider>
          </View>
        </View>
        <View class="absolute right-3.5 top-3">
          <IconButton icon="x" accessibilityLabel={t("common.close")} onPress={() => close()} />
        </View>
      </View>
    </Dialog>
  );
}
