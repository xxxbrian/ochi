import { Scroll, Text, View, effect, safeArea, untracked, windowSize, type JSX } from "nsh";
import { NavPage, NavStack, createNavStack } from "nsh/base";
import { t } from "nsh/i18n";
import { preferences, serverOrigin, sessionUser } from "../../lib/state";
import { NativeIconButton, nativeTextStyle } from "../../shell/NativeSidebarChrome";
import { Badge } from "../../ui";
import { NATIVE_SETTINGS_SECTIONS, settingsTitle, type NativeSettingsSection, type SettingsPageProps } from "./sections";
import { AccountIdentity, SignOutAction } from "./AccountSettings";
import { availableChatModels, preferredChatModel } from "./ModelsSettings";
import { languageDetail } from "./GeneralSettings";
import { Row, Section, SettingsPresentation, createLoader, createSavedFeedback, nativeSettingsSpace, settingsMotionReduced, type NativePaneNav, type NativeSubpage, type SettingsChromeProps } from "./kit";

const ROOT = "root";
const contentClass = "w-full max-w-[720px] self-center px-[18px] pt-4 pb-9";
type NativeSettingsRoute =
  | typeof ROOT
  | NativeSettingsSection
  | { readonly kind: "subpage"; readonly subpage: NativeSubpage };

export function NativeSettings(props: SettingsChromeProps<SettingsPageProps>) {
  const incoming = () => NATIVE_SETTINGS_SECTIONS.find((id) => id === props.page.route.section);
  const entry = incoming();
  const stack = createNavStack<NativeSettingsRoute>(entry ? [ROOT, entry] : [ROOT]);
  const close = () => (props.page.onCloseSettings ?? (() => props.page.onNavigate({ page: "chat" })))();
  const preferred = createLoader(availableChatModels);
  const preferredName = () => preferences().account ? preferredChatModel(preferred.data() ?? [])?.name : undefined;
  const language = () => preferences().account?.language ?? "system";
  const appearance = () => preferences().ui.appearance;

  let lastIncoming = entry;
  effect(() => {
    const id = incoming();
    if (id === lastIncoming) return;
    lastIncoming = id;
    untracked(() => stack.setRoutes(id ? [ROOT, id] : [ROOT]));
  });

  const popIfTop = (target: NativeSettingsRoute) => {
    const routes = stack.routes();
    if (routes[routes.length - 1] === target) stack.pop();
  };

  return (
    <NavStack state={stack} class="flex-1">
      {(route) => {
        const isRoot = route === ROOT;
        const isSubpage = typeof route === "object";
        const back = () => (isRoot ? close() : popIfTop(route));
        const nav: NativePaneNav = {
          back,
          push: (subpage) => stack.push({ kind: "subpage", subpage }),
        };
        return (
          <NavPage
            class="flex-1 bg-sunken"
            headerVisible={false}
            popOnBack={!isRoot}
            popOnSwipe={!isRoot}
            onBackPress={isRoot ? close : undefined}
            animation={isRoot || settingsMotionReduced() ? "none" : "slide"}
          >
            {isSubpage ? (
              <NativeSettingsScreen
                title={route.subpage.title()}
                root={false}
                right={route.subpage.right?.()}
                onBack={back}
              >
                {route.subpage.render(back)}
              </NativeSettingsScreen>
            ) : route === "memory" ? (
              props.renderPane(route, nav)
            ) : (
              <NativeSettingsScreen
                title={isRoot ? t("settings.title") : settingsTitle(route)}
                root={isRoot}
                onBack={back}
              >
                {isRoot ? (
                  <>
                    <View style={{ gap: nativeSettingsSpace("6") }}>
                      <Section><AccountIdentity native /></Section>
                      <Section title={t("settings.app")}>
                        <Row icon="languages" title={t("settings.language")} detail={languageDetail(language())} onPress={() => stack.push("language")} />
                        <Row icon={appearance() === "light" ? "sun" : appearance() === "dark" ? "moon" : "contrast"} title={t("settings.appearance")} detail={t(`settings.${appearance()}`)} onPress={() => stack.push("appearance")} />
                        <Row icon="cpu" title={t("settings.models")} detail={preferredName()} onPress={() => stack.push("models")} />
                        <Row icon="puzzle" title={t("settings.plugins.title")} onPress={() => stack.push("plugins")} />
                        <Row icon="download" title={t("updates.title")} onPress={() => stack.push("updates")} />
                      </Section>
                      <Section title={t("settings.sec.yourData")}>
                        <Row icon="brain" title={t("memory.title")} onPress={() => stack.push("memory")} />
                        <Row icon="shield-check" title={t("settings.data")} onPress={() => stack.push("data")} />
                      </Section>
                      <Section title={t("settings.accountSection")}>
                        <If when={sessionUser()?.role === "admin"}>
                          <Row icon="shield" title={t("admin.title")} onPress={() => {
                            if (sessionUser()?.role === "admin") props.page.onNavigate({ page: "admin" });
                          }} />
                        </If>
                        <Row icon="monitor" title={t("settings.server")} detail={serverHost()} />
                      </Section>
                    </View>
                    <SignOutAction native />
                  </>
                ) : props.renderPane(route, nav)}
              </NativeSettingsScreen>
            )}
          </NavPage>
        );
      }}
    </NavStack>
  );
}

function serverHost() {
  try { return new URL(serverOrigin()).host; }
  catch { return t("settings.notConfigured"); }
}

export function NativeSettingsHeader(props: { title: string; root?: boolean; onBack: () => void; right?: JSX.Element }) {
  return (
    <View class="flex-row px-4 items-center" style={{ paddingTop: safeArea().top + (windowSize().height < 500 ? 4 : 8), paddingBottom: windowSize().height < 500 ? 6 : 16 }}>
      <View class="w-[52px]">
        <NativeIconButton
          label={props.root ? t("settings.close") : t("common.back")}
          onPress={props.onBack}
          icon={props.root ? "x" : "chevron-left"}
          variant="glass"
          size={42}
        />
      </View>
      <Text role="header" accessibilityLevel={1} class="flex-1 text-center text-foreground truncate"
        style={nativeTextStyle(17, "semibold")}>{props.title}</Text>
      <View class="w-[52px] items-end justify-center">{props.right}</View>
    </View>
  );
}

function NativeSettingsScreen(props: { title: string; root: boolean; onBack: () => void; right?: JSX.Element; children?: JSX.Element }) {
  const feedback = createSavedFeedback();
  return (
    <SettingsPresentation.Provider value={{ mode: "native", saved: feedback.report }}>
      <View class="flex-1 bg-sunken" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right, paddingBottom: safeArea().bottom }}>
        <NativeSettingsHeader
          title={props.title}
          root={props.root}
          onBack={props.onBack}
          right={props.right ?? <If when={feedback.saved()}><View class="absolute right-0" accessibilityLiveRegion="polite"><Badge icon="check" label={t("settings.saved")} tone="success" /></View></If>}
        />
        <Scroll class="flex-1" contentClass={contentClass} contentStyle={{ gap: nativeSettingsSpace(props.root ? "3" : "6") }} keyboardShouldPersistTaps="handled">{props.children}</Scroll>
      </View>
    </SettingsPresentation.Provider>
  );
}
