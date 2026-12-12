import { Clipboard, Text, View, effect, signal, untracked, windowSize } from "nsh";
import { Button as BaseButton, Collapsible } from "nsh/base";
import { t } from "nsh/i18n";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Icon,
  IconButton,
  InputField,
  OchiMenu,
  SegmentedControl,
  SelectControl,
  SwitchControl,
} from "../../ui";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import { AsyncView, Banner, FormDialog, attempt, errorText, notify, settingsMotionReduced } from "../settings/kit";
import type { ProviderDto, ProviderProtocol, ProviderSyncResult, ProviderTestResult } from "./api";
import { ADMIN_PREFIX, adminProviders, intFrom, type AdminLayout } from "./common";
import { createAdminCatalog, ModelTableHeader } from "./ModelsAdmin";

const PROTOCOLS: readonly { value: ProviderProtocol; title: string }[] = [
  { value: "open_ai", title: "Chat Completions" },
  { value: "open_ai_responses", title: "Responses" },
  { value: "anthropic", title: "Anthropic Messages" },
  { value: "gemini", title: "Gemini" },
];

const protocolTitle = (protocol: string) => PROTOCOLS.find((entry) => entry.value === protocol)?.title ?? protocol;

interface ProvidersAdminProps extends AdminLayout {
  openOrder?: boolean;
}

type ProviderAction = "test" | "sync" | "metadata" | "toggle";

type Result = { ok: boolean; text: string };
type KeyAction = "keep" | "replace" | "delete";
type Header = { id: number; name: string; value: string; retained: boolean };

function providerTestBanner(result: ProviderTestResult): Result {
  const parts: string[] = [];
  if (result.ok) {
    const count = result.model_count ?? result.models?.length;
    parts.push(
      count !== undefined
        ? t("admin.connectionModelCount", { count })
        : t("admin.connectionSucceeded"),
    );
  } else {
    parts.push(result.error ?? result.detail ?? t("admin.connectionFailed"));
  }
  if (typeof result.latency_ms === "number" && Number.isFinite(result.latency_ms)) {
    parts.push(`${Math.round(result.latency_ms)} ms`);
  }
  if (result.checked_at) {
    const formatted = new Date(result.checked_at).toLocaleString();
    if (formatted && formatted !== "Invalid Date") {
      parts.push(formatted);
    }
  }
  return { ok: result.ok, text: parts.join(" · ") };
}

