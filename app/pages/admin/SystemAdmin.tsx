import { Text, View, cleanup, effect, signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { Badge, Button, ConfirmDialog, InputField, SelectControl, StatusPill, SwitchControl } from "../../ui";
import { errorText, isAbort } from "../../lib/async";
import { transport, activeLocale } from "../../lib/state";
import type { AndroidReleaseDto, ClientReleasesDto } from "../settings/api";
import {
  androidReleaseDownloadUrl,
  currentAndroidReleaseScope,
  downloadSameOriginUrl,
  pickAndroidReleaseFile,
  releaseAndroidReleaseSelection,
  uploadAndroidReleaseFile,
  type AndroidReleaseSelection,
} from "../../lib/transfer";
import {
  AsyncView,
  Banner,
  Hint,
  KeyValue,
  Pad,
  ProgressBar,
  Row,
  Section,
  attempt,
  createLoader,
  formatDateTime,
  notify,
  poll,
} from "../settings/kit";
import type { AdminSettingsDto, UpdateBuildDto, UpdateStateDto } from "./api";
import { ADMIN_PREFIX, adminModels, adminProviders, adminSettings, type AdminLayout } from "./common";
import { OchiApiError } from "../../lib/transport";

// ── Server health & build ────────────────────────────────────────────────────

function buildLabel(build: UpdateBuildDto): string {
  const revision =
    build.revision && build.revision !== "unknown" ? build.revision.slice(0, 8) : t("admin.localBuild");
  return `${build.version || t("admin.developmentBuild")} · ${revision}`;
}

const ACTIVE_PHASES = new Set<UpdateStateDto["phase"]>(["checking", "downloading", "restarting"]);
const RESTART_WAIT_MS = 15 * 60 * 1000;
type UpdateAction = "check" | "apply" | "restart" | "rollback";
const restartIntents = new Map<string, { revision: string; startedAt: number }>();

function SelfUpdate(props: { state: () => UpdateStateDto; onState: (state: UpdateStateDto) => void }) {
  const origin = transport.origin;
  const state = props.state;
  const action = signal<UpdateAction | null>(null);
  const error = signal<string | null>(null);
  const confirm = signal<"restart" | "rollback" | null>(null);
  const restart = signal(restartIntents.get(origin) ?? null);
  const connectionLost = signal(false);
  const expired = signal(false);
  const confirmed = signal(false);
  let operation: AbortController | undefined;
  let read: AbortController | undefined;
  cleanup(() => {
    operation?.abort();
    read?.abort();
  });

  const rememberRestart = (intent: ReturnType<typeof restart>) => {
    if (intent) restartIntents.set(origin, intent);
    else restartIntents.delete(origin);
    restart.set(intent);
  };
  const accept = (next: UpdateStateDto) => {
    props.onState(next);
    connectionLost.set(false);
    const pending = restart();
    if (pending && next.current.revision === pending.revision) {
      confirmed.set(true);
      expired.set(false);
      error.set(null);
      rememberRestart(null);
    } else if (pending && next.phase === "failed") {
      error.set(next.error ?? t("admin.restartIncomplete"));
      rememberRestart(null);
    } else if (!pending && next.phase === "restarting" && next.pending) {
      rememberRestart({ revision: next.pending.revision, startedAt: Date.now() });
    }
  };
  const active = () => Boolean(action() || restart() || ACTIVE_PHASES.has(state().phase));
  const refresh = async () => {
    if (read || operation || expired()) return;
    if (restart() && Date.now() - restart()!.startedAt >= RESTART_WAIT_MS) {
      expired.set(true);
      error.set(t("admin.restartUnconfirmedHint"));
      return;
    }
    const request = new AbortController();
    read = request;
    const timeout = setTimeout(() => request.abort(), 8000);
    try {
      const next = await transport.get<UpdateStateDto>(`${ADMIN_PREFIX}/updates`, request.signal);
      if (!request.signal.aborted) accept(next);
    } catch (reason) {
      if (operation) return;
      if (reason instanceof OchiApiError && [401, 403].includes(reason.status)) {
        error.set(errorText(reason));
        expired.set(true);
      } else if (restart() || ACTIVE_PHASES.has(state().phase)) connectionLost.set(true);
      else error.set(errorText(reason));
    } finally {
      clearTimeout(timeout);
      if (read === request) read = undefined;
    }
  };
  poll(() => (restart() || ACTIVE_PHASES.has(state().phase) ? refresh() : undefined), 1500);
  effect(() => {
    const current = state();
    if (current.phase === "restarting" && current.pending)
      untracked(() => {
        if (!restart()) rememberRestart({ revision: current.pending!.revision, startedAt: Date.now() });
      });
  });

  const perform = async (name: UpdateAction) => {
    const current = state();
    if (active() || (name !== "check" && !current.supported) || (name !== "restart" && current.pending)) return;
    if (name === "apply" && (!current.available || !current.latest || current.blocked_reason)) return;
    if (name === "restart" && (current.phase !== "ready" || !current.pending)) return;
    if (name === "rollback" && !current.backup) return;
    read?.abort();
    const request = new AbortController();
    operation = request;
    action.set(name);
    error.set(null);
    connectionLost.set(false);
    confirmed.set(false);
    if (name === "restart") rememberRestart({ revision: current.pending!.revision, startedAt: Date.now() });
    let timedOut = false;
    const timeout = setTimeout(
      () => {
        timedOut = true;
        request.abort();
      },
      name === "restart" ? 8000 : 45000,
    );
    try {
      const next = await transport.post<UpdateStateDto>(
        `${ADMIN_PREFIX}/updates/${name}`,
        name === "apply" ? { revision: current.latest?.revision } : {},
        request.signal,
      );
      if (!request.signal.aborted) accept(next);
    } catch (reason) {
      if (request.signal.aborted && !timedOut) return;
      if (name === "restart" && !(reason instanceof OchiApiError)) connectionLost.set(true);
      else {
        if (name === "restart") rememberRestart(null);
        error.set(timedOut ? t("admin.operationTimeout") : errorText(reason));
      }
    } finally {
      clearTimeout(timeout);
      operation = undefined;
      action.set(null);
      if ((name === "apply" || name === "rollback") && error()) void refresh();
    }
  };
  const phaseLabel = () => {
    if (expired() && restart()) return t("admin.restartNotConfirmed");
    if (restart() || state().phase === "restarting") return t("admin.waitingForRestart");
    if (confirmed()) return t("admin.updateConfirmed");
    if (action() === "apply") return t("admin.preparingDownload");
    if (action() === "rollback") return t("admin.restoringBackup");
    if (action() === "check" || state().phase === "checking") return t("admin.checkingUpdates");
    if (state().phase === "downloading") return t("admin.downloadingUpdate");
    if (state().phase === "ready") return t("admin.readyToRestart");
    if (state().phase === "failed") return t("admin.updateIncomplete");
    if (state().blocked_reason) return t("admin.manualUpgradeRequired");
    return state().available
      ? t("admin.updateAvailable")
      : state().checked_at
        ? t("admin.upToDate")
        : t("admin.notChecked");
  };
  const target = () => state().pending ?? state().latest;
  const close = () => {
    if (!action()) confirm.set(null);
  };

  return (
    <Section
      title={t("admin.softwareUpdate")}
      trailing={
        <Button
          size="sm"
          variant="secondary"
          icon="refresh"
          turnIconOnLoad
          label={t("admin.checkUpdates")}
          loadingLabel={t("admin.checkingUpdates")}
          loading={action() === "check" || state().phase === "checking"}
          disabled={active() || Boolean(state().pending)}
          onPress={() => void perform("check")}
        />
      }
    >
      <Pad>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-sm font-semibold text-foreground">{`Ochi ${buildLabel(state().current)}`}</Text>
          <Hint
            text={
              state().current.built_at
                ? t("admin.builtAt", { date: formatDateTime(state().current.built_at) })
                : undefined
            }
          />
        </View>
        <If when={target()}>
          {(build) => (
            <KeyValue
              label={t(state().pending ? "admin.runAfterRestart" : "admin.latestBuild")}
              value={buildLabel(build())}
            />
          )}
        </If>
        <View class="items-start">
          <StatusPill
            label={phaseLabel()}
            tone={
              confirmed()
                ? "success"
                : state().phase === "failed"
                  ? "danger"
                  : state().available
                    ? "accent"
                    : "neutral"
            }
            pulsing={active() && !expired()}
          />
        </View>
        <If when={state().phase === "downloading"}>
          <ProgressBar
            value={state().total_bytes > 0 ? Math.min(1, state().downloaded_bytes / state().total_bytes) : 0}
            label={`${OchiInfo.formatBytes(state().downloaded_bytes)}${state().total_bytes > 0 ? ` / ${OchiInfo.formatBytes(state().total_bytes)}` : t("admin.downloadedSuffix")}`}
          />
        </If>
        <If when={restart() && !expired()}>
          <Hint text={t("admin.restartProgressHint")} />
        </If>
        <If when={connectionLost() && !expired()}>
          <Hint text={t(restart() ? "admin.waitingForConnection" : "admin.reconnectingProgress")} />
        </If>
        <If when={!state().supported}>
          <Hint text={state().unsupported_reason ?? t("admin.onlineUpdateUnsupported")} />
        </If>
        <Banner tone="warning" text={state().blocked_reason} />
        <Banner text={error() ?? state().error} />
        <View class="flex-row flex-wrap items-center gap-2">
          <If
            when={state().available && state().supported && !state().blocked_reason && !state().pending && !active()}
          >
            <Button
              size="sm"
              variant="primary"
              icon="download"
              label={t("admin.downloadUpdate")}
              onPress={() => void perform("apply")}
            />
          </If>
          <If when={state().phase === "ready" && state().pending && !restart()}>
            <Button
              size="sm"
              variant="primary"
              icon="refresh"
              label={t("admin.restartAndApply")}
              disabled={active() || !state().supported}
              onPress={() => confirm.set("restart")}
            />
          </If>
          <If when={state().backup && !state().pending}>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              label={t("admin.restoreBackup")}
              disabled={active() || !state().supported}
              onPress={() => confirm.set("rollback")}
            />
          </If>
          <If when={expired() || confirmed()}>
            <Button
              size="sm"
              variant="secondary"
              label={t(expired() ? "admin.keepChecking" : "admin.refresh")}
              onPress={() => {
                if (restart()) rememberRestart({ ...restart()!, startedAt: Date.now() });
                expired.set(false);
                error.set(null);
                void refresh();
              }}
            />
          </If>
          <If when={state().checked_at && !active()}>
            <Hint text={t("admin.lastChecked", { date: formatDateTime(state().checked_at) })} />
          </If>
        </View>
        <Hint text={t("admin.updateScopeHint")} />
      </Pad>
      <ConfirmDialog
        open={confirm() === "restart"}
        title={t("admin.applyUpdateQuestion")}
        description={t("admin.restartWarning", {
          build: state().pending ? buildLabel(state().pending!) : t("admin.targetBuild"),
        })}
        confirmLabel={t("admin.confirmRestart")}
        onConfirm={() => {
          close();
          void perform("restart");
        }}
        onClose={close}
      />
      <ConfirmDialog
        open={confirm() === "rollback"}
        title={t("admin.restoreBackupQuestion")}
        description={t("admin.restoreWarning", {
          build: state().backup ? buildLabel(state().backup!) : t("admin.backupBuild"),
        })}
        confirmLabel={t("admin.restoreBackup")}
        onConfirm={() => {
          close();
          void perform("rollback");
        }}
        onClose={close}
      />
    </Section>
  );
}

// ── Client releases ──────────────────────────────────────────────────────────

function ClientReleases() {
  const loader = createLoader((signal) =>
    transport.get<ClientReleasesDto>(`${ADMIN_PREFIX}/client-releases`, signal),
  );
  const notes = signal("");
  const iosUrl = signal("");
  const apk = signal<AndroidReleaseSelection | null>(null);
  const picking = signal(false);
  const progress = signal(0);
  const phase = signal<"idle" | "uploading" | "processing">("idle");
  const error = signal<string | null>(null);
  const iosBusy = signal(false);
  const iosError = signal<string | null>(null);
  const confirmRemove = signal(false);
  const removing = signal(false);
  const cancelled = signal(false);
  let controller: AbortController | null = null;
  let disposed = false;

  const replaceApk = (next: AndroidReleaseSelection | null) => {
    const prev = apk();
    if (prev && prev !== next) void releaseAndroidReleaseSelection(prev);
    apk.set(next);
  };

  cleanup(() => {
    disposed = true;
    controller?.abort();
    replaceApk(null);
  });

  let lastScope = currentAndroidReleaseScope();
  effect(() => {
    const scope = currentAndroidReleaseScope();
    if (scope === lastScope) return;
    lastScope = scope;
    untracked(() => {
      controller?.abort();
      controller = null;
      replaceApk(null);
      phase.set("idle");
      progress.set(0);
      error.set(null);
      cancelled.set(false);
    });
  });

  let initialized = false;
  effect(() => {
    const data = loader.data();
    if (!data || initialized) return;
    initialized = true;
    untracked(() => {
      iosUrl.set(data.ios?.url ?? "");
      notes.set(data.android?.release_notes ?? "");
    });
  });

  const uploading = () => phase() !== "idle";
  const busy = () => picking() || uploading() || iosBusy() || removing();
  const pickApk = async () => {
    if (busy()) return;
    picking.set(true);
    try {
      const picked = await pickAndroidReleaseFile();
      if (disposed) {
        if (picked && !("error" in picked)) void releaseAndroidReleaseSelection(picked);
        return;
      }
      if (!picked) return;
      cancelled.set(false);
      if ("error" in picked) {
        replaceApk(null);
        error.set(picked.error);
      } else {
        replaceApk(picked);
        error.set(null);
      }
    } catch (reason) {
      if (!disposed) error.set(errorText(reason));
    } finally {
      picking.set(false);
    }
  };

  const upload = async () => {
    const selected = apk();
    if (!selected || busy()) return;
    error.set(null);
    cancelled.set(false);
    progress.set(0);
    phase.set("uploading");
    controller = new AbortController();
    const abort = controller;
    try {
      const saved = await uploadAndroidReleaseFile<ClientReleasesDto>(
        selected,
        notes(),
        (fraction) => {
          if (disposed || controller !== abort || abort.signal.aborted) return;
          progress.set(fraction);
          if (fraction >= 1) phase.set("processing");
        },
        abort.signal,
      );
      if (abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (!disposed && controller === abort) {
        loader.set(saved);
        apk.set(null);
        notes.set(saved.android?.release_notes ?? "");
        notify(t("admin.clientReleases.saved"));
      }
    } catch (reason) {
      if (disposed || controller !== abort) return;
      if (isAbort(reason) || abort.signal.aborted) {
        await loader.reload();
        if (!disposed && controller === abort) cancelled.set(!loader.error());
      } else {
        if (reason instanceof OchiApiError && reason.code === "stale_file") replaceApk(null);
        error.set(errorText(reason));
      }
    } finally {
      if (!disposed && controller === abort) {
        phase.set("idle");
        controller = null;
      }
    }
  };

  const cancelUpload = () => controller?.abort();

  const removeApk = async () => {
    if (busy() || !confirmRemove()) return;
    const ok = await attempt({ busy: removing, error }, async () => {
      const saved = await transport.requestJson<ClientReleasesDto>("DELETE", `${ADMIN_PREFIX}/client-releases/android`);
      loader.set(saved);
      replaceApk(null);
      notes.set(saved.android?.release_notes ?? "");
      return true;
    });
    if (ok) confirmRemove.set(false);
  };

  const saveIos = async () => {
    if (busy() || iosUrl().trim() === (loader.data()?.ios?.url ?? "")) return;
    const saved = await attempt({ busy: iosBusy, error: iosError }, () =>
      transport.requestJson<ClientReleasesDto>("PUT", `${ADMIN_PREFIX}/client-releases/ios`, {
        body: { url: iosUrl().trim() },
      }),
    );
    if (saved) {
      loader.set(saved);
      iosUrl.set(saved.ios?.url ?? "");
      notify(t("admin.clientReleases.saved"));
    }
  };

  const downloadApk = async (release: AndroidReleaseDto) => {
    const target = androidReleaseDownloadUrl(release);
    if (!target) return;
    await attempt({ error }, async () => {
      await downloadSameOriginUrl(target, `Ochi-${release.version_name}.apk`);
    });
  };

  return (
    <AsyncView loader={loader} rows={3}>
      {(data) => (
        <Section title={t("admin.clientReleases.title")} description={t("admin.clientReleases.description")}>
          <Row icon="brand-android" title="Android" />
          <If when={data().android} else={<Row icon="brand-android" title={t("admin.clientReleases.noAndroid")} />}>
            {(apk) => (
              <>
                <Row
                  icon="brand-android"
                  title={`${apk().version_name} (${apk().version_code})`}
                  hint={`${OchiInfo.formatBytes(apk().size_bytes)} · ${formatDateTime(apk().published_at)}`}
                  trailing={<Badge tone="success" icon="check" label={t("common.enabled")} />}
                />
                <Pad>
                  <KeyValue label="SHA-256" value={apk().sha256} mono />
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="download"
                      label={t("admin.clientReleases.downloadCurrent")}
                      onPress={() => void downloadApk(apk())}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      label={t("admin.clientReleases.remove")}
                      disabled={busy()}
                      onPress={() => {
                        error.set(null);
                        confirmRemove.set(true);
                      }}
                    />
                  </View>
                </Pad>
              </>
            )}
          </If>
          <Pad>
            <View class="items-start gap-1">
              <Button
                size="sm"
                variant="secondary"
                icon="file"
                label={apk()?.name ?? t("admin.clientReleases.apk")}
                disabled={busy()}
                onPress={() => void pickApk()}
              />
              <Hint text={t("admin.clientReleases.apkHint")} />
            </View>
            <InputField
              multiline
              label={t("admin.clientReleases.notes")}
              description={t("admin.clientReleases.notesHint")}
              value={notes()}
              inputClass="min-h-[72px]"
              readonly={busy()}
              maxLength={10000}
              onChange={({ value }) => {
                notes.set(value);
                error.set(null);
                cancelled.set(false);
              }}
            />
            <If when={uploading()}>
              <ProgressBar
                value={phase() === "processing" ? 1 : progress()}
                label={
                  phase() === "processing"
                    ? t("admin.clientReleases.processing")
                    : t("admin.clientReleases.uploading", { percent: Math.round(progress() * 100) })
                }
              />
            </If>
            <Banner text={confirmRemove() ? null : error()} />
            <Banner tone="success" text={cancelled() ? t("admin.clientReleases.cancelled") : null} />
            <If
              when={uploading()}
              else={
                <View class="items-start">
                  <Button
                    variant="primary"
                    icon="upload"
                    label={data().android ? t("admin.clientReleases.replace") : t("admin.clientReleases.publish")}
                    disabled={busy() || !apk()}
                    onPress={() => void upload()}
                  />
                </View>
              }
            >
              <View class="items-start">
                <Button variant="secondary" icon="x" label={t("common.cancel")} onPress={cancelUpload} />
              </View>
            </If>
          </Pad>
          <Row icon="brand-apple" title="iOS" />
          <Pad>
            <InputField
              label={t("admin.clientReleases.iosURL")}
              value={iosUrl()}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              readonly={busy()}
              description={t("admin.clientReleases.iosHint")}
              placeholder="https://testflight.apple.com/join/…"
              onChange={({ value }) => iosUrl.set(value)}
              onSubmit={() => void saveIos()}
            />
            <Banner text={iosError()} />
            <View class="items-start">
              <Button
                variant="secondary"
                icon="check"
                label={t("common.save")}
                loadingLabel={t("common.saving")}
                loading={iosBusy()}
                disabled={busy() || iosUrl().trim() === (data().ios?.url ?? "")}
                onPress={() => void saveIos()}
              />
            </View>
          </Pad>

          <ConfirmDialog
            open={confirmRemove()}
            destructive
            loading={removing()}
            title={t("admin.clientReleases.removeQuestion")}
            description={error() ?? t("admin.clientReleases.removeDescription")}
            confirmLabel={t("admin.clientReleases.remove")}
            onConfirm={() => void removeApk()}
            onClose={() => {
              if (!removing()) confirmRemove.set(false);
            }}
          />
        </Section>
      )}
    </AsyncView>
  );
}

const AUXILIARY_MODELS = [
  { field: "compaction_model_id", kind: "chat", label: "admin.contextCompaction", fallback: "admin.useMainModel" },
  { field: "memory_model_id", kind: "chat", label: "admin.memoryExtraction", fallback: "admin.useMainModel" },
  { field: "title_model_id", kind: "chat", label: "admin.conversationTitles", fallback: "admin.useMainModel" },
  {
    field: "image_model_id",
    kind: "image",
    label: "admin.imageGeneration",
    fallback: "admin.firstEnabledImageModel",
  },
  {
    field: "embedding_model_id",
    kind: "embedding",
    label: "admin.memoryEmbeddings",
    fallback: "admin.localBGESmall",
  },
] as const;

type Draft = Pick<
  AdminSettingsDto,
  (typeof AUXILIARY_MODELS)[number]["field"] | "bot_model_id" | "bot_effort" | "system_prompt"
>;

export function SystemAdmin(props: AdminLayout) {
  const settings = adminSettings();
  const models = adminModels();
  const providers = adminProviders();
  const updates = createLoader((signal) => transport.get<UpdateStateDto>(`${ADMIN_PREFIX}/updates`, signal));
  const draft = signal<Partial<Draft>>({});
  const rounds = signal<string | null>(null);
  const busy = signal<"save" | "process" | "debug" | null>(null);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const modelTitle = (model: { name: string; provider_name?: string; provider_id: string }) =>
    `${model.name} · ${model.provider_name || model.provider_id}`;
  const value = <K extends keyof Draft>(key: K): Draft[K] | undefined =>
    Object.prototype.hasOwnProperty.call(draft(), key) ? draft()[key] : settings.loader.data()?.[key];
  const change = <K extends keyof Draft>(key: K, next: Draft[K]) => draft.set({ ...draft(), [key]: next });
  const chat = () =>
    (models.data() ?? []).filter(
      (model) =>
        model.kind === "chat" &&
        model.enabled &&
        model.available !== false &&
        providers.data()?.some((provider) => provider.id === model.provider_id && provider.enabled),
    );
  const defaultChat = () => chat().find((model) => model.is_default) ?? chat()[0];
  const botModel = () => chat().find((model) => model.id === value("bot_model_id"));
  const efforts = () => {
    const model = botModel();
    return model?.reasoning_kind === "effort" && model.metadata?.effort_parameter ? (model.efforts ?? []) : [];
  };
  const changeBotModel = (id: string | null) => {
    const model = chat().find((item) => item.id === id);
    const currentEffort = value("bot_effort") ?? "";
    draft.set({
      ...draft(),
      bot_model_id: id || null,
      bot_effort: model?.efforts?.includes(currentEffort) ? currentEffort : "",
    });
  };
  const roundValue = () => rounds() ?? String(settings.loader.data()?.max_tool_rounds ?? 40);
  const canSave = () =>
    Boolean(settings.loader.data() && models.data() && providers.data()) &&
    /^\d+$/.test(roundValue()) &&
    Number(roundValue()) >= 1 &&
    Number(roundValue()) <= 256 &&
    busy() === null;

  const save = async (action: "save" | "process" | "debug", enabled?: boolean) => {
    if (busy() || (action === "save" && !canSave())) return;
    busy.set(action);
    error.set(null);
    notice.set(null);
    try {
      if (action === "save") {
        await settings.save({ ...draft(), ...(rounds() === null ? {} : { max_tool_rounds: Number(roundValue()) }) });
        draft.set({});
        rounds.set(null);
        notice.set(t("admin.saved"));
      } else if (action === "process") {
        const result = await settings.save({ bot_process_visible: enabled });
        notice.set(t(result.bot_process_visible ? "admin.botProcessShown" : "admin.botProcessHidden"));
      } else {
        const result = await settings.save({ debug_mode: enabled });
        notice.set(t(result.debug_mode ? "admin.debugEnabled" : "admin.debugDisabled"));
      }
    } catch (reason) {
      error.set(errorText(reason));
    } finally {
      busy.set(null);
    }
  };

  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="primary"
          icon="check"
          label={t("common.save")}
          loadingLabel={t("common.saving")}
          loading={busy() === "save"}
          disabled={!canSave()}
          onPress={() => void save("save")}
        />,
      )}
      {props.body(
        <>
          <Banner
            text={error() ?? models.error() ?? providers.error()}
            action={
              models.error() || providers.error() ? (
                <Button
                  size="sm"
                  variant="ghost"
                  label={t("common.retry")}
                  onPress={() => {
                    void models.reload();
                    void providers.reload();
                  }}
                />
              ) : undefined
            }
          />
          <Banner text={notice()} tone="success" />
          <AsyncView loader={updates} rows={3}>
            {(state) => <SelfUpdate state={state} onState={updates.set} />}
          </AsyncView>
          <ClientReleases />
          <AsyncView loader={settings.loader} rows={3}>
            {(data) => (
              <>
                <Section title={t("admin.auxiliaryModels")}>
                  <Each of={AUXILIARY_MODELS} key={(slot) => slot.field}>
                    {(slot) => (
                      <Pad>
                        <SelectControl
                          label={t(slot().label)}
                          value={value(slot().field) ?? ""}
                          disabled={!models.data() || busy() === "save"}
                          items={[
                            { value: "", title: t(slot().fallback) },
                            ...(models.data() ?? [])
                              .filter((model) => model.kind === slot().kind)
                              .map((model) => ({ value: model.id, title: modelTitle(model) })),
                          ]}
                          onChange={(id) => change(slot().field, id || null)}
                        />
                      </Pad>
                    )}
                  </Each>
                </Section>
                <Section title={t("admin.botsSettings")} description={t("admin.botsSettingsDesc")}>
                  <Pad>
                    <SelectControl
                      label={t("admin.botModel")}
                      value={value("bot_model_id") ?? ""}
                      disabled={!models.data() || !providers.data() || busy() === "save"}
                      items={[
                        {
                          value: "",
                          title: defaultChat()
                            ? t("admin.botModelDefault", { name: defaultChat()!.name })
                            : t("admin.botModelDefaultNone"),
                        },
                        ...chat().map((model) => ({ value: model.id, title: modelTitle(model) })),
                        ...(value("bot_model_id") && !botModel()
                          ? [
                              {
                                value: value("bot_model_id")!,
                                title: t("admin.botModelUnavailable", {
                                  name:
                                    models.data()?.find((item) => item.id === value("bot_model_id"))?.name ??
                                    value("bot_model_id")!,
                                }),
                              },
                            ]
                          : []),
                      ]}
                      onChange={changeBotModel}
                    />
                    <Hint text={t("admin.botModelHint")} />
                  </Pad>
                  <If when={efforts().length > 0}>
                    <Pad>
                      <SelectControl
                        label={t("admin.botEffort")}
                        value={value("bot_effort") ?? ""}
                        disabled={busy() === "save"}
                        items={[
                          { value: "", title: t("admin.botEffortDefault") },
                          ...efforts().map((item) => ({
                            value: item,
                            title: OchiInfo.effortLabel(item, activeLocale()),
                          })),
                        ]}
                        onChange={(next) => change("bot_effort", next ?? "")}
                      />
                    </Pad>
                  </If>
                  <Pad>
                    <SwitchControl
                      checked={data().bot_process_visible}
                      disabled={busy() !== null}
                      label={t("admin.botProcess")}
                      description={t("admin.botProcessHint")}
                      onChange={(checked) => void save("process", checked)}
                    />
                  </Pad>
                </Section>
                <Section title="Agent">
                  <Pad>
                    <InputField
                      multiline
                      label={t("admin.additionalInstructions")}
                      placeholder={t("admin.optional")}
                      value={value("system_prompt") ?? ""}
                      inputClass="min-h-[200px]"
                      readonly={busy() === "save"}
                      onChange={({ value }) => change("system_prompt", value)}
                    />
                  </Pad>
                  <Pad>
                    <InputField
                      label={t("admin.maxToolRounds")}
                      value={roundValue()}
                      readonly={busy() === "save"}
                      keyboardType="numeric"
                      onChange={({ value }) => rounds.set(value)}
                      onSubmit={() => void save("save")}
                    />
                  </Pad>
                </Section>
                <Section title={t("admin.diagnostics")}>
                  <Pad>
                    <SwitchControl
                      checked={data().debug_mode}
                      disabled={busy() !== null}
                      label={t("admin.debugMode")}
                      onChange={(checked) => void save("debug", checked)}
                    />
                    <Hint
                      text={`${t("admin.debugModeHint")} ${t("admin.debugImmediateHint")} ${t("admin.debugHistoryHint")}`}
                    />
                  </Pad>
                </Section>
              </>
            )}
          </AsyncView>
        </>,
      )}
    </>
  );
}
