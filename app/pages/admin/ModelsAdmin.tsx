import { Text, View, computed, signal, windowSize, type JSX } from "nsh";
import { Button as BaseButton, Radio, RadioGroup } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  IconButton,
  OchiMenu,
  InputField,
  SegmentedControl,
  SelectControl,
  SwitchControl,
} from "../../ui";
import { MediaImage } from "../../ui/MediaSource";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import type { ArtifactDto, ModelDto } from "../settings/api";
import {
  Banner,
  type Loader,
  FormDialog,
  Hint,
  attempt,
  errorText,
  formatDateTime,
  notify,
  notifyError,
  settingsDensity,
} from "../settings/kit";
import type { AdminModelDto, CatalogCapabilities, ModelImageConfig, ModelReasoningConfig, ProviderDto, ReasoningKind } from "./api";
import { createModelMetadataCatalog } from "./ModelMetadataCatalog";
import { ADMIN_PREFIX, adminModels, intFrom, providerName } from "./common";

type ModelKind = ModelDto["kind"];

const KINDS: readonly ModelKind[] = ["chat", "embedding", "image"];
const REASONING: readonly ReasoningKind[] = ["unknown", "none", "effort", "toggle", "budget", "always"];

function ModelTableRow(props: {
  header?: boolean;
  model: JSX.Element;
  capabilities: JSX.Element;
  context: JSX.Element;
  enabled: JSX.Element;
  actions?: JSX.Element;
}) {
  const compact = () => windowSize().width <= 720;
  return (
    <View
      class={`flex-row items-center gap-2 px-4 ${props.header ? "bg-sunken" : "border-t border-border hover:bg-hover"}`}
      style={props.header ? { minHeight: 34 * settingsDensity() } : { paddingVertical: 9 * settingsDensity() }}
    >
      <View class="flex-1 min-w-0">{props.model}</View>
      <If when={!compact()}>
        <View class="min-w-0" style={{ flexBasis: 0, flexGrow: 2.1 }}>{props.capabilities}</View>
        <View class="w-[106px] shrink-0 items-end">{props.context}</View>
      </If>
      <View class="w-[64px] shrink-0 items-center">{props.enabled}</View>
      <View class="w-7 shrink-0 items-center">{props.actions}</View>
    </View>
  );
}

export function ModelTableHeader() {
  const heading = (label: string) => <Text class="text-[11px] font-medium text-muted-foreground">{label}</Text>;
  return (
    <ModelTableRow
      header
      model={heading(t("admin.models"))}
      capabilities={heading(t("admin.capabilities"))}
      context={heading(t("admin.contextWindow"))}
      enabled={heading(t("admin.enabled"))}
    />
  );
}

function ModelTableBadge(props: { label: string; tone: "neutral" | "accent" | "success" }) {
  const colors = () => props.tone === "success" ? "bg-success-soft text-success"
    : props.tone === "accent" ? "bg-accent-soft text-primary" : "bg-hover text-ink-2";
  return (
    <Text class={`px-2 py-0.5 shrink-0 rounded-(--radius-pill) text-[11px] font-medium ${colors()}`}>
      {props.label}
    </Text>
  );
}

function ImageTestPreview(props: { artifact: ArtifactDto }) {
  return (
    <View class="gap-1.5">
      <View class="relative h-36 w-36 max-w-full overflow-hidden rounded-(--radius-md) border border-border bg-sunken">
        <MediaImage url={props.artifact.url} fit="contain" />
      </View>
      <Text class="text-[11px] text-muted-foreground">{props.artifact.name}</Text>
    </View>
  );
}

const kindLabel = (kind: ModelKind) => {
  switch (kind) {
    case "embedding":
      return t("admin.embeddingModel");
    case "image":
      return t("admin.imageModel");
    default:
      return t("admin.chatModel");
  }
};

const reasoningLabel = (kind: ReasoningKind) => {
  switch (kind) {
    case "none":
      return t("admin.reasoningNone");
    case "effort":
      return t("admin.reasoningEffort");
    case "toggle":
      return t("admin.reasoningToggle");
    case "budget":
      return t("admin.reasoningBudget");
    case "always":
      return t("admin.reasoningAlways");
    default:
      return t("admin.unknown");
  }
};