export function ProvidersAdmin(props: ProvidersAdminProps) {
  const providers = adminProviders();
  const catalog = createAdminCatalog(providers);
  let requestedOrder = false;
  effect(() => {
    if (!props.openOrder) { requestedOrder = false; return; }
    if (!requestedOrder && providers.data() && catalog.models.data()) {
      requestedOrder = true;
      untracked(() => catalog.openOrder());
    }
  });

  // ── Editor ─────────────────────────────────────────────────────────────────
  const editing = signal<ProviderDto | "new" | null>(null);
  const name = signal("");
  const protocol = signal<ProviderProtocol>("open_ai");
  const baseUrl = signal("");
  const apiKey = signal("");
  const keyAction = signal<KeyAction>("keep");
  const timeout = signal("480");
  const catalogProviderId = signal("");
  const enabled = signal(true);
  const discover = signal(true);
  const allowNoKey = signal(false);
  const saving = signal(false);
  const formError = signal<string | null>(null);
  const advanced = signal(false);
  const headers = signal<Header[]>([]);
  let nextHeaderId = 0;

  effect(() => {
    const target = editing();
    if (!target) return;
    untracked(() => {
      const provider = target === "new" ? null : target;
      name.set(provider?.name ?? "");
      protocol.set(provider?.protocol ?? "open_ai");
      baseUrl.set(provider?.base_url ?? "");
      apiKey.set("");
      keyAction.set(provider ? "keep" : "replace");
      timeout.set(String(provider?.timeout_seconds ?? 480));
      catalogProviderId.set(provider?.catalog_provider_id ?? "");
      enabled.set(provider?.enabled ?? true);
      discover.set(provider?.discover_models ?? true);
      allowNoKey.set(provider?.allow_no_key ?? false);
      advanced.set(false);
      headers.set((provider?.header_names ?? []).map((name) => ({ id: nextHeaderId++, name, value: "", retained: true })));
      formError.set(null);
    });
  });

  const validUrl = () => {
    try {
      const url = new URL(baseUrl().trim());
      return ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password;
    } catch {
      return false;
    }
  };
  const canSave = () => name().trim() !== "" && validUrl()
    && (keyAction() !== "replace" || apiKey().trim() !== "" || allowNoKey())
    && /^\d+$/.test(timeout().trim()) && Number(timeout()) >= 5 && Number(timeout()) <= 3600;
  const changeHeader = (id: number, patch: Partial<Pick<Header, "name" | "value">>) =>
    headers.set(headers().map((row) => row.id === id ? { ...row, ...patch } : row));
  const closeEditor = () => {
    if (saving()) return;
    apiKey.set("");
    headers.set([]);
    editing.set(null);
  };
  const save = async () => {
    const target = editing();
    if (!target || saving() || !canSave()) return;
    const rows = headers();
    const provided = Object.fromEntries(rows.filter((row) => row.name.trim() && row.value.trim()).map((row) => [row.name.trim(), row.value]));
    const kept = new Set(rows.filter((row) => row.retained).map((row) => row.name));
    const removed = target === "new" ? [] : (target.header_names ?? []).filter((name) => !kept.has(name));
    const body = {
      name: name().trim(),
      protocol: protocol(),
      base_url: baseUrl().trim(),
      timeout_seconds: intFrom(timeout(), 480),
      catalog_provider_id: catalogProviderId().trim(),
      enabled: enabled(),
      discover_models: discover(),
      allow_no_key: allowNoKey(),
      ...(keyAction() === "replace" && apiKey().trim() ? { api_key: apiKey().trim() } : {}),
      ...(keyAction() === "delete" ? { clear_api_key: true } : {}),
      ...(Object.keys(provided).length ? { headers: provided } : {}),
      ...(removed.length ? { clear_headers: removed } : {}),
    };
    const saved = await attempt({ busy: saving, error: formError }, () =>
      target === "new"
        ? transport.post<ProviderDto>(`${ADMIN_PREFIX}/providers`, body)
        : transport.patch<ProviderDto>(`${ADMIN_PREFIX}/providers/${enc(target.id)}`, body),
    );
    if (!saved) return;
    const list = providers.data() ?? [];
    providers.set(target === "new" ? [...list, saved] : list.map((item) => (item.id === saved.id ? saved : item)));
    closeEditor();
    expanded.set(new Set([...expanded(), saved.id]));
    if (target === "new" && saved.discover_models) void syncProvider(saved, true);
    else notify(t("admin.saved"));
  };

  const active = signal<Record<string, ProviderAction | undefined>>({});
  const outcomes = signal<Record<string, Result | undefined>>({});
  const expanded = signal<ReadonlySet<string>>(new Set());
  const query = signal("");
  const modelFilter = signal<"all" | "enabled">("all");
  let openedFirst = false;
  effect(() => {
    const first = providers.data()?.[0];
    if (!openedFirst && first) {
      openedFirst = true;
      untracked(() => expanded.set(new Set([...expanded(), first.id])));
    }
  });

  const toggleSection = (id: string) => {
    const next = new Set(expanded());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expanded.set(next);
  };

  const runProviderAction = async (id: string, kind: ProviderAction, action: () => Promise<Result | null>) => {
    if (active()[id]) return;
    active.set({ ...active(), [id]: kind });
    outcomes.set({ ...outcomes(), [id]: undefined });
    try {
      const result = await action();
      if (result) outcomes.set({ ...outcomes(), [id]: result });
    } catch (reason) {
      outcomes.set({ ...outcomes(), [id]: { ok: false, text: errorText(reason) } });
    } finally {
      active.set({ ...active(), [id]: undefined });
    }
  };

  const testProvider = (provider: ProviderDto) => runProviderAction(provider.id, "test", async () => {
    const result = await transport.post<ProviderTestResult>(`${ADMIN_PREFIX}/providers/${enc(provider.id)}/test`, {});
    providers.set((providers.data() ?? []).map((entry) => entry.id === provider.id ? { ...entry, last_test: result } : entry));
    return providerTestBanner(result);
  });

  const syncProvider = (provider: ProviderDto, afterCreate = false) => runProviderAction(provider.id, "sync", async () => {
    try {
      const result = await transport.post<ProviderSyncResult>(`${ADMIN_PREFIX}/providers/${enc(provider.id)}/sync`, {});
      const text = afterCreate ? t("admin.modelsSaved", { count: result.imported }) : result.unavailable > 0
        ? t("admin.syncResultUnavailable", { count: result.imported, unavailable: result.unavailable })
        : t("admin.syncResult", { count: result.imported });
      await Promise.all([providers.reload(), catalog.models.reload()]);
      return { ok: true, text };
    } catch (reason) {
      return { ok: false, text: afterCreate ? t("admin.savedWithError", { error: errorText(reason) }) : errorText(reason) };
    }
  });

  const refreshMetadata = (provider: ProviderDto) => runProviderAction(provider.id, "metadata", async () => {
    const { matched, unmatched } = await transport.post<{ matched: number; unmatched: number }>(
      `${ADMIN_PREFIX}/providers/${enc(provider.id)}/metadata/refresh`, {},
    );
    await catalog.models.reload();
    return { ok: true, text: unmatched > 0
      ? t("admin.modelMatchStatus", { count: matched, unmatched })
      : t("admin.modelMatches", { count: matched }) };
  });

  const setProviderEnabled = (provider: ProviderDto, enabled: boolean) => runProviderAction(provider.id, "toggle", async () => {
    const saved = await transport.patch<ProviderDto>(`${ADMIN_PREFIX}/providers/${enc(provider.id)}`, { enabled });
    providers.set((providers.data() ?? []).map((entry) => entry.id === saved.id ? saved : entry));
    return null;
  });

  const requestRemoval = (provider: ProviderDto) => {
    deleteError.set(null);
    toDelete.set(provider);
  };

  // ── Delete ─────────────────────────────────────────────────────────────────
  const toDelete = signal<ProviderDto | null>(null);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const remove = async () => {
    const target = toDelete();
    if (!target || deleting() || active()[target.id]) return;
    const ok = await attempt({ busy: deleting, error: deleteError }, async () => {
      await transport.delete(`${ADMIN_PREFIX}/providers/${enc(target.id)}`);
      return true;
    });
    if (ok) {
      providers.set((providers.data() ?? []).filter((item) => item.id !== target.id));
      toDelete.set(null);
      void catalog.models.reload();
    }
  };

  const addButton = () => <Button size="sm" variant="primary" icon="plus" label={t("admin.addProvider")} onPress={() => editing.set("new")} />;
  const compact = () => windowSize().width <= 720;

  return (
    <>
      {props.heading(
        <View class="flex-row flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" icon="sliders" label={t("admin.orderAndDefault")} disabled={!providers.data() || !catalog.models.data()} onPress={catalog.openOrder} />
          {addButton()}
        </View>,
      )}
      {props.body(
        <>
          <Banner text={providers.data() ? providers.error() : null} action={<Button size="sm" variant="ghost" label={t("common.retry")} onPress={() => void providers.reload()} />} />
          <Banner text={catalog.models.error()} action={<Button size="sm" variant="ghost" label={t("common.retry")} onPress={() => void catalog.models.reload()} />} />
          <AsyncView loader={providers}>
            {(items) => (
              <If when={items().length > 0} else={<View class="rounded-(--radius-lg) bg-raised shadow-sm"><EmptyState icon="sparkles" title={t("admin.noProviders")} action={addButton()} /></View>}>
                <Each of={items()} key={(provider) => provider.id}>
                  {(provider) => {
                    const id = provider().id;
                    const isOpen = () => expanded().has(id);
                    const own = () => catalog.ordered().filter((model) => model.provider_id === id);
                    const enabledCount = () => own().filter((model) => model.enabled).length;
                    const shown = () => {
                      const needle = query().trim().toLocaleLowerCase();
                      return own().filter((model) => (modelFilter() !== "enabled" || model.enabled) && `${model.name} ${model.remote_model}`.toLocaleLowerCase().includes(needle));
                    };
                    const ready = () => provider().has_api_key || provider().allow_no_key;
                    return (
                      <Collapsible
                        open={isOpen()}
                        reveal={!settingsMotionReduced()}
                        class="bg-raised rounded-(--radius-lg) shadow-sm"
                        content={
                          <View class="pb-3 border-t border-border">
                            <View class="px-4 py-3 flex-row flex-wrap items-center gap-2">
                              <InputField class={compact() ? "w-full" : "w-[280px] max-w-full"} leadingIcon="search" placeholder={t("admin.searchModels")} accessibilityLabel={t("admin.searchModels")} value={query()} onChange={({ value }) => query.set(value)} />
                              <SegmentedControl<"all" | "enabled">
                                accessibilityLabel={t("admin.models")}
                                value={modelFilter()}
                                options={[{ value: "all", label: t("admin.all") }, { value: "enabled", label: t("admin.enabled") }]}
                                onChange={(value) => modelFilter.set(value)}
                              />
                              <View class="grow" />
                              <Button size="sm" variant="secondary" icon="refresh" label={t("admin.sync")} loadingLabel={t("admin.syncingEllipsis")} loading={active()[id] === "sync"} disabled={Boolean(active()[id]) || provider().discover_models === false} onPress={() => void syncProvider(provider())} />
                              <Button size="sm" variant="secondary" icon="refresh" label={t("admin.updateMetadata")} loadingLabel={t("admin.updatingMetadata")} loading={active()[id] === "metadata"} disabled={Boolean(active()[id]) || !own().length} onPress={() => void refreshMetadata(provider())} />
                              <IconButton icon="plus" size="sm" accessibilityLabel={t("admin.customModel")} onPress={() => catalog.editNew(provider())} />
                            </View>
                            <AsyncView loader={catalog.models} rows={2}>
                              {() => (
                                <If when={shown().length > 0} else={<EmptyState icon="search" title={t("admin.noModels")} />}>
                                  <ModelTableHeader />
                                  <Each of={shown()} key={(model) => model.id}>
                                    {(model) => catalog.renderModel(model)}
                                  </Each>
                                </If>
                              )}
                            </AsyncView>
                          </View>
                        }
                      >
                        <View class="px-4 pt-4 pb-3 gap-3">
                          <View class="flex-row items-center flex-wrap gap-2.5">
                            <View class="size-[34px] shrink-0 rounded-(--radius-md) bg-sunken border border-border items-center justify-center"><Icon name="cpu" size={20} tone="ink2" /></View>
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text role="header" accessibilityLevel={3} class="text-[15px] font-semibold text-foreground">{provider().name}</Text>
                              <Text class="text-[11px] text-muted-foreground">{protocolTitle(provider().protocol)}</Text>
                            </View>
                            <View class="flex-row shrink-0 items-center gap-1.5">
                              <View class={`size-2 rounded-full ${!provider().enabled ? "bg-muted-foreground" : ready() ? "bg-success" : "bg-warning"}`} />
                              <Text class="text-xs text-ink-2">{t(!provider().enabled ? "common.disabled" : ready() ? "common.enabled" : "admin.noKey")}</Text>
                            </View>
                            <IconButton icon="settings" size="sm" accessibilityLabel={`${t("admin.editProvider")} ${provider().name}`} disabled={Boolean(active()[id])} onPress={() => editing.set(provider())} />
                            <OchiMenu
                              align="end"
                              trigger={<IconButton icon="more-horizontal" size="sm" accessibilityLabel={t("admin.providerActions")} />}
                              entries={[
                                { icon: "check", label: t("admin.testConnection"), disabled: Boolean(active()[id]), onSelect: () => void testProvider(provider()) },
                                { icon: "trash", label: t("admin.deleteProvider"), destructive: true, disabled: Boolean(active()[id]), onSelect: () => requestRemoval(provider()) },
                              ]}
                            />
                            <SwitchControl checked={provider().enabled} disabled={Boolean(active()[id])} accessibilityLabel={t("admin.enableNamed", { name: provider().name })} onChange={(checked) => void setProviderEnabled(provider(), checked)} />
                          </View>
                          <View class={`${compact() ? "gap-2.5" : "flex-row flex-wrap gap-3"} rounded-(--radius-md) bg-sunken p-3`}>
                            <View class={compact() ? "gap-0.5" : "gap-0.5 flex-1 min-w-[110px]"}>
                              <Text class="text-[11px] text-muted-foreground">{t("admin.serviceURL")}</Text>
                              <View class="flex-row items-center gap-0.5">
                                <Text class="min-w-0 shrink text-xs font-mono text-foreground">{provider().base_url}</Text>
                                <IconButton icon="copy" size="sm" accessibilityLabel={t("common.copy")} onPress={() => void Clipboard.writeText(provider().base_url).then(() => notify(t("common.copied"))).catch(() => notify(t("admin.copyFailed"), "danger"))} />
                              </View>
                            </View>
                            <View class={compact() ? "gap-0.5" : "gap-0.5 flex-1 min-w-[95px]"}>
                              <Text class="text-[11px] text-muted-foreground">{t("admin.apiKey")}</Text>
                              <Text class="text-xs text-foreground">{provider().has_api_key ? `••••••  ${t("admin.keyConfigured")}` : t("admin.noKey")}</Text>
                            </View>
                            <View class={compact() ? "gap-0.5" : "gap-0.5 flex-1 min-w-[80px]"}>
                              <Text class="text-[11px] text-muted-foreground">{t("admin.models")}</Text>
                              <Text class="text-xs text-foreground">{catalog.models.data() ? t("admin.enabledModelCount", { count: enabledCount() }) : "—"}</Text>
                            </View>
                          </View>
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Button size="sm" variant="secondary" icon="check" label={t("admin.testConnection")} accessibilityLabel={t("admin.testProviderConnection")} loadingLabel={t("admin.testingEllipsis")} loading={active()[id] === "test"} disabled={Boolean(active()[id])} onPress={() => void testProvider(provider())} />
                            <View class="grow" />
                            <BaseButton
                              accessibilityLabel={`${enabledCount()}/${own().length} ${t("admin.models").toLocaleLowerCase()}`}
                              accessibilityState={{ expanded: isOpen() }}
                              class="h-[28px] px-2.5 gap-1.5 flex-row items-center justify-center rounded-(--radius-field) transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                              onPress={() => toggleSection(id)}
                            >
                              <Icon name={isOpen() ? "chevron-down" : "chevron-right"} size={13} tone="foreground" />
                              <Text class="font-medium text-xs text-foreground">{`${enabledCount()}/${own().length} ${t("admin.models").toLocaleLowerCase()}`}</Text>
                            </BaseButton>
                          </View>
                          <If when={outcomes()[id] ?? (typeof provider().last_test?.ok === "boolean" ? providerTestBanner(provider().last_test!) : undefined)}>
                            {(outcome) => <Banner tone={outcome().ok ? "success" : "danger"} text={outcome().text} />}
                          </If>
                        </View>
                      </Collapsible>
                    );
                  }}
                </Each>
              </If>
            )}
          </AsyncView>
        </>,
      )}
      {catalog.dialogs()}

      <FormDialog
        open={editing() !== null}
        title={editing() === "new" ? t("admin.addProvider") : t("admin.editProviderDialog")}
        saving={saving()}
        saveDisabled={!canSave()}
        error={formError()}
        onSave={() => void save()}
        onClose={closeEditor}
      >
        <InputField label={t("admin.name")} value={name()} autoFocus onChange={({ value }) => name.set(value)} onSubmit={() => void save()} />
        <SelectControl
          label={t("admin.providerProtocol")}
          value={protocol()}
          items={PROTOCOLS.map((entry) => ({ value: entry.value, title: entry.title }))}
          onChange={(next) => {
            if (next) protocol.set(next as ProviderProtocol);
          }}
        />
        <InputField
          label={t("pages.admin.baseUrl")}
          value={baseUrl()}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => baseUrl.set(value)}
          onSubmit={() => void save()}
        />
        <If when={editing() !== "new"}>
          <SelectControl label={t("admin.apiKey")} value={keyAction()} items={[
            { value: "keep", title: t("admin.keepCurrentKey") }, { value: "replace", title: t("admin.setNewKey") }, { value: "delete", title: t("admin.deleteKey") },
          ]} onChange={(value) => { if (value) { keyAction.set(value as KeyAction); apiKey.set(""); } }} />
        </If>
        <If when={editing() === "new" || keyAction() === "replace"}>
          <InputField masked label={t(editing() === "new" ? "admin.apiKey" : "admin.newKey")} value={apiKey()} autoCapitalize="none" autoCorrect={false} autoComplete="new-password" onChange={({ value }) => apiKey.set(value)} onSubmit={() => void save()} />
        </If>
        <SwitchControl checked={enabled()} label={t("admin.enabled")} onChange={(checked) => enabled.set(checked)} />
        <Collapsible open={advanced()} reveal={!settingsMotionReduced()} content={
          <View class="gap-3 pt-2.5">
            <InputField label={t("admin.timeoutSeconds")} value={timeout()} keyboardType="numeric" onChange={({ value }) => timeout.set(value)} onSubmit={() => void save()} />
            <InputField label={t("admin.catalogProviderID")} value={catalogProviderId()} autoCapitalize="none" autoCorrect={false} onChange={({ value }) => catalogProviderId.set(value)} onSubmit={() => void save()} />
            <SwitchControl checked={discover()} label={t("admin.discoverRemoteModels")} onChange={(checked) => discover.set(checked)} />
            <SwitchControl checked={allowNoKey()} label={t("admin.allowWithoutKey")} onChange={(checked) => allowNoKey.set(checked)} />
            <View class="gap-2">
              <Text class="text-xs font-medium text-foreground">{t("admin.requestHeaders")}</Text>
              <Each of={headers()} key={(row) => row.id}>
                {(row) => (
                  <View class="flex-row items-center gap-2">
                    <InputField class="flex-1 min-w-0" value={row().name} readonly={row().retained} accessibilityLabel={t("admin.name")} placeholder={t("admin.name")} autoCapitalize="none" autoCorrect={false} autoComplete="off" onChange={({ value }) => changeHeader(row().id, { name: value })} />
                    <InputField class="flex-1 min-w-0" value={row().value} masked accessibilityLabel={t("admin.value")} placeholder={t(row().retained ? "admin.keepExistingValue" : "admin.value")} autoCapitalize="none" autoCorrect={false} autoComplete="off" onChange={({ value }) => changeHeader(row().id, { value })} onSubmit={() => void save()} />
                    <IconButton icon="trash" size="sm" accessibilityLabel={t("admin.deleteConfigEntry")} onPress={() => headers.set(headers().filter((item) => item.id !== row().id))} />
                  </View>
                )}
              </Each>
              <View class="items-start"><Button size="sm" variant="ghost" icon="plus" label={t("admin.addEntry")} onPress={() => headers.set([...headers(), { id: nextHeaderId++, name: "", value: "", retained: false }])} /></View>
            </View>
          </View>
        }>
          <BaseButton class="flex-row gap-2 items-center py-1" onPress={() => advanced.set(!advanced())}>
            <Icon name={advanced() ? "chevron-down" : "chevron-right"} size={15} tone="muted" />
            <Text class="text-[13px] font-medium text-foreground">{t("admin.advancedSettings")}</Text>
          </BaseButton>
        </Collapsible>
      </FormDialog>

      <ConfirmDialog
        open={toDelete() !== null}
        destructive
        loading={deleting()}
        title={t("admin.deleteProvider")}
        description={deleteError() ?? t("admin.deleteNamed", { name: toDelete()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void remove()}
        onClose={() => { if (!deleting()) toDelete.set(null); }}
      />
    </>
  );
}
