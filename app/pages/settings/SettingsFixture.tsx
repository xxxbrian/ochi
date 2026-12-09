import { Text, View, host, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { hydrateSession, hydrateStoredPreferences, sessionUser, setServerOrigin } from "../../lib/state";
import { SettingsPage } from "../SettingsPage";
import { Pad, Row, Section, SettingsPresentation, nativeSettings } from "./kit";

function Geometry() {
  const leading = signal(true);
  return (
    <SettingsPresentation.Provider value={{ mode: nativeSettings ? "native" : "desktop" }}>
      <View class="p-5 gap-4 items-start">
        <View testID="settings-group" class="w-64">
          <Section>
            <If when={leading()}><Row title="Leading row" onPress={() => leading.set(false)} /></If>
            <Row title="Remaining row" onPress={() => {}} />
            <Pad><Text>Padded block</Text></Pad>
          </Section>
        </View>
        <View testID="admin-group" class="w-64">
          <SettingsPresentation.Provider value={null}>
            <Section>
              <Pad><View testID="first-block" class="h-5" /></Pad>
              <Pad><View testID="second-block" class="h-5" /></Pad>
            </Section>
          </SettingsPresentation.Provider>
        </View>
      </View>
    </SettingsPresentation.Provider>
  );
}

function Settings() {
  const showing = signal(false);
  const alternateOrigin = host.params.alternateOrigin;
  void hydrateStoredPreferences().then(() => hydrateSession());
  return (
    <View class="flex-1">
      <If when={sessionUser()}>
        <Button accessibilityLabel="Open settings" class="self-start p-4" onPress={() => showing.set(true)}><Text>Open settings</Text></Button>
        <If when={typeof alternateOrigin === "string"}>
          <Button class="self-start p-4" onPress={() => {
            showing.set(false);
            setServerOrigin(String(alternateOrigin));
            void hydrateSession();
          }}><Text>Switch server</Text></Button>
        </If>
      </If>
      <If when={showing() && sessionUser()}>
        <SettingsPage route={{ page: "settings" }} activeId={null} threads={[]} bots={[]}
          onNavigate={() => {}} onCloseSettings={() => showing.set(false)} onOpenComputer={() => {}}
          onToggleSidebar={() => {}} onOpenSearch={() => {}} onRefreshThreads={() => {}} onRefreshSidebarData={() => {}} />
      </If>
    </View>
  );
}

mount(() => host.params.geometry ? <Geometry /> : <Settings />);
