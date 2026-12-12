import { View, cleanup, signal } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { OchiInfo } from "ochi/core";
import { setCanvasMode } from "../../lib/displayPreferences";
import { exportMemoryFile } from "../../lib/exports";
import { updateUiPreferences, type ClientUiPreferencesDto, transport } from "../../lib/state";
import { Badge, Button } from "../../ui";
import type { MemoryDto } from "./api";
import { Banner, Row, Section, SettingsPresentation, attempt, createSavedFeedback, nativeSettings, notify } from "./kit";

export function DataSettings() {
  const exporting = signal(false);
  const exportError = signal<string | null>(null);
  const presentation = SettingsPresentation();
  const feedback = createSavedFeedback();
  let mounted = true;
  cleanup(() => { mounted = false; });

  const showSaved = (row: string, text: string) => {
    if (nativeSettings) feedback.report(row);
    else {
      presentation?.saved?.(row);
      notify(text);
    }
  };

  const exportMemories = async () => {
    if (exporting()) return;
    const done = await attempt({ busy: exporting, error: exportError }, () => exportMemoryFile(async () => {
      const memories = await transport.getList<MemoryDto>("/api/v1/memories?limit=200");
      return JSON.stringify(memories, null, 2);
    }));
    if (!mounted) return;
    if (done) {
      if (nativeSettings) Haptics.notification("success");
      showSaved("export", t("settings.exportDone"));
    } else if (nativeSettings && exportError()) Haptics.notification("error");
  };

  const resetAppearance = () => {
    const defaults = JSON.parse(OchiInfo.defaultUiPreferences()) as ClientUiPreferencesDto;
    const { appearance, look, font_scale_pct, density, reduced_motion } = defaults;
    updateUiPreferences({ appearance: nativeSettings ? appearance : "light", look, font_scale_pct, density, reduced_motion });
    if (!nativeSettings) {
      setCanvasMode("paper");
    } else Haptics.notification("success");
    showSaved("reset", t("settings.resetDone"));
  };

  return (
    <>
      <Banner text={exportError()} />
      <Section title={t("settings.sec.yourData")}>
        <Row
          feedbackKey="export"
          title={t("settings.exportMemories")}
          hint={t("settings.exportMemoriesHint")}
          trailing={<Button size="sm" variant="secondary" icon="download" label={t("settings.exportAction")} loadingLabel={t("settings.exporting")} loading={exporting()} onPress={() => void exportMemories()} />}
          footer={nativeSettings && feedback.flashed() === "export" ? <View class="items-start" accessibilityLiveRegion="polite"><Badge tone="success" icon="check" label={t("settings.exportDone")} /></View> : undefined}
        />
      </Section>
      <Section title={t("settings.sec.device")} note={t("settings.dataNote")}>
        <Row
          feedbackKey="reset"
          title={t("settings.resetAppearance")}
          hint={t("settings.resetAppearanceHint")}
          trailing={<Button size="sm" variant="secondary" icon="refresh" label={t("settings.resetAction")} onPress={resetAppearance} />}
          footer={nativeSettings && feedback.flashed() === "reset" ? <View class="items-start" accessibilityLiveRegion="polite"><Badge tone="success" icon="check" label={t("settings.resetDone")} /></View> : undefined}
        />
      </Section>
    </>
  );
}
