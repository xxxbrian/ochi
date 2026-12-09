import { View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { sendKey, setSendKey } from "../../lib/displayPreferences";
import { preferences, type UserPreferencesDto } from "../../lib/state";
import { Button, SegmentedControl, SelectControl } from "../../ui";
import { availableChatModels, preferredChatModel } from "./ModelsSettings";
import { Banner, PreferencesError, Row, Section, SettingsPresentation, SettingsSwitch, createLoader, settingsDensity, settingsFontSize, settingsOutline, usePreferenceSave } from "./kit";

type Language = UserPreferencesDto["language"];
const languages = ["system", "en", "zh-CN", "zh-TW"] as const;
const language = (): Language => preferences().account?.language ?? "system";

export function languageDetail(language: Language) {
  switch (language) {
    case "en": return "English";
    case "zh-CN": return "简体中文";
    case "zh-TW": return "繁體中文";
    default: return t("settings.languageSystem");
  }
}

export function LanguageSettings() {
  const { pending, save } = usePreferenceSave();
  return (
    <>
      <Section>
        <View role="radiogroup" accessibilityLabel={t("settings.language")}>
          <Each of={["system", "zh-CN", "zh-TW", "en"] as const} key={(id) => id}>
            {(id) => (
              <Row title={languageDetail(id())} selected={language() === id()} disabled={pending("language") || preferences().loading || !preferences().account} onPress={() => {
                if (language() === id()) return;
                Haptics.selection();
                void save("language", { language: id() }, false);
              }} />
            )}
          </Each>
        </View>
      </Section>
      <PreferencesError />
    </>
  );
}

export function GeneralSettings() {
  const presentation = SettingsPresentation();
  const { pending, save } = usePreferenceSave();
  const models = createLoader(availableChatModels);
  const items = () => (models.data() ?? []).map((model) => ({ value: model.id, title: model.name, subtitle: model.provider_name }));
  const selectTriggerStyle = () => ({
    height: 32 * settingsDensity(),
    paddingHorizontal: 8,
    gap: 6,
    ...(presentation?.mode === "desktop" ? settingsOutline("line-strong") : {}),
  });
  return (
    <>
      <PreferencesError />
      <Section title={t("settings.sec.languageInput")}>
        <Row
          feedbackKey="language"
          title={t("settings.language")}
          hint={t("settings.languageHint")}
          trailing={
            <SelectControl
              class="w-[150px]"
              triggerStyle={selectTriggerStyle()}
              accessibilityLabel={t("settings.language")}
              value={language()}
              disabled={pending("language") || preferences().loading || !preferences().account}
              items={languages.map((id) => ({
                value: id,
                title: t(id === "system" ? "settings.systemLanguage" : id === "en" ? "settings.languageEnglish" : id === "zh-CN" ? "settings.languageSimplified" : "settings.languageTraditional"),
              }))}
              onChange={(id) => { if (id && id !== language()) void save("language", { language: id as Language }); }}
            />
          }
        />
        <Row
          feedbackKey="send"
          title={t("settings.sendKey")}
          hint={t("settings.sendKeyHint")}
          trailing={
            <SegmentedControl<"enter" | "mod">
              class="max-w-[60%]"
              compact={{ width: 253.2, tabMinHeight: 26 * settingsDensity(), fontSize: settingsFontSize("sm") }}
              accessibilityLabel={t("settings.sendKey")}
              value={sendKey()}
              options={[{ value: "enter", label: "Enter" }, { value: "mod", label: t("settings.sendKeyMod") }]}
              onChange={(next) => { setSendKey(next); presentation?.saved?.("send"); }}
            />
          }
        />
      </Section>
      <Section title={t("settings.sec.defaults")}>
        <Row
          feedbackKey="model"
          title={t("settings.defaultModel")}
          hint={t("settings.defaultModelHint")}
          trailing={
            <SelectControl
              class="w-[150px]"
              triggerStyle={selectTriggerStyle()}
              accessibilityLabel={t("settings.defaultModel")}
              value={preferredChatModel(models.data() ?? [])?.id ?? null}
              items={items()}
              disabled={!items().length || !preferences().account || pending("model")}
              onChange={(value) => { if (value) void save("model", { preferred_model_id: value }); }}
            />
          }
        />
        <Row
          feedbackKey="computer"
          title={t("settings.computerDefault")}
          hint={t("settings.computerDefaultHint")}
          trailing={
            <SettingsSwitch
              accessibilityLabel={t("settings.computerDefault")}
              checked={preferences().account?.computer_default ?? false}
              disabled={!preferences().account || pending("computer")}
              onChange={(computer_default) => void save("computer", { computer_default })}
            />
          }
        />
      </Section>
      <Banner text={models.error()} action={<Button variant="ghost" size="sm" label={t("common.retry")} onPress={() => void models.reload()} />} />
    </>
  );
}
