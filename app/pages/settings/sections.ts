import { t } from "nsh/i18n";
import type { AppRoute, PageComponentProps } from "../routeTypes";

export type SettingsRoute = Extract<AppRoute, { page: "settings" }>;
export type SettingsPageProps = PageComponentProps<SettingsRoute>;
export const SETTINGS_SECTIONS = ["general", "appearance", "models", "memory", "plugins", "data", "account"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export const NATIVE_SETTINGS_SECTIONS = ["language", "appearance", "models", "plugins", "updates", "memory", "data"] as const;
export type NativeSettingsSection = (typeof NATIVE_SETTINGS_SECTIONS)[number];
export type SettingsPane = SettingsSection | NativeSettingsSection;

export function settingsTitle(section: SettingsPane) {
  switch (section) {
    case "memory": return t("memory.title");
    case "plugins": return t("settings.plugins.title");
    case "updates": return t("updates.title");
    default: return t(`settings.${section}`);
  }
}
