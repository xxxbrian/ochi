import { Text, View, computed, signal, windowSize } from "nsh";
import { Button as BaseButton, Collapsible } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { OchiInfo } from "ochi/core";
import { activeLook, preferences, transport } from "../../lib/state";
import { nativeHairline } from "../../shell/NativeSidebarChrome";
import { legacyPalette } from "../../theme/looks";
import { Badge, Button, EmptyState, Icon } from "../../ui";
import type { ModelDto } from "./api";
import { AsyncView, PreferencesError, Section, createLoader, createSavedFeedback, nativeSettings, nativeSettingsText, sectionDividerClass, settingsFontSize, settingsMotionReduced, usePreferenceSave } from "./kit";

export async function availableChatModels(signal: AbortSignal): Promise<ModelDto[]> {
  return (await transport.getList<ModelDto>("/api/v1/models", signal))
    .filter((model) => (model.kind ?? "chat") === "chat" && model.enabled !== false && model.available !== false);
}

export function preferredChatModel(models: readonly ModelDto[]) {
  const preferredId = preferences().account?.preferred_model_id;
  return models.find((model) => model.id === preferredId) ?? models.find((model) => model.is_default) ?? models[0];
}

interface ProviderGroup { id: string; name: string; models: ModelDto[] }
const countLabel = (count: number) =>
  count === 1 ? t("settings.modelsAvailable.one", { count }) : t("settings.modelsAvailable.other", { count });

