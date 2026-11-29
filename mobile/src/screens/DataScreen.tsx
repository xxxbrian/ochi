import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { useCallback, useState } from "react";
import { ScrollView, View } from "react-native";
import { Download, RotateCcw } from "lucide-react-native";
import { api } from "../lib/api";
import { writeShareCacheFile } from "../lib/exportTranscript";
import {
  errorForDisplay,
  errorText,
  localizedError,
  type DisplayError,
} from "../lib/errors";
import { haptics } from "../lib/haptics";
import { t, useI18n } from "../lib/i18n";
import { useTheme } from "../providers/AppProvider";
import {
  SettingsHeader,
  SettingsPage,
  settingsStyles,
} from "../components/SettingsChrome";
import { ErrorBanner, ProgressLine, SavedChip } from "../ui/Primitives";
import {
  SettingsButton,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  useSavedFlash,
} from "./SettingsScreen";

export function DataScreen() {
  useI18n();
  const { resolvedTheme: rt, resetAppearance } = useTheme();
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const exported = useSavedFlash(2400);
  const reset = useSavedFlash(2400);
  const { flash: flashExported } = exported;

  const exportMemories = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    setError("");
    let target = "";
    try {
      const memories = await api.memories();
      if (!(await Sharing.isAvailableAsync())) {
        throw localizedError("error.shareUnavailable");
      }
      target = await writeShareCacheFile(
        "ochi-memories.json",
        JSON.stringify(memories ?? [], null, 2),
      );
      await Sharing.shareAsync(target, {
        mimeType: "application/json",
        UTI: "public.json",
        dialogTitle: t("settings.exportMemories"),
      });
      void haptics.success();
      flashExported();
    } catch (reason) {
      if (target) {
        void FileSystem.deleteAsync(target, { idempotent: true }).catch(
          () => undefined,
        );
      }
      void haptics.error();
      setError(errorForDisplay(reason, "error.save"));
    } finally {
      setExporting(false);
    }
  }, [exporting, flashExported]);

  return (
    <SettingsPage>
      <SettingsHeader title={t("settings.data")} />
      <ScrollView contentContainerStyle={settingsStyles.content}>
        {error ? (
          <ErrorBanner
            message={errorText(error)}
            style={{ marginBottom: rt.space["4"] }}
          />
        ) : null}
        <SettingsSection title={t("settings.sec.yourData")} style={{ marginTop: 0 }}>
          <SettingsGroup>
            <SettingsRow
              title={t("settings.exportMemories")}
              desc={t("settings.exportMemoriesHint")}
              last
              footer={
                exporting || exported.mounted ? (
                  <View style={{ gap: rt.space["2"] }}>
                    {exporting ? <ProgressLine /> : null}
                    <View style={{ alignSelf: "flex-start" }}>
                      {exporting ? null : (
                        <SavedChip
                          visible={exported.visible}
                          label={t("settings.exportDone")}
                        />
                      )}
                    </View>
                  </View>
                ) : undefined
              }
            >
              <SettingsButton
                icon={Download}
                label={
                  exporting
                    ? t("settings.exporting")
                    : t("settings.exportAction")
                }
                disabled={exporting}
                onPress={() => void exportMemories()}
              />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>

        <SettingsSection
          title={t("settings.sec.device")}
          note={t("settings.dataNote")}
        >
          <SettingsGroup>
            <SettingsRow
              title={t("settings.resetAppearance")}
              desc={t("settings.resetAppearanceHint")}
              last
              footer={
                reset.mounted ? (
                  <View style={{ alignSelf: "flex-start" }}>
                    <SavedChip
                      visible={reset.visible}
                      label={t("settings.resetDone")}
                    />
                  </View>
                ) : undefined
              }
            >
              <SettingsButton
                icon={RotateCcw}
                label={t("settings.resetAction")}
                onPress={() => {
                  resetAppearance();
                  void haptics.confirm();
                  reset.flash();
                }}
              />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      </ScrollView>
    </SettingsPage>
  );
}
