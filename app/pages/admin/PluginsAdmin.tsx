import { Text, View, effect, signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CheckboxControl,
  ConfirmDialog,
  EmptyState,
  IconButton,
  InputField,
  OchiMenu,
  SwitchControl,
} from "../../ui";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import {
  AsyncView,
  Banner,
  FormDialog,
  Hint,
  Pad,
  Section,
  attempt,
  createLoader,
  notify,
} from "../settings/kit";
import type { AdminPluginDto, PluginComponentsDto } from "./api";
import { ADMIN_PREFIX, AdminItem, adminList } from "./common";
import { McpAdmin } from "./McpAdmin";
import { SkillsAdmin } from "./SkillsAdmin";

const MAX_COMPONENTS = 64;
const IDENTIFIER = /^[a-z0-9_-]+$/;

function ComponentPicker(props: {
  title: string;
  items: readonly { id: string; name: string; description: string }[];
  selected: () => ReadonlySet<string>;
  owner: (id: string) => string | undefined;
  onToggle: (id: string, checked: boolean) => void;
}) {
  return (
    <View class="gap-1.5">
      <Text class="text-xs font-medium text-ink-2">{props.title}</Text>
      <If when={props.items.length > 0} else={<Hint text={t("admin.noComponents")} />}>
        <View class="gap-2 rounded-(--radius-field) border border-border p-2.5">
          <Each of={props.items} key={(item) => item.id}>
            {(item) => (
              <View class="gap-0.5">
                <CheckboxControl label={item().name} checked={props.selected().has(item().id)} disabled={Boolean(props.owner(item().id) && !props.selected().has(item().id))} onChange={(checked) => props.onToggle(item().id, checked)} />
                <Hint text={props.owner(item().id) || item().description} />
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** Plugin bundles (skills + MCP servers), the mandatory-default switch and the shared control workspace. */
export function PluginsAdmin() {
  const plugins = adminList<AdminPluginDto>("/plugins");
  const components = createLoader((signal) =>
    transport.get<PluginComponentsDto>(`${ADMIN_PREFIX}/plugins/components`, signal),
  );
  const owner = (kind: "skill_ids" | "mcp_ids", id: string) => plugins.data()?.find((plugin) => plugin[kind]?.includes(id))?.name;
  const refresh = () => { void plugins.reload(); void components.reload(); };

  // ── Editor ─────────────────────────────────────────────────────────────────
  const editing = signal<AdminPluginDto | "new" | null>(null);
  const id = signal("");
  const name = signal("");
  const description = signal("");
  const enabled = signal(true);
  const mandatory = signal(false);
  const skillIds = signal<ReadonlySet<string>>(new Set());
  const mcpIds = signal<ReadonlySet<string>>(new Set());
  const saving = signal(false);
  const changing = signal<string | null>(null);
  const changeError = signal<string | null>(null);
  const formError = signal<string | null>(null);

  effect(() => {
    const target = editing();
    if (!target) return;
    untracked(() => {
      const plugin = target === "new" ? null : target;
      id.set(plugin?.id ?? "");
      name.set(plugin?.name ?? "");
      description.set(plugin?.description ?? "");
      enabled.set(plugin?.enabled ?? true);
      mandatory.set(plugin?.default_enabled ?? false);
      skillIds.set(new Set(plugin?.skill_ids ?? []));
      mcpIds.set(new Set(plugin?.mcp_ids ?? []));
      formError.set(null);
    });
  });

  const toggled = (source: ReadonlySet<string>, key: string, checked: boolean) => {
    const next = new Set(source);
    if (checked) next.add(key);
    else next.delete(key);
    return next;
  };

  const componentCount = () => skillIds().size + mcpIds().size;
  const canSave = () =>
    name().trim() !== "" &&
    (editing() !== "new" || IDENTIFIER.test(id().trim())) &&
    componentCount() > 0 &&
    new TextEncoder().encode(description().trim()).length <= 4000 &&
    componentCount() <= MAX_COMPONENTS;

  const save = async () => {
    const target = editing();
    if (!target || !canSave() || saving() || changing()) return;
    const body = {
      name: name().trim(),
      description: description().trim(),
      enabled: enabled(),
      default_enabled: mandatory(),
      skill_ids: Array.from(skillIds()),
      mcp_ids: Array.from(mcpIds()),
    };
    const saved = await attempt({ busy: saving, error: formError }, () =>
      target === "new"
        ? transport.post<AdminPluginDto>(`${ADMIN_PREFIX}/plugins`, { id: id().trim(), ...body })
        : transport.patch<AdminPluginDto>(`${ADMIN_PREFIX}/plugins/${enc(target.id)}`, body),
    );
    if (!saved) return;
    const list = plugins.data() ?? [];
    plugins.set(target === "new" ? [...list, saved] : list.map((item) => (item.id === saved.id ? saved : item)));
    editing.set(null);
    notify(t("admin.saved"));
  };

  // ── Delete ─────────────────────────────────────────────────────────────────
  const toDelete = signal<AdminPluginDto | null>(null);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const remove = async () => {
    const target = toDelete();
    if (!target || deleting() || changing()) return;
    const ok = await attempt({ busy: deleting, error: deleteError }, async () => {
      await transport.delete(`${ADMIN_PREFIX}/plugins/${enc(target.id)}`);
      return true;
    });
    if (ok) {
      plugins.set((plugins.data() ?? []).filter((item) => item.id !== target.id));
      toDelete.set(null);
    }
  };

  const update = async (plugin: AdminPluginDto, patch: Partial<Pick<AdminPluginDto, "enabled" | "default_enabled">>) => {
    if (changing() || saving() || deleting()) return;
    changing.set(plugin.id);
    try {
      const saved = await attempt({ error: changeError }, () => transport.patch<AdminPluginDto>(`${ADMIN_PREFIX}/plugins/${enc(plugin.id)}`, patch));
      if (saved) plugins.set((plugins.data() ?? []).map((item) => item.id === saved.id ? saved : item));
    } finally {
      changing.set(null);
    }
  };

  return (
    <>
      <SkillsAdmin owner={(id) => owner("skill_ids", id)} onChange={() => void components.reload()} />
      <McpAdmin owner={(id) => owner("mcp_ids", id)} onChange={() => void components.reload()} />
      <AsyncView loader={plugins}>
        {(items) => (
          <Section
            title={t("admin.plugins")}
            description={t("admin.pluginsCardHint", { count: items().length })}
            trailing={
              <View class="flex-row items-center gap-2">
                <IconButton size="sm" icon="refresh" accessibilityLabel={t("admin.refreshPlugins")} loading={plugins.loading() || components.loading()} disabled={Boolean(changing())} onPress={refresh} />
                <Button size="sm" variant="primary" icon="plus" label={t("admin.addPlugin")} disabled={Boolean(changing()) || !components.data()} onPress={() => editing.set("new")} />
              </View>
            }
          >
            <Banner text={changeError() ?? components.error()} action={components.error() ? <Button size="sm" variant="ghost" label={t("common.retry")} onPress={refresh} /> : undefined} />
            <If when={items().length > 0} else={<EmptyState icon="plug" title={t("admin.noPlugins")} />}>
              <Each of={items()} key={(plugin) => plugin.id}>
                {(plugin) => (
                  <AdminItem
                    icon="puzzle"
                    title={plugin().name}
                    subtitle={plugin().description || plugin().id}
                    onPress={() => { if (!changing()) editing.set(plugin()); }}
                    badges={
                      <>
                        <Badge
                          tone="neutral"
                          label={t("admin.pluginComponentsCount", {
                            skills: plugin().skill_ids?.length ?? 0,
                            mcp: plugin().mcp_ids?.length ?? 0,
                          })}
                        />
                      </>
                    }
                    actions={
                      <>
                        <View class="items-center gap-0.5">
                          <Text class="text-[10px] text-muted-foreground">{t("admin.enabledByDefault")}</Text>
                          <SwitchControl checked={plugin().default_enabled} disabled={Boolean(changing())} accessibilityLabel={t("admin.mandatoryNamed", { name: plugin().name })} onChange={(default_enabled) => void update(plugin(), { default_enabled })} />
                        </View>
                        <View class="items-center gap-0.5">
                          <Text class="text-[10px] text-muted-foreground">{t("admin.available")}</Text>
                          <SwitchControl checked={plugin().enabled} disabled={Boolean(changing())} accessibilityLabel={t("admin.publishNamed", { name: plugin().name })} onChange={(enabled) => void update(plugin(), { enabled })} />
                        </View>
                        <OchiMenu align="end" trigger={<IconButton size="sm" icon="more-horizontal" accessibilityLabel={t("admin.editNamed", { name: plugin().name })} disabled={Boolean(changing())} />} entries={[
                          { label: t("admin.editPlugin"), icon: "edit", onSelect: () => editing.set(plugin()) },
                          { label: t("admin.deletePlugin"), icon: "trash", destructive: true, onSelect: () => { deleteError.set(null); toDelete.set(plugin()); } },
                        ]} />
                      </>
                    }
                  />
                )}
              </Each>
            </If>
          </Section>
        )}
      </AsyncView>

      <FormDialog
        open={editing() !== null}
        title={editing() === "new" ? t("admin.addPlugin") : t("admin.editPlugin")}
        saving={saving()}
        saveDisabled={!canSave()}
        error={formError() ?? (componentCount() === 0 ? t("pages.admin.pluginMissing") : null)}
        onSave={() => void save()}
        onClose={() => { if (!saving()) editing.set(null); }}
      >
        <If when={editing() === "new"}>
          <InputField
            label={t("pages.admin.pluginId")}
            description={t("admin.identifierHint")}
            value={id()}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => id.set(value)}
          />
        </If>
        <InputField label={t("admin.name")} value={name()} onChange={({ value }) => name.set(value)} />
        <InputField
          multiline
          label={t("admin.description")}
          value={description()}
          inputClass="min-h-[64px]"
          onChange={({ value }) => description.set(value)}
        />
        <SwitchControl checked={enabled()} label={t("admin.publishToUsers")} onChange={(checked) => enabled.set(checked)} />
        <Pad class="border-t-0 p-0">
          <SwitchControl
            checked={mandatory()}
            label={t("admin.mandatoryPlugin")}
            description={t("admin.mandatoryPluginHint")}
            onChange={(checked) => mandatory.set(checked)}
          />
        </Pad>
        <If when={components.data()} else={<Hint text={components.error() ?? t("admin.loadingPlugins")} />}>
          {(data) => (
            <>
              <ComponentPicker
                title={t("pages.admin.skillsList")}
                items={data().skills}
                selected={skillIds}
                owner={(id) => owner("skill_ids", id)}
                onToggle={(key, checked) => skillIds.set(toggled(skillIds(), key, checked))}
              />
              <ComponentPicker
                title={t("pages.admin.mcpServers")}
                items={data().mcp}
                selected={mcpIds}
                owner={(id) => owner("mcp_ids", id)}
                onToggle={(key, checked) => mcpIds.set(toggled(mcpIds(), key, checked))}
              />
            </>
          )}
        </If>
        <Hint text={t("admin.componentLimit")} />
      </FormDialog>

      <ConfirmDialog
        open={toDelete() !== null}
        destructive
        loading={deleting()}
        title={t("admin.deletePluginQuestion")}
        description={deleteError() ?? t("admin.pluginDeleteDescription", { name: toDelete()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void remove()}
        onClose={() => { if (!deleting()) toDelete.set(null); }}
      />
    </>
  );
}