export function ModelsSettings() {
  const loader = createLoader(availableChatModels);
  const expanded = signal<Record<string, boolean>>({});
  const feedback = createSavedFeedback();
  const { pending, save } = usePreferenceSave();
  const savingId = signal<string | null>(null);
  const palette = () => legacyPalette(activeLook());
  const compactWeb = () => !nativeSettings && windowSize().width <= 672;
  const groups = computed(() => {
    const byProvider = new Map<string, ProviderGroup>();
    for (const model of loader.data() ?? []) {
      const group = byProvider.get(model.provider_id) ?? { id: model.provider_id, name: model.provider_name || model.provider_id, models: [] };
      group.models.push(model);
      byProvider.set(model.provider_id, group);
    }
    return [...byProvider.values()];
  });
  const current = computed(() => preferredChatModel(loader.data() ?? []));
  const select = async (model: ModelDto) => {
    if (pending("model")) return;
    savingId.set(model.id);
    const saved = await save("model", { preferred_model_id: model.id }, !nativeSettings);
    savingId.set(null);
    if (saved) {
      feedback.report(model.id);
      if (nativeSettings) Haptics.notification("success");
    } else if (saved === false && nativeSettings && preferences().error) Haptics.notification("error");
  };

  return (
    <>
      <PreferencesError />
      <AsyncView loader={loader} errorTitle={t("settings.modelsLoadFailed")}>
        {() => (
          <If when={groups().length > 0} else={<EmptyState icon="sparkles" title={t("settings.modelsEmpty")} description={t("settings.modelsEmptyHint")} />}>
            <Section title={t("settings.providers")} note={t("settings.modelsNote")} grouped={!nativeSettings}>
              <Each of={groups()} key={(item) => item.id}>
                {(provider) => {
                  const isOpen = () => expanded()[provider().id] ?? groups().length === 1;
                  const name = () => provider().name || t("admin.provider");
                  return (
                    <Collapsible
                      open={isOpen()}
                      reveal={!settingsMotionReduced()}
                      class={nativeSettings ? "bg-raised rounded-(--radius-panel) overflow-hidden" : sectionDividerClass}
                      style={nativeSettings ? { borderWidth: nativeHairline(), borderColor: palette().colors.line } : undefined}
                      content={
                        <View class={`bg-raised border-border ${nativeSettings ? "" : `mx-4 mb-4 border rounded-(--radius-md) ${compactWeb() ? "" : "ml-14"}`}`}
                          style={nativeSettings ? { borderTopWidth: nativeHairline(), borderColor: palette().colors.line } : undefined}>
                          <Each of={provider().models} key={(model) => model.id}>
                            {(model, index) => (
                              <View class={`flex-row items-center min-h-[44px] ${nativeSettings ? "px-4 py-3 gap-3" : `px-3 py-2 gap-2 ${sectionDividerClass}`}`}
                                style={nativeSettings && index() > 0 ? { borderTopWidth: nativeHairline(), borderColor: palette().colors.line } : undefined}>
                                <View class="flex-1 min-w-0 gap-0.5">
                                  <Text class={`text-[13px] font-medium text-foreground ${nativeSettings ? "line-clamp-2" : "truncate"}`}
                                    style={nativeSettings ? nativeSettingsText(palette().type.prose, "medium") : undefined}>{model().name}</Text>
                                  <Text class="text-[11px] text-muted-foreground font-mono truncate"
                                    style={nativeSettings ? { fontSize: nativeSettingsText(palette().type.xs).fontSize } : undefined}>{model().remote_model}</Text>
                                  {nativeSettings ? <ModelCapabilities model={model()} /> : null}
                                </View>
                                {nativeSettings ? null : <ModelCapabilities model={model()} showBadges={!compactWeb()} />}
                                <View class={`items-end gap-1 ${nativeSettings ? "" : "min-w-[84px]"}`}>
                                  <If when={current()?.id === model().id} else={<Button variant={nativeSettings ? "secondary" : "ghost"} size="sm" label={t("settings.setDefault")} disabled={!preferences().account || pending("model")} onPress={() => void select(model())} />}>
                                    <Badge label={t("settings.modelDefault")} tone="accent" />
                                  </If>
                                  <If when={!nativeSettings && savingId() === model().id}>
                                    <View accessibilityLiveRegion="polite"><Badge label={t("common.saving")} tone="neutral" /></View>
                                  </If>
                                  <If when={feedback.flashed() === model().id}>
                                    <View accessibilityLiveRegion="polite"><Badge icon="check" label={t("settings.saved")} tone="success" /></View>
                                  </If>
                                </View>
                              </View>
                            )}
                          </Each>
                        </View>
                      }
                    >
                      <BaseButton
                        class="flex-row items-center gap-3 px-4 py-3 hover:bg-hover active:bg-active"
                        accessibilityLabel={name()}
                        accessibilityDescription={countLabel(provider().models.length)}
                        expanded={isOpen()}
                        onPress={() => {
                          if (nativeSettings) Haptics.selection();
                          expanded.set({ ...expanded(), [provider().id]: !isOpen() });
                        }}
                      >
                        <View class={`size-7 rounded-(--radius-sm) items-center justify-center ${nativeSettings ? "bg-hover" : "bg-raised border border-border"}`}><Icon name="cpu" size={nativeSettings ? 18 : 16} tone="muted" /></View>
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-[13px] font-medium text-foreground truncate" style={nativeSettings ? nativeSettingsText(palette().type.prose, "medium") : undefined}>{name()}</Text>
                          <Text class="text-xs text-muted-foreground" style={nativeSettings ? nativeSettingsText(palette().type.sm) : undefined}>{countLabel(provider().models.length)}</Text>
                        </View>
                        <Icon name={isOpen() ? "chevron-down" : "chevron-right"} size={14} tone="subtle" />
                      </BaseButton>
                    </Collapsible>
                  );
                }}
              </Each>
            </Section>
          </If>
        )}
      </AsyncView>
    </>
  );
}

function CapabilityPill(props: { label: string }) {
  return (
    <View class="rounded-(--radius-pill) bg-sunken border border-border px-2 h-5 items-center justify-center">
      <Text class="font-medium text-ink-2" style={{ fontSize: settingsFontSize("ui") }}>{props.label}</Text>
    </View>
  );
}

function ModelCapabilities(props: { model: ModelDto; showBadges?: boolean }) {
  const web = !nativeSettings;
  const badge = (label: string) => web ? <CapabilityPill label={label} /> : <Badge label={label} tone="neutral" />;
  return (
    <View class="flex-row flex-wrap items-center gap-1">
      <If when={props.showBadges !== false && props.model.supports_vision}>{badge(t("settings.modelVision"))}</If>
      <If when={props.showBadges !== false && props.model.supports_tools}>{badge(t("settings.modelTools"))}</If>
      <If when={props.showBadges !== false && props.model.supports_image_generation}>{badge(t("settings.modelImage"))}</If>
      <If when={props.model.context_window > 0}><Text class="font-mono text-muted-foreground" style={web ? { fontSize: settingsFontSize("ui") } : { fontSize: 11 }}>{OchiInfo.contextLabel(props.model.context_window)}</Text></If>
    </View>
  );
}
