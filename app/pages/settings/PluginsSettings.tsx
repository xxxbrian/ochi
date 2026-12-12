import { Text, View, cleanup, signal, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { activeLook, transport } from "../../lib/state";
import { OchiApiError, enc } from "../../lib/transport";
import { nativeHairline } from "../../shell/NativeSidebarChrome";
import { legacyPalette } from "../../theme/looks";
import { Badge, Button, EmptyState, Icon, IconButton } from "../../ui";
import type { PluginDto } from "./api";
import { AsyncView, Banner, Section, SettingsPresentation, SettingsSwitch, createLoader, errorText, nativeSettings, nativeSettingsText, sectionDividerClass } from "./kit";

const skillCount = (count: number) =>
  count === 1 ? t("settings.plugins.skillCount.one", { count }) : t("settings.plugins.skillCount.other", { count });
const mcpCount = (count: number) =>
  count === 1 ? t("settings.plugins.mcpCount.one", { count }) : t("settings.plugins.mcpCount.other", { count });
const isLocked = (plugin: PluginDto) => Boolean(plugin.locked || plugin.default_enabled);

export function PluginsSettings() {
  const presentation = SettingsPresentation();
  const loader = createLoader((signal) =>
    transport.getList<PluginDto>("/api/v1/plugins", signal),
  );
  const pending = signal<ReadonlySet<string>>(new Set());
  const error = signal<string | null>(null);
  let current = true;
  let needsRefresh = false;
  cleanup(() => { current = false; });
  const compact = () => !nativeSettings && windowSize().width <= 672;
  const palette = () => legacyPalette(activeLook());

  const setPending = (id: string, on: boolean) => {
    const next = new Set(pending());
    if (on) next.add(id);
    else next.delete(id);
    pending.set(next);
  };
  const patch = (plugin: PluginDto) => loader.set((loader.data() ?? []).map((item) => item.id === plugin.id ? plugin : item));
  const reload = () => {
    if (pending().size > 0) return;
    error.set(null);
    void loader.reload();
  };
  const toggle = async (plugin: PluginDto, enabled: boolean) => {
    if (isLocked(plugin) || pending().has(plugin.id) || loader.loading()) return;
    setPending(plugin.id, true);
    error.set(null);
    patch({ ...plugin, effective_enabled: enabled });
    try {
      const saved = await transport.patch<PluginDto>(`/api/v1/plugins/${enc(plugin.id)}`, { enabled });
      if (current) {
        patch(saved);
        presentation?.saved?.();
        if (nativeSettings) Haptics.selection();
      }
    } catch (reason) {
      if (current) {
        patch(plugin);
        error.set(errorText(reason));
        if (nativeSettings) Haptics.notification("error");
        if (reason instanceof OchiApiError && [403, 404, 409].includes(reason.status)) needsRefresh = true;
      }
    } finally {
      if (current) {
        setPending(plugin.id, false);
        if (pending().size === 0 && needsRefresh) {
          needsRefresh = false;
          void loader.reload();
        }
      }
    }
  };
  return (
    <>
      <Banner text={error() ?? (loader.data() ? loader.error() : null)} action={<Button size="sm" variant="ghost" label={t("common.retry")} onPress={reload} />} />
      <Section
        title={t("settings.plugins.title")}
        note={t("settings.plugins.note")}
        trailing={<IconButton size="sm" icon="refresh" accessibilityLabel={t("settings.plugins.refresh")} loading={loader.loading()} disabled={pending().size > 0} onPress={reload} />}
      >
        <AsyncView loader={loader}>
          {(plugins) => (
            <If when={plugins().length > 0} else={<EmptyState icon="plug" title={t("settings.plugins.empty")} description={t("settings.plugins.emptyHint")} />}>
              <Each of={plugins()} key={(plugin) => plugin.id}>
                {(plugin, index) => {
                  const on = () => isLocked(plugin()) || plugin().effective_enabled;
                  const skills = () => plugin().skill_ids?.length ?? 0;
                  const mcps = () => plugin().mcp_ids?.length ?? 0;
                  const status = () => [skills() ? skillCount(skills()) : "", mcps() ? mcpCount(mcps()) : "", isLocked(plugin()) ? t("settings.plugins.required") : ""].filter(Boolean).join(" · ");
                  return (
                    <View class={`flex-row items-center gap-3 px-4 py-3 ${nativeSettings ? "min-h-[72px]" : sectionDividerClass}`}>
                      <View class={`items-center justify-center ${nativeSettings ? "size-8 self-start bg-hover rounded-(--radius-md)" : "size-7 bg-accent-soft rounded-(--radius-sm)"}`} style={{ opacity: nativeSettings || on() ? 1 : 0.5 }}><Icon name="puzzle" size={16} strokeWidth={1.8} tone={nativeSettings ? "muted" : "primary"} /></View>
                      <View class="flex-1 min-w-0 gap-0.5" style={{ opacity: nativeSettings || on() ? 1 : 0.55 }}>
                        <Text class="text-[13px] font-medium text-foreground" style={nativeSettings ? nativeSettingsText(palette().type.ui, "medium") : undefined}>{plugin().name}</Text>
                        <If when={plugin().description}>{(text) => <Text class="text-xs text-muted-foreground" style={nativeSettings ? nativeSettingsText(palette().type.sm) : undefined}>{text()}</Text>}</If>
                        <If when={compact() && status()}>{(text) => <Text class="text-[11px] text-muted-foreground">{text()}</Text>}</If>
                        <If when={nativeSettings}><PluginBadges skills={skills()} mcps={mcps()} required={isLocked(plugin())} /></If>
                      </View>
                      <If when={!compact() && !nativeSettings}><PluginBadges skills={skills()} mcps={mcps()} required={isLocked(plugin())} /></If>
                      <SettingsSwitch accessibilityLabel={plugin().name} accessibilityHint={isLocked(plugin()) ? t("settings.plugins.requiredNote") : undefined}
                        checked={on()} disabled={isLocked(plugin()) || loader.loading() || pending().has(plugin().id)} onChange={(value) => void toggle(plugin(), value)} />
                      <If when={nativeSettings && index() < plugins().length - 1}>
                        <View class="absolute inset-x-4 bottom-0" accessible={false} style={{ height: nativeHairline(), backgroundColor: palette().colors.line, pointerEvents: "none" }} />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </If>
          )}
        </AsyncView>
      </Section>
    </>
  );
}

function PluginBadges(props: { skills: number; mcps: number; required: boolean }) {
  return (
    <View class="flex-row flex-wrap gap-1.5">
      <If when={props.skills}><Badge label={skillCount(props.skills)} tone="neutral" /></If>
      <If when={props.mcps}><Badge label={mcpCount(props.mcps)} tone="neutral" icon="plug" /></If>
      <If when={props.required}><Badge label={t(nativeSettings ? "settings.plugins.adminEnabled" : "settings.plugins.required")} tone="accent" icon="lock" /></If>
    </View>
  );
}
