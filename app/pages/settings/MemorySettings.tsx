import { MemoryPage } from "../MemoryPage";
import type { SettingsPageProps } from "./sections";
import { nativeSettings, type NativePaneNav } from "./kit";

export function MemorySettings(props: { page: SettingsPageProps; nav?: NativePaneNav }) {
  return (
    <MemoryPage
      {...props.page}
      route={{ page: "memory" }}
      activeId={null}
      embedded={!nativeSettings}
      onBack={props.nav?.back}
      onPushNativePage={props.nav?.push}
    />
  );
}