/** The provider cards and the order dialog share one server-backed model catalog. */
export function createAdminCatalog(providers: Loader<ProviderDto[]>) {
  const models = adminModels();
  const ordered = computed(() =>
    (models.data() ?? []).slice().sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
  );
  const order = signal<ModelDto[] | null>(null);
  const defaultId = signal<string | null>(null);
  const orderSaving = signal(false);
  const orderError = signal<string | null>(null);

  const openOrder = () => {
    const published = ordered().filter(
      (model) =>
        model.kind === "chat" &&
        model.enabled &&
        model.available !== false &&
        providers.data()?.some((provider) => provider.id === model.provider_id && provider.enabled),
    );
    defaultId.set((published.find((model) => model.is_default) ?? published[0])?.id ?? null);
    orderError.set(null);
    order.set(published);
  };

  const saveOrder = async () => {
    const list = order();
    if (!list || orderSaving()) return;
    const ok = await attempt({ busy: orderSaving, error: orderError }, async () => {
      await transport.send("PUT", `${ADMIN_PREFIX}/models/order`, {
        model_ids: list.map((model) => model.id),
        default_model_id: defaultId(),
      });
      return true;
    });
    if (ok) {
      order.set(null);
      notify(t("admin.modelOrderSaved"));
      void models.reload();
    }
  };

  const move = (index: number, target: number) => {
    const list = order();
    if (!list || orderSaving() || index === target || target < 0 || target >= list.length) return;
    const next = [...list];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    order.set(next);
  };

  // ── Editor ─────────────────────────────────────────────────────────────────
  type Draft = Omit<CatalogCapabilities, "context_window" | "max_output_tokens" | "efforts" | "metadata" | "image_config"> & {
    context_window: string;
    max_output_tokens: string;
    efforts: string;
    enabled: boolean;
    is_default: boolean;
  };
  type ModelSection = "basic" | "image" | "reasoning" | "metadata";
  const editing = signal<AdminModelDto | { newProviderId: string } | null>(null);
  const existing = () => {
    const target = editing();
    return target && !("newProviderId" in target) ? target : null;
  };
  const providerId = signal<string | null>(null);
  const remoteModel = signal("");
  const section = signal<ModelSection>("basic");
  const changes = signal<Partial<Draft>>({});
  const imageChanges = signal<ModelImageConfig>({});
  const reasoning = signal<ModelReasoningConfig>({});
  const mapping = signal<string | null>(null);
  const saving = signal(false);
  const formError = signal<string | null>(null);
  const storedIdentity = () => {
    const model = existing();
    return model?.provider_id === providerId() && model?.remote_model === remoteModel().trim() ? model : null;
  };
  const metadata = createModelMetadataCatalog({
    providerId,
    remoteModel,
    currentModelId: () => storedIdentity()?.id,
    reference: () => storedIdentity()?.catalog,
    preferredProvider: () =>
      providers.data()?.find((provider) => provider.id === providerId())?.catalog_provider_id || undefined,
    setRemoteModel: (value) => remoteModel.set(value),
  });

  const draft = computed<Draft>(() => {
    const model = existing();
    const values = metadata.staged()?.result.capabilities ?? model;
    return {
      name: values?.name ?? "",
      kind: values?.kind ?? "chat",
      enabled: model?.enabled ?? false,
      is_default: model?.is_default ?? false,
      context_window: String(values?.context_window ?? 0),
      max_output_tokens: String(values?.max_output_tokens ?? 0),
      supports_tools: values?.supports_tools ?? true,
      supports_vision: values?.supports_vision ?? false,
      supports_image_generation: values?.supports_image_generation ?? false,
      structured_output: values?.structured_output ?? false,
      reasoning_kind: (values?.reasoning_kind as ReasoningKind | undefined) ?? "unknown",
      efforts: (values?.efforts ?? []).join(", "),
      default_effort: values?.default_effort ?? "",
      ...changes(),
    };
  });
  const editField = <K extends keyof Draft>(field: K, value: Draft[K]) =>
    changes.set({ ...changes(), [field]: value });
  const reasoningValues = () => ({
    ...(metadata.staged()?.result.capabilities.metadata ?? storedIdentity()?.metadata),
    ...reasoning(),
  });
  const mappingText = () => mapping() ?? JSON.stringify(reasoningValues().effort_mapping ?? {}, null, 2);
  const changeReasoning = <K extends keyof ModelReasoningConfig>(field: K, value: ModelReasoningConfig[K]) =>
    reasoning.set({ ...reasoning(), [field]: value });
  const imageValues = () => ({
    ...(metadata.staged()?.result.capabilities.image_config ?? existing()?.image_config),
    ...imageChanges(),
  });
  const changeImage = <K extends keyof ModelImageConfig>(field: K, value: ModelImageConfig[K]) =>
    imageChanges.set({ ...imageChanges(), [field]: value });
  const editorSection = () =>
    (section() === "image" && draft().kind !== "image") || (section() === "reasoning" && draft().kind !== "chat")
      ? "basic"
      : section();
  const imageFieldRow = () => windowSize().width <= 720 ? "gap-3" : "flex-row gap-3";

  const editModel = (target: AdminModelDto | { newProviderId: string }) => {
    const creating = "newProviderId" in target;
    metadata.reset();
    changes.set({});
    imageChanges.set({});
    reasoning.set({});
    mapping.set(null);
    section.set("basic");
    providerId.set(creating ? target.newProviderId : target.provider_id);
    remoteModel.set(creating ? "" : target.remote_model);
    formError.set(null);
    editing.set(target);
  };
  const canSave = () =>
    !metadata.resolving() && draft().name.trim() !== "" && remoteModel().trim() !== "" && providerId() !== null;
  const closeModel = () => {
    if (saving()) return;
    metadata.reset();
    editing.set(null);
  };

  const save = async () => {
    const target = editing();
    if (!target || saving() || !canSave()) return;
    const creating = "newProviderId" in target;
    const selected = metadata.staged();
    const { context_window, max_output_tokens, efforts, name, default_effort, ...changed } = changes();
    const kind = draft().reasoning_kind;
    const configurable = draft().kind === "chat" && ["effort", "toggle", "budget"].includes(kind);
    const modelMetadata = { ...reasoning() };
    if (configurable && mapping() !== null) {
      try {
        const value: unknown = JSON.parse(mapping()?.trim() || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        modelMetadata.effort_mapping = value as Record<string, unknown>;
      } catch {
        formError.set(t("admin.invalidParameterMapping"));
        section.set("reasoning");
        return;
      }
    }
    const clearEffort =
      (changed.reasoning_kind !== undefined && kind !== "effort" && kind !== "toggle") ||
      (changed.kind !== undefined && changed.kind !== "chat");
    const clearReasoning = !configurable && (changed.reasoning_kind !== undefined || changed.kind !== undefined);
    const body = {
      ...changed,
      ...(Object.keys(imageChanges()).length ? { image_config: imageChanges() } : {}),
      ...(name !== undefined || (creating && !selected) ? { name: draft().name.trim() } : {}),
      ...(context_window !== undefined ? { context_window: intFrom(context_window, 0) } : {}),
      ...(max_output_tokens !== undefined ? { max_output_tokens: intFrom(max_output_tokens, 0) } : {}),
      ...(clearEffort
        ? { efforts: [], default_effort: "" }
        : {
            ...(efforts !== undefined
              ? {
                  efforts: efforts
                    .split(",")
                    .map((value) => value.trim())
                    .filter(Boolean),
                }
              : {}),
            ...(default_effort !== undefined ? { default_effort: default_effort.trim() } : {}),
          }),
      ...(clearReasoning
        ? {
            metadata: {
              effort_parameter: "",
              effort_mapping: {},
              reasoning_budget: 0,
              reasoning_budget_min: 0,
              reasoning_budget_max: 0,
            },
          }
        : configurable && Object.keys(modelMetadata).length
          ? { metadata: modelMetadata }
          : {}),
      ...(creating || target.provider_id !== providerId() ? { provider_id: providerId() } : {}),
      ...(creating || target.remote_model !== remoteModel().trim() ? { remote_model: remoteModel().trim() } : {}),
      ...(creating ? { enabled: draft().enabled } : {}),
      ...(changed.enabled === false || (changed.kind && changed.kind !== "chat") ? { is_default: false } : {}),
      ...(selected ? { catalog_selection: selected.selection } : {}),
    };
    const saved = await attempt({ busy: saving, error: formError }, () =>
      creating
        ? transport.post<AdminModelDto>(`${ADMIN_PREFIX}/models`, body)
        : transport.patch<AdminModelDto>(`${ADMIN_PREFIX}/models/${enc(target.id)}`, body),
    );
    if (!saved) return;
    const list = models.data() ?? [];
    models.set(creating ? [...list, saved] : list.map((item) => (item.id === saved.id ? saved : item)));
    if (saved.is_default || (!creating && target.is_default)) void models.reload();
    closeModel();
    notify(t(selected ? "admin.catalogApplied" : "admin.saved"));
  };

  // ── Test / delete ──────────────────────────────────────────────────────────
  const testing = signal<ReadonlySet<string>>(new Set());
  const publishing = signal<ReadonlySet<string>>(new Set());
  const matching = signal<ReadonlySet<string>>(new Set());
  const setBusy = (state: typeof testing, id: string, busy: boolean) => {
    const next = new Set(state());
    if (busy) next.add(id);
    else next.delete(id);
    state.set(next);
  };
  const outcomes = signal<Record<string, { ok: boolean; text: string; artifact?: ArtifactDto }>>({});
  const testModel = async (model: ModelDto) => {
    if (testing().has(model.id)) return;
    setBusy(testing, model.id, true);
    try {
      const result = await transport.post<NonNullable<AdminModelDto["last_test"]>>(
        `${ADMIN_PREFIX}/models/${enc(model.id)}/test`,
        {},
      );
      models.set((models.data() ?? []).map((item) => (item.id === model.id ? { ...item, last_test: result } : item)));
      outcomes.set({
        ...outcomes(),
        [model.id]: {
          ok: result.ok,
          artifact: result.artifact,
          text: result.ok
            ? result.parameter_accepted
              ? t("admin.modelAvailableWithParams")
              : t("admin.modelAvailable")
            : (result.error ?? result.detail ?? t("admin.testFailed")),
        },
      });
    } catch (reason) {
      outcomes.set({ ...outcomes(), [model.id]: { ok: false, text: t("admin.testFailed") } });
      notifyError(reason);
    } finally {
      setBusy(testing, model.id, false);
    }
  };

  const autoMatch = async (model: AdminModelDto) => {
    if (matching().has(model.id) || publishing().has(model.id)) return;
    setBusy(matching, model.id, true);
    try {
      const saved = await transport.post<AdminModelDto>(`${ADMIN_PREFIX}/models/${enc(model.id)}/catalog`, {
        mode: "auto",
      });
      models.set((models.data() ?? []).map((item) => (item.id === saved.id ? saved : item)));
      outcomes.set({ ...outcomes(), [model.id]: { ok: true, text: t("admin.autoMatched") } });
    } catch (reason) {
      outcomes.set({ ...outcomes(), [model.id]: { ok: false, text: errorText(reason) } });
    } finally {
      setBusy(matching, model.id, false);
    }
  };

  const publish = async (model: AdminModelDto, enabled: boolean) => {
    if (publishing().has(model.id) || matching().has(model.id)) return;
    setBusy(publishing, model.id, true);
    try {
      const saved = await transport.patch<AdminModelDto>(`${ADMIN_PREFIX}/models/${enc(model.id)}`, {
        enabled,
        ...(enabled ? {} : { is_default: false }),
      });
      models.set((models.data() ?? []).map((item) => (item.id === model.id ? saved : item)));
    } catch (reason) {
      outcomes.set({ ...outcomes(), [model.id]: { ok: false, text: errorText(reason) } });
    } finally {
      setBusy(publishing, model.id, false);
    }
  };

  const toDelete = signal<ModelDto | null>(null);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const remove = async () => {
    const target = toDelete();
    if (!target || deleting() || testing().has(target.id) || publishing().has(target.id) || matching().has(target.id))
      return;
    const ok = await attempt({ busy: deleting, error: deleteError }, async () => {
      await transport.delete(`${ADMIN_PREFIX}/models/${enc(target.id)}`);
      return true;
    });
    if (ok) {
      models.set((models.data() ?? []).filter((item) => item.id !== target.id));
      toDelete.set(null);
    }
  };

  const renderModel = (model: () => AdminModelDto) => {
    const title = () => model().name || model().remote_model;
    const outcome = () => outcomes()[model().id];
    return (
      <View>
        <ModelTableRow
          model={<BaseButton class="min-w-0 gap-0.5" accessibilityLabel={title()} onPress={() => editModel(model())}>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-xs font-semibold text-foreground">{title()}</Text>
              <If when={model().is_default}>
                <ModelTableBadge tone="accent" label={t("pages.admin.defaultBadge")} />
              </If>
            </View>
            <Text class="text-[11px] text-muted-foreground font-mono truncate">{model().remote_model}</Text>
            <If when={model().available === false}>
              <Text class="text-[11px] text-destructive">{t("admin.remoteUnavailable")}</Text>
            </If>
          </BaseButton>}
          capabilities={
            <View class="flex-row flex-wrap gap-1">
              <If when={model().kind === "image" || model().supports_image_generation}>
                <ModelTableBadge tone="accent" label={t("admin.imageGeneration")} />
              </If>
              <If when={model().kind === "embedding"}>
                <ModelTableBadge tone="neutral" label={t("admin.embeddingModel")} />
              </If>
              <If when={model().supports_vision}>
                <ModelTableBadge tone="accent" label={t("admin.imageUnderstanding")} />
              </If>
              <If when={!["none", "unknown"].includes(model().reasoning_kind)}>
                <ModelTableBadge tone="success" label={t("admin.reasoning")} />
              </If>
              <If when={model().supports_tools}>
                <ModelTableBadge tone="neutral" label={t("admin.toolCalling")} />
              </If>
            </View>}
          context={<Text class="text-right text-xs text-muted-foreground">
              {model().context_window > 0 ? OchiInfo.contextLabel(model().context_window) : "—"}
            </Text>}
          enabled={<SwitchControl
            checked={model().enabled}
            accessibilityLabel={t("admin.enableNamed", { name: title() })}
            disabled={publishing().has(model().id) || matching().has(model().id)}
            onChange={(checked) => void publish(model(), checked)}
          />}
          actions={<OchiMenu
            align="end"
            trigger={<IconButton icon="more-horizontal" size="sm" accessibilityLabel={t("admin.modelActions")} />}
            entries={[
              {
                label: t("admin.editCapabilities"),
                icon: "settings",
                disabled: publishing().has(model().id),
                onSelect: () => editModel(model()),
              },
              {
                label: t("admin.browseCatalog"),
                icon: "search",
                onSelect: () => {
                  editModel(model());
                  metadata.browse();
                },
              },
              {
                label: t("admin.autoMatch"),
                icon: "refresh",
                disabled: matching().has(model().id) || publishing().has(model().id),
                onSelect: () => void autoMatch(model()),
              },
              {
                label: t("admin.testModel"),
                icon: "check",
                disabled: testing().has(model().id),
                onSelect: () => void testModel(model()),
              },
              {
                label: t("common.delete"),
                icon: "trash",
                destructive: true,
                disabled: publishing().has(model().id) || testing().has(model().id) || matching().has(model().id),
                onSelect: () => {
                  deleteError.set(null);
                  toDelete.set(model());
                },
              },
            ]}
          />}
        />
        <If when={outcome()}>
          {(result) => (
            <View class="gap-2 px-3 pb-2">
              <Banner text={result().text} tone={result().ok ? "success" : "danger"} />
              <If when={result().artifact}>{(artifact) => <ImageTestPreview artifact={artifact()} />}</If>
            </View>
          )}
        </If>
      </View>
    );
  };

  const dialogs = () => (
    <>
      <FormDialog
        open={order() !== null}
        title={t("admin.orderAndDefault")}
        description={t("admin.modelOrderHint")}
        saving={orderSaving()}
        error={orderError()}
        saveDisabled={!order()?.length}
        onSave={() => void saveOrder()}
        onClose={() => {
          if (!orderSaving()) order.set(null);
        }}
      >
        <If when={order()?.length} else={<EmptyState icon="sparkles" title={t("admin.noEnabledChatModels")} />}>
          <RadioGroup axis="vertical" accessibilityLabel={t("settings.defaultModel")}>
            <Each of={order() ?? []} key={(model) => model.id}>
              {(model, index) => (
                <View class="flex-row items-center gap-1.5 px-2 py-2 border-b border-border">
                  <Radio
                    checked={defaultId() === model().id}
                    disabled={orderSaving()}
                    class="group flex-1 flex-row items-center gap-2"
                    accessibilityLabel={t("admin.defaultModelNamed", { name: model().name })}
                    onChange={() => defaultId.set(model().id)}
                  >
                    <View class="size-4 rounded-(--radius-pill) border border-line-strong items-center justify-center">
                      <View class="size-2 rounded-(--radius-pill) bg-transparent group-checked:bg-primary" />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-xs font-medium text-foreground truncate">{model().name}</Text>
                      <Text class="text-[11px] text-muted-foreground">
                        {providerName(providers.data(), model().provider_id)}
                      </Text>
                    </View>
                    <If when={model().id === defaultId()}>
                      <Badge label={t("pages.admin.defaultBadge")} tone="accent" />
                    </If>
                  </Radio>
                  <IconButton
                    icon="chevron-up"
                    size="sm"
                    disabled={orderSaving() || index() === 0}
                    accessibilityLabel={t("admin.moveToTopNamed", { name: model().name })}
                    onPress={() => move(index(), 0)}
                  />
                  <IconButton
                    icon="arrow-up"
                    size="sm"
                    disabled={orderSaving() || index() === 0}
                    accessibilityLabel={t("admin.moveUpNamed", { name: model().name })}
                    onPress={() => move(index(), index() - 1)}
                  />
                  <IconButton
                    icon="arrow-down"
                    size="sm"
                    disabled={orderSaving() || index() >= (order()?.length ?? 0) - 1}
                    accessibilityLabel={t("admin.moveDownNamed", { name: model().name })}
                    onPress={() => move(index(), index() + 1)}
                  />
                </View>
              )}
            </Each>
          </RadioGroup>
        </If>
      </FormDialog>

      <FormDialog
        open={editing() !== null}
        title={editing() && "newProviderId" in editing()! ? t("admin.customModel") : t("admin.editCapabilities")}
        saving={saving()}
        saveDisabled={!canSave()}
        error={formError()}
        onSave={() => void save()}
        onClose={closeModel}
      >
        <SegmentedControl<ModelSection>
          accessibilityLabel={t("admin.modelConfigSections")}
          value={editorSection()}
          options={[
            { value: "basic", label: t("admin.general") },
            ...(draft().kind === "image" ? [{ value: "image", label: t("admin.image") } as const] : []),
            ...(draft().kind === "chat" ? [{ value: "reasoning", label: t("admin.reasoning") } as const] : []),
            { value: "metadata", label: t("admin.metadata") },
          ]}
          onChange={section.set}
        />
        {metadata.render(saving)}
        <If when={editorSection() === "basic"}>
          <InputField
            label={t("admin.name")}
            value={draft().name}
            autoFocus
            onChange={({ value }) => editField("name", value)}
            onSubmit={() => void save()}
          />
          <SelectControl
            label={t("admin.provider")}
            value={providerId()}
            placeholder={t("admin.chooseProvider")}
            items={(providers.data() ?? []).map((provider) => ({ value: provider.id, title: provider.name }))}
            onChange={(next) => {
              metadata.reset();
              providerId.set(next);
            }}
          />
          <InputField
            label={t("pages.admin.remoteModel")}
            value={remoteModel()}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => {
              metadata.clearSelection();
              remoteModel.set(value);
            }}
            onSubmit={() => void save()}
          />
          <SegmentedControl<ModelKind>
            accessibilityLabel={t("admin.type")}
            value={draft().kind}
            options={KINDS.map((entry) => ({ value: entry, label: kindLabel(entry) }))}
            onChange={(next) => changes.set({
              ...changes(),
              kind: next,
              ...(next === "image" ? { supports_image_generation: true } : {}),
            })}
          />
          <SwitchControl
            checked={draft().enabled}
            label={t("admin.publishToUsers")}
            onChange={(checked) => editField("enabled", checked)}
          />
          <If when={draft().kind !== "image"}>
            <InputField
              label={t("admin.contextWindow")}
              value={draft().context_window}
              keyboardType="numeric"
              onChange={({ value }) => editField("context_window", value)}
            />
          </If>
          <If when={draft().kind === "chat"}>
            <InputField
              label={t("admin.maxOutputCapability")}
              description={t("admin.maxOutputHint")}
              value={draft().max_output_tokens}
              keyboardType="numeric"
              onChange={({ value }) => editField("max_output_tokens", value)}
            />
            <SwitchControl
              checked={draft().supports_tools}
              label={t("admin.toolCalling")}
              onChange={(checked) => editField("supports_tools", checked)}
            />
            <SwitchControl
              checked={draft().supports_vision}
              label={t("admin.imageUnderstanding")}
              onChange={(checked) => editField("supports_vision", checked)}
            />
            <SwitchControl
              checked={draft().supports_image_generation}
              label={t("admin.imageGeneration")}
              onChange={(checked) => editField("supports_image_generation", checked)}
            />
            <SwitchControl
              checked={draft().structured_output}
              label={t("admin.structuredOutput")}
              onChange={(checked) => editField("structured_output", checked)}
            />
            <SwitchControl
              checked={draft().is_default && draft().enabled}
              label={t("admin.defaultModel")}
              disabled={
                existing()?.available === false ||
                providers.data()?.find((item) => item.id === providerId())?.enabled === false
              }
              onChange={(checked) => {
                changes.set({ ...changes(), is_default: checked, ...(checked ? { enabled: true } : {}) });
              }}
            />
          </If>
        </If>
        <If when={editorSection() === "image"}>
          <View class={imageFieldRow()}>
            <InputField
              class="flex-1 min-w-0"
              label={t("admin.size")}
              value={imageValues().size ?? ""}
              placeholder={t("admin.providerDefault")}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => changeImage("size", value)}
            />
            <InputField
              class="flex-1 min-w-0"
              label={t("admin.quality")}
              value={imageValues().quality ?? ""}
              placeholder={t("admin.providerDefault")}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => changeImage("quality", value)}
            />
          </View>
          <View class={imageFieldRow()}>
            <SelectControl
              class="flex-1 min-w-0"
              label={t("admin.outputFormat")}
              value={imageValues().output_format ?? ""}
              items={[
                { value: "", title: t("admin.providerDefault") },
                ...["png", "jpeg", "webp"].map((value) => ({ value, title: value.toUpperCase() })),
              ]}
              onChange={(value) => changeImage("output_format", value ?? "")}
            />
            <SelectControl
              class="flex-1 min-w-0"
              label={t("admin.background")}
              value={imageValues().background ?? ""}
              items={[
                { value: "", title: t("admin.providerDefault") },
                { value: "auto", title: t("admin.automatic") },
                { value: "opaque", title: t("admin.opaque") },
                { value: "transparent", title: t("admin.transparent") },
              ]}
              onChange={(value) => changeImage("background", value ?? "")}
            />
          </View>
          <SwitchControl
            label={t("admin.referenceImageEditing")}
            checked={imageValues().supports_edit ?? false}
            onChange={(checked) => changeImage("supports_edit", checked)}
          />
        </If>
        <If when={editorSection() === "reasoning"}>
          <SelectControl
            label={t("admin.reasoningMode")}
            value={draft().reasoning_kind}
            items={REASONING.map((entry) => ({ value: entry, title: reasoningLabel(entry) }))}
            onChange={(next) => {
              if (!next || next === draft().reasoning_kind) return;
              if (next === "toggle" && !draft().efforts) changes.set({ ...changes(), efforts: "on, off" });
              editField("reasoning_kind", next as ReasoningKind);
            }}
          />
          <If when={["effort", "toggle", "budget"].includes(draft().reasoning_kind)}>
            <InputField
              label={t("admin.reasoningParameter")}
              value={reasoningValues().effort_parameter ?? ""}
              placeholder="reasoning_effort"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => changeReasoning("effort_parameter", value.trim())}
            />
          </If>
          <If when={draft().reasoning_kind === "effort" || draft().reasoning_kind === "toggle"}>
            <InputField
              label={t("admin.supportedLevels")}
              value={draft().efforts}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => editField("efforts", value)}
            />
            <SelectControl
              label={t("admin.defaultLevel")}
              value={draft().default_effort}
              items={[
                { value: "", title: t("admin.providerDefault") },
                ...draft()
                  .efforts.split(",")
                  .map((value) => value.trim())
                  .filter(Boolean)
                  .map((value) => ({ value, title: value })),
              ]}
              onChange={(value) => editField("default_effort", value ?? "")}
            />
          </If>
          <If when={draft().reasoning_kind === "budget"}>
            <Each
              of={
                [
                  { field: "reasoning_budget_min", label: "admin.budgetMinimum" },
                  { field: "reasoning_budget_max", label: "admin.budgetMaximum" },
                  { field: "reasoning_budget", label: "admin.budgetDefault" },
                ] as const
              }
              key={(item) => item.field}
            >
              {(item) => (
                <InputField
                  label={t(item().label)}
                  value={String(reasoningValues()[item().field] ?? 0)}
                  keyboardType="numeric"
                  onChange={({ value }) => changeReasoning(item().field, Math.max(0, intFrom(value, 0)))}
                />
              )}
            </Each>
          </If>
          <If when={["effort", "toggle", "budget"].includes(draft().reasoning_kind)}>
            <InputField
              label={t("admin.parameterMapping")}
              multiline
              value={mappingText()}
              inputClass="min-h-[100px] font-mono"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => mapping.set(value)}
            />
          </If>
        </If>
        <If when={editorSection() === "metadata"}>
          <If when={existing()?.source}>
            {(source) => (
              <Hint
                text={t(
                  source() === "remote"
                    ? "admin.sourceRemote"
                    : source() === "catalog"
                      ? "admin.sourceCatalog"
                      : "admin.sourceCustom",
                )}
              />
            )}
          </If>
          <If when={existing()?.last_test}>
            {(last) => (
              <>
                <Banner
                  tone={last().ok ? "success" : "danger"}
                  text={last().ok ? t("admin.modelAvailable") : (last().error ?? t("admin.testFailed"))}
                />
                <Hint
                  text={[last().checked_at && formatDateTime(last().checked_at), last().detail]
                    .filter(Boolean)
                    .join(" · ")}
                />
                <If when={last().artifact}>{(artifact) => <ImageTestPreview artifact={artifact()} />}</If>
              </>
            )}
          </If>
        </If>
      </FormDialog>

      <ConfirmDialog
        open={toDelete() !== null}
        destructive
        loading={deleting()}
        title={t("pages.admin.deleteModel")}
        description={deleteError() ?? t("admin.deleteNamed", { name: toDelete()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void remove()}
        onClose={() => {
          if (!deleting()) toDelete.set(null);
        }}
      />
    </>
  );
  return {
    models,
    ordered,
    openOrder,
    editNew: (provider: ProviderDto) => editModel({ newProviderId: provider.id }),
    renderModel,
    dialogs,
  };
}
