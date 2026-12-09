import { type JSX } from "nsh";
import { AccountSettings } from "./settings/AccountSettings";
import { AppearanceSettings } from "./settings/AppearanceSettings";
import { ClientUpdates } from "./settings/ClientUpdates";
import { DataSettings } from "./settings/DataSettings";
import { GeneralSettings, LanguageSettings } from "./settings/GeneralSettings";
import { MemorySettings } from "./settings/MemorySettings";
import { ModelsSettings } from "./settings/ModelsSettings";
import { PluginsSettings } from "./settings/PluginsSettings";
import { DesktopSettings } from "./settings/DesktopSettings";
import { NativeSettings } from "./settings/NativeSettings";
import { nativeSettings, type NativePaneNav } from "./settings/kit";
import type { SettingsPageProps, SettingsPane } from "./settings/sections";

export { SETTINGS_SECTIONS, type SettingsPageProps, type SettingsRoute, type SettingsSection } from "./settings/sections";

export function SettingsPage(props: SettingsPageProps) {
  const renderPane = (id: SettingsPane, nav?: NativePaneNav): JSX.Element => {
    switch (id) {
      case "appearance": return <AppearanceSettings />;
      case "models": return <ModelsSettings />;
      case "plugins": return <PluginsSettings />;
      case "memory": return <MemorySettings page={props} nav={nav} />;
      case "data": return <DataSettings />;
      case "account": return <AccountSettings />;
      case "language": return <LanguageSettings />;
      case "updates": return <ClientUpdates />;
      case "general": return <GeneralSettings />;
    }
  };
  return nativeSettings
    ? <NativeSettings page={props} renderPane={renderPane} />
    : <DesktopSettings page={props} renderPane={renderPane} />;
}
