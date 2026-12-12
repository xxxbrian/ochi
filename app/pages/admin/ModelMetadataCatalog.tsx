import { Text, View, cleanup, effect, signal, untracked } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Button, InputField, SelectControl } from "../../ui";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import { Banner, errorText } from "../settings/kit";
import type { CatalogModelSummary, CatalogProviderSummary, CatalogReference, CatalogResolveResult, CatalogSelection } from "./api";
import { ADMIN_PREFIX } from "./common";

const CATALOG_PATH = `${ADMIN_PREFIX}/catalog`;
const RESULTS_STEP = 20;

type StagedMetadata = { selection: CatalogSelection; result: Extract<CatalogResolveResult, { matched: true }> };

interface CatalogEditor {
  providerId: () => string | null;
  remoteModel: () => string;
  currentModelId: () => string | undefined;
  reference: () => CatalogReference | null | undefined;
  preferredProvider: () => string | undefined;
  setRemoteModel: (value: string) => void;
}

export function createModelMetadataCatalog(editor: CatalogEditor) {
  const staged = signal<StagedMetadata | null>(null);
  const opened = signal(false);
  const providers = signal<CatalogProviderSummary[] | null>(null);
  const selectedProvider = signal<string | null>(null);
  const query = signal("");
  const results = signal<CatalogModelSummary[] | null>(null);
  const visible = signal(RESULTS_STEP);
  const error = signal<string | null>(null);
  const searchError = signal<string | null>(null);
  const loadingProviders = signal(false);
  const resolving = signal(false);
  const status = signal<"missing" | null>(null);
  let providerRequest: AbortController | undefined;
  let searchRequest: AbortController | undefined;
  let resolveRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelResolve = () => {
    resolveRequest?.abort();
    resolving.set(false);
  };
  const clearSelection = () => {
    cancelResolve();
    staged.set(null);
    status.set(null);
    error.set(null);
  };
  const closeBrowse = () => {
    providerRequest?.abort();
    loadingProviders.set(false);
    opened.set(false);
  };
  const reset = () => {
    clearSelection();
    closeBrowse();
    selectedProvider.set(null);
    query.set("");
  };
  cleanup(() => {
    providerRequest?.abort();
    searchRequest?.abort();
    resolveRequest?.abort();
    clearTimeout(searchTimer);
  });

  const loadProviders = async () => {
    providerRequest?.abort();
    const request = new AbortController();
    providerRequest = request;
    loadingProviders.set(true);
    error.set(null);
    try {
      const items = await transport.get<CatalogProviderSummary[]>(`${CATALOG_PATH}/providers`, request.signal);
      if (!request.signal.aborted) providers.set(items);
    } catch (reason) {
      if (!request.signal.aborted) error.set(errorText(reason));
    } finally {
      if (!request.signal.aborted) loadingProviders.set(false);
    }
  };

  const browse = () => {
    if (opened()) { closeBrowse(); error.set(null); return; }
    const preferred = staged()?.result.reference.provider_id ?? editor.reference()?.provider_id ?? editor.preferredProvider();
    selectedProvider.set(preferred ?? null);
    query.set("");
    opened.set(true);
    error.set(null);
    if (!providers() && !loadingProviders()) void loadProviders();
  };

  effect(() => {
    const open = opened();
    const provider = selectedProvider();
    const terms = query().trim();
    untracked(() => {
      searchRequest?.abort();
      clearTimeout(searchTimer);
      results.set(null);
      searchError.set(null);
      visible.set(RESULTS_STEP);
      if (!open || !provider) return;
      const request = new AbortController();
      searchRequest = request;
      searchTimer = setTimeout(() => {
        void transport.get<CatalogModelSummary[]>(`${CATALOG_PATH}/models?provider=${enc(provider)}&q=${enc(terms)}`, request.signal)
          .then((items) => { if (!request.signal.aborted) results.set(items); })
          .catch((reason) => { if (!request.signal.aborted) searchError.set(errorText(reason)); });
      }, 200);
    });
  });

  const resolve = async (candidate?: CatalogModelSummary) => {
    const provider = editor.providerId();
    const entered = editor.remoteModel().trim();
    const remote = entered || candidate?.id;
    if (!provider || !remote) return;
    cancelResolve();
    const request = new AbortController();
    resolveRequest = request;
    resolving.set(true);
    error.set(null);
    status.set(null);
    const modelId = editor.currentModelId();
    const selection: CatalogSelection = candidate ? {
      mode: "selected", catalog_provider_id: candidate.provider_id, catalog_model_id: candidate.id,
    } : { mode: "auto" };
    const selected = candidate ? `&catalog_provider_id=${enc(candidate.provider_id)}&catalog_model_id=${enc(candidate.id)}` : "";
    try {
      const result = await transport.get<CatalogResolveResult>(
        `${CATALOG_PATH}/resolve?provider_id=${enc(provider)}&model=${enc(remote)}${modelId ? `&model_id=${enc(modelId)}` : ""}${selected}`,
        request.signal,
      );
      if (request.signal.aborted) return;
      if (result.matched) {
        if (!entered) editor.setRemoteModel(remote);
        staged.set({ selection, result });
        closeBrowse();
      } else {
        status.set("missing");
      }
    } catch (reason) {
      if (!request.signal.aborted) error.set(errorText(reason));
    } finally {
      if (!request.signal.aborted) resolving.set(false);
    }
  };

  const render = (saving: () => boolean) => {
    const reference = () => staged()?.result.reference ?? editor.reference();
    const resultLabel = () => {
      const item = reference();
      if (item?.provider_id && item.id) return `${item.provider_id} · ${item.id}`;
      if (item?.match === "family") return t("admin.metadataFamily");
      return null;
    };
    return (
      <View class="gap-2 rounded-(--radius-md) border border-border p-3">
        <Text class="text-xs font-medium text-ink-2">{t("admin.metadata")}</Text>
        <If when={resultLabel()}>
          {(label) => <Text class="text-xs text-muted-foreground font-mono">{label()}</Text>}
        </If>
        <View class="flex-row flex-wrap gap-2">
          <Button size="sm" variant="secondary" label={t("admin.autoMatch")} loadingLabel={t("admin.matchingEllipsis")} loading={resolving() && !opened()} disabled={saving() || resolving() || !editor.providerId() || !editor.remoteModel().trim()} onPress={() => void resolve()} />
          <Button size="sm" variant="secondary" label={t(opened() ? "common.close" : "admin.browseCatalog")} disabled={saving() || resolving() || !editor.providerId()} onPress={browse} />
          <If when={staged()}><Button size="sm" variant="ghost" label={t("common.reset")} disabled={saving() || resolving()} onPress={clearSelection} /></If>
        </View>
        <If when={status() === "missing"}><Text class="text-xs text-muted-foreground">{t("admin.modelNotInCatalog")}</Text></If>
        <Banner text={error()} />
        <If when={opened()}>
          <View class="gap-2">
            <If when={loadingProviders()}><Text class="text-xs text-muted-foreground">{t("admin.loading")}</Text></If>
            <If when={!providers() && !loadingProviders()}><Button size="sm" variant="ghost" label={t("common.retry")} onPress={() => void loadProviders()} /></If>
            <If when={providers()}>
              <SelectControl
                label={t("admin.catalogProvider")}
                value={selectedProvider()}
                placeholder={t("admin.chooseProvider")}
                searchable
                disabled={saving() || resolving()}
                items={(providers() ?? []).map((item) => ({ value: item.id, title: item.name || item.id }))}
                onChange={(value) => selectedProvider.set(value)}
              />
            </If>
            <If when={selectedProvider()}>
              <InputField value={query()} leadingIcon="search" accessibilityLabel={t("admin.searchCatalogModels")} placeholder={t("admin.searchModels")} onChange={({ value }) => query.set(value)} />
              <Banner text={searchError()} />
              <If when={!results() && !searchError()}><Text class="text-xs text-muted-foreground">{t("admin.loading")}</Text></If>
              <If when={results()?.length === 0}><Text class="text-xs text-muted-foreground">{t("admin.noResults")}</Text></If>
              <Each of={(results() ?? []).slice(0, visible())} key={(item) => item.id}>
                {(item) => (
                  <BaseButton accessibilityLabel={`${item().name || item().id} · ${item().id}`} class="flex-row items-center gap-2 border-t border-border px-1 py-2 hover:bg-hover" disabled={saving() || resolving()} onPress={() => void resolve(item())}>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-xs font-medium text-foreground">{item().name || item().id}</Text>
                      <Text class="text-[11px] font-mono text-muted-foreground">{item().id}</Text>
                    </View>
                    <If when={item().limit?.context}>
                      {(context) => <Text class="text-xs text-muted-foreground">{Math.round(context() / 1000)}k</Text>}
                    </If>
                  </BaseButton>
                )}
              </Each>
              <If when={(results()?.length ?? 0) > visible()}><Button size="sm" variant="ghost" label={t("common.loadMore")} onPress={() => visible.set(visible() + RESULTS_STEP)} /></If>
            </If>
          </View>
        </If>
      </View>
    );
  };
  return { staged, resolving, render, reset, clearSelection, browse };
}
