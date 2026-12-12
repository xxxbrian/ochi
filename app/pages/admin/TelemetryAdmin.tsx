import { Clipboard, Scroll, Text, View, cleanup, computed, effect, safeArea, signal, token, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Button as BaseButton, Collapsible, Sheet as BaseSheet } from "nsh/base";
import { activeLocale, sessionUser, transport } from "../../lib/state";
import { runStatusLabel, runStatusTone } from "../bots/kit";
import { OchiInfo } from "ochi/core";
import {
  Badge,
  Button,
  CodeViewer,
  ConfirmDialog,
  DocumentViewer,
  EmptyState,
  Icon,
  IconButton,
  InputField,
  MarkdownView,
  SkeletonRow,
  OchiDialog,
  SegmentedControl,
  SelectControl,
  type DocumentArtifact,
} from "../../ui";
import { enc, query } from "../../lib/transport";
import type { ModelDto, UserAccountDto } from "../settings/api";
import {
  AsyncView,
  Banner,
  Hint,
  KeyValue,
  Pad,
  Section,
  attempt,
  createLoader,
  debounced,
  errorText,
  settingsFontSize,
  settingsMotionReduced,
  formatDateTime,
  notify,
  sectionDividerClass,
} from "../settings/kit";
import type {
  AdminRunDetailDto,
  AdminRunDto,
  AdminRunItem,
  AdminRunPageDto,
  AdminRunStatsDto,
  ProviderRequestDetailDto,
  ProviderRequestPageDto,
  ProviderRequestSummaryDto,
} from "./api";
import { ADMIN_PREFIX, AdminItem, StatGrid, StatTile, adminList, compactNumber, type AdminLayout } from "./common";

const PAGE_SIZE = 30;
const RANGES = ["today", "7", "30", "90"] as const;
type Range = (typeof RANGES)[number];

const STATUSES = [
  "running",
  "queued",
  "waiting_user",
  "waiting_resource",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "cancelling",
] as const;

const durationLabel = (ms?: number | null) => (ms == null ? "—" : OchiInfo.formatStepDuration(Math.max(0, ms)));
const tokenLabel = (tokens?: number | null) => tokens == null ? "—" : new Intl.NumberFormat(activeLocale()).format(tokens);
const sizeLabel = (size?: number) => size == null ? undefined : OchiInfo.formatBytes(size);

function runDurationLabel(ms?: number | null): string {
  if (ms == null) return "—";
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  return `${Math.floor(seconds / 60)} m ${Math.round(seconds % 60)} s`;
}

function ageLabel(timestamp: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(timestamp)) / 60000));
  if (!Number.isFinite(minutes)) return "—";
  if (typeof Intl.RelativeTimeFormat !== "function") return formatDateTime(timestamp);
  const formatter = new Intl.RelativeTimeFormat(activeLocale(), { numeric: "auto" });
  if (minutes < 60) return formatter.format(-minutes, "minute");
  if (minutes < 1440) return formatter.format(-Math.round(minutes / 60), "hour");
  return formatter.format(-Math.round(minutes / 1440), "day");
}

const rangeFilter = (range: Range) => {
  const from = new Date();
  if (range === "today") from.setHours(0, 0, 0, 0);
  else from.setDate(from.getDate() - Number(range));
  return { from: from.toISOString() };
};

// ── Request payload inspector ────────────────────────────────────────────────

type PayloadTab = "metadata" | "request" | "response" | "stream";

function prettyBody(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function RequestInspector(props: {
  open: boolean;
  summary: ProviderRequestSummaryDto | null;
  runId?: string;
  onClose: () => void;
}) {
  const detail = signal<ProviderRequestDetailDto | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  const tab = signal<PayloadTab>("metadata");
  const revision = signal(0);
  let controller: AbortController | undefined;
  cleanup(() => controller?.abort());
  effect(() => {
    const summary = props.summary;
    const runId = props.runId;
    revision();
    controller?.abort();
    detail.set(null);
    error.set(null);
    if (!props.open || !summary) return;
    const request = new AbortController();
    controller = request;
    tab.set("metadata");
    loading.set(true);
    const path = runId
      ? `${ADMIN_PREFIX}/runs/${enc(runId)}/requests/${enc(summary.id)}`
      : `${ADMIN_PREFIX}/requests/${enc(summary.id)}`;
    void transport
      .get<ProviderRequestDetailDto>(path, request.signal)
      .then((entry) => {
        if (!request.signal.aborted) detail.set(entry);
      })
      .catch((reason) => {
        if (!request.signal.aborted) error.set(errorText(reason));
      })
      .finally(() => {
        if (!request.signal.aborted) loading.set(false);
      });
  });

  const yesNo = (value: boolean) => t(value ? "admin.yes" : "admin.no");
  const requestStatus = (info: ProviderRequestDetailDto) =>
    info.status_code ? `HTTP ${info.status_code}` : info.error_class || t("admin.noResponse");
  const facts = (info: ProviderRequestDetailDto) =>
    [
      [t("admin.requestID"), info.id],
      [t("admin.upstreamRequestID"), info.request_id],
      [t("admin.purposeRoundAttempt"), `${info.purpose} / ${info.round ?? "—"} / ${info.attempt}`],
      [t("admin.model"), info.model],
      [t("admin.protocol"), info.protocol],
      [t("admin.request"), `${info.method} ${info.url}`],
      [t("admin.response"), requestStatus(info)],
      [t("admin.streaming"), yesNo(info.stream)],
      [t("admin.start"), formatDateTime(info.started_at)],
      [t("admin.firstByte"), formatDateTime(info.first_byte_at)],
      [t("admin.firstToken"), formatDateTime(info.first_token_at)],
      [t("admin.lastData"), formatDateTime(info.last_data_at)],
      [t("admin.end"), formatDateTime(info.finished_at)],
      [t("admin.totalDuration"), durationLabel(info.duration_ms)],
      ["TTFB", durationLabel(info.ttfb_ms)],
      ["TTFT", durationLabel(info.ttft_ms)],
      [t("admin.finishReason"), info.finish_reason],
      [t("admin.responseStatus"), info.response_status],
      [
        t("admin.endMarker"),
        `DONE: ${yesNo(info.saw_done)} · Completed: ${yesNo(info.saw_completed)} · EOF: ${yesNo(info.saw_eof)}`,
      ],
      [
        t("admin.requestResponseBytes"),
        `${OchiInfo.formatBytes(info.request_bytes)} / ${OchiInfo.formatBytes(info.response_bytes)}`,
      ],
      [t("admin.capturedResponseBytes"), info.captured_bytes],
      [
        t("admin.truncation"),
        t("admin.truncationSummary", {
          request: yesNo(info.request_truncated),
          response: yesNo(info.response_truncated),
        }),
      ],
      [t("admin.redaction"), yesNo(info.redacted)],
      [
        t("admin.inputOutputTokens"),
        `${compactNumber(info.usage?.input_tokens ?? info.usage?.prompt_tokens)} / ${compactNumber(info.usage?.output_tokens ?? info.usage?.completion_tokens)}`,
      ],
      [t("admin.totalTokens"), compactNumber(info.usage?.total_tokens)],
      [t("admin.cachedTokens"), compactNumber(info.usage?.cached_tokens)],
      [t("admin.reasoningTokens"), compactNumber(info.usage?.reasoning_tokens)],
      [t("admin.runID"), info.run_id],
      [t("admin.sessionID"), info.thread_id],
      [t("admin.providerID"), info.provider_id],
      [t("admin.modelID"), info.model_id],
      [t("admin.errorClass"), info.error_class],
      [t("admin.error"), info.error],
      [t("admin.readError"), info.read_error],
      [t("admin.upstreamErrorCode"), info.upstream_error_code],
      [t("admin.upstreamErrorType"), info.upstream_error_type],
      [t("admin.upstreamError"), info.upstream_error],
    ] as const;
  const payload = (headers?: Record<string, string[]>, rawBody?: string) => (
    <View class="gap-2">
      <Text class="text-xs font-semibold text-foreground">{t("admin.httpHeaders")}</Text>
      <If when={headers && Object.keys(headers).length} else={<Hint text={t("admin.none")} />}>
        <View class="h-[140px]">
          <CodeViewer code={JSON.stringify(headers, null, 2)} language="json" softWrap />
        </View>
      </If>
      <Text class="text-xs font-semibold text-foreground">{t("admin.httpBody")}</Text>
      <If when={rawBody} else={<Hint text={t("admin.noCapturedBody")} />}>
        <View class="h-[240px]">
          <CodeViewer code={prettyBody(rawBody)} language="json" softWrap />
        </View>
      </If>
    </View>
  );

  return (
    <OchiDialog
      open={props.open}
      title={props.summary?.model || t("admin.requestDetails")}
      description={
        props.summary
          ? `${formatDateTime(props.summary.started_at)} · ${durationLabel(props.summary.duration_ms)}`
          : undefined
      }
      maxWidth={760}
      onClose={props.onClose}
      footer={
        <If when={detail()}>
          {(info) => (
            <Button
              size="sm"
              variant="secondary"
              icon="copy"
              label={t("admin.copyJSON")}
              onPress={() => {
                void Clipboard.writeText(JSON.stringify(info(), null, 2))
                  .then(() => notify(t("common.copied")))
                  .catch(() => error.set(t("admin.copyFailed")));
              }}
            />
          )}
        </If>
      }
    >
      <Scroll class="max-h-[460px]" contentClass="gap-3 py-1" keyboardShouldPersistTaps="handled">
        <Banner
          text={error()}
          action={
            !detail() && error() ? (
              <Button
                size="sm"
                variant="ghost"
                label={t("common.retry")}
                onPress={() => revision.set(revision() + 1)}
              />
            ) : undefined
          }
        />
        <If
          when={detail()}
          else={
            <If when={loading()}>
              <SkeletonRow />
            </If>
          }
        >
          {(info) => (
            <>
              <SegmentedControl<PayloadTab>
                accessibilityLabel={t("admin.requestDetails")}
                value={tab()}
                options={[
                  { value: "metadata", label: t("admin.metadata") },
                  { value: "request", label: t("admin.request") },
                  { value: "response", label: t("admin.response") },
                  { value: "stream", label: t("admin.rawSSECount", { count: info().stream_chunks?.length ?? 0 }) },
                ]}
                onChange={tab.set}
              />
              <If when={info().truncated}>
                <Banner tone="warning" text={t("admin.captureTruncatedHint")} />
              </If>
              <If when={tab() === "metadata"}>
                <Each of={facts(info())} key={(fact) => fact[0]}>
                  {(fact) => <KeyValue label={fact()[0]} value={fact()[1] ?? "—"} />}
                </Each>
              </If>
              <If when={tab() === "request"}>{payload(info().request_headers, info().request_body)}</If>
              <If when={tab() === "response"}>{payload(info().response_headers, info().response_body)}</If>
              <If when={tab() === "stream"}>
                <If
                  when={info().stream_chunks?.length}
                  else={<EmptyState icon="file" title={t("admin.noCapturedStream")} />}
                >
                  <View class="h-[300px]">
                    <CodeViewer
                      code={(info().stream_chunks ?? [])
                        .map((chunk) => `#${chunk.sequence} +${chunk.at_ms}ms\n${chunk.data}`)
                        .join("\n\n")}
                      language="text"
                      softWrap
                      lineNumbers={false}
                    />
                  </View>
                </If>
              </If>
            </>
          )}
        </If>
      </Scroll>
    </OchiDialog>
  );
}

// ── Provider request traces ──────────────────────────────────────────────────

function Traces(props: { runId?: string; layout?: AdminLayout }) {
  const offset = signal(0);
  const page = createLoader((signal) =>
    transport.get<ProviderRequestPageDto>(
      `${props.runId ? `${ADMIN_PREFIX}/runs/${enc(props.runId)}/requests` : `${ADMIN_PREFIX}/requests`}${query({ limit: PAGE_SIZE, offset: offset() })}`,
      signal,
    ),
  );
  const inspected = signal<ProviderRequestSummaryDto | null>(null);
  const confirmClear = signal(false);
  const clearing = signal(false);
  const clearError = signal<string | null>(null);

  const goTo = (next: number) => {
    inspected.set(null);
    offset.set(Math.max(0, next));
    void page.reload();
  };

  const clear = async () => {
    if (clearing() || !confirmClear() || !page.data()?.total) return;
    const ok = await attempt({ busy: clearing, error: clearError }, async () => {
      await transport.delete(
        props.runId ? `${ADMIN_PREFIX}/runs/${enc(props.runId)}/requests` : `${ADMIN_PREFIX}/requests`,
      );
      return true;
    });
    if (ok) {
      confirmClear.set(false);
      notify(t("admin.requestsCleared"));
      goTo(0);
    }
  };

  const actions = () => (
    <View class="flex-row flex-wrap gap-2">
      <Button
        icon="refresh"
        size="sm"
        variant="secondary"
        turnIconOnLoad
        loading={page.loading()}
        disabled={clearing()}
        label={t("admin.refresh")}
        accessibilityLabel={t("admin.refreshRequests")}
        onPress={() => goTo(offset())}
      />
      <Button
        size="sm"
        variant="secondary"
        icon="trash"
        disabled={page.loading() || clearing() || !page.data()?.total}
        label={t("admin.clearRecords")}
        onPress={() => {
          clearError.set(null);
          confirmClear.set(true);
        }}
      />
    </View>
  );
  const body = () => (
    <AsyncView loader={page}>
      {(data) => (
        <>
          <If when={!props.runId}>
            <StatGrid>
              <StatTile
                label={t("admin.records")}
                value={data().total}
                hint={t("admin.requestsRetentionShort", { days: data().retention_days })}
              />
              <StatTile
                label={t("admin.errorsOnPage")}
                value={data().items.filter((item) => item.error || (item.status_code ?? 0) >= 400).length}
                hint={t("admin.onThisPage", { count: data().items.length })}
              />
              <StatTile
                label={t("admin.averageDuration")}
                value={
                  data().items.length
                    ? durationLabel(
                        Math.round(
                          data().items.reduce((sum, item) => sum + (item.duration_ms ?? 0), 0) / data().items.length,
                        ),
                      )
                    : "—"
                }
              />
            </StatGrid>
          </If>
          <Section
            description={
              props.runId
                ? t("admin.runRequestsRetention", { days: data().retention_days, run: data().max_requests_per_run })
                : undefined
            }
            trailing={props.runId ? actions() : undefined}
          >
            <If
              when={data().items.length > 0}
              else={
                <EmptyState icon="file" title={t("pages.admin.noTraces")} description={t("admin.enableDebugHint")} />
              }
            >
              <Each of={data().items} key={(item) => item.id}>
                {(item) => (
                  <AdminItem
                    icon="code"
                    title={`${item().purpose} · ${item().model}`}
                    subtitle={`${item().method} ${item().url}`}
                    onPress={() => inspected.set(item())}
                    badges={
                      <>
                        <Badge
                          tone={item().error || (item().status_code ?? 200) >= 400 ? "danger" : "success"}
                          label={String(item().status_code ?? "—")}
                        />
                        <Badge tone="neutral" label={durationLabel(item().duration_ms)} />
                        <Badge tone="neutral" label={t("admin.requestAttempt", { number: item().attempt })} />
                        <If when={item().stream}>
                          <Badge tone="neutral" label={t("admin.streaming")} />
                        </If>
                        <If when={item().truncated}>
                          <Badge tone="warning" label={t("admin.truncated")} />
                        </If>
                        <If when={item().redacted}>
                          <Badge tone="neutral" label={t("admin.redacted")} />
                        </If>
                        <Badge tone="neutral" label={formatDateTime(item().started_at)} />
                      </>
                    }
                  />
                )}
              </Each>
              <Pad class="flex-row items-center justify-between">
                <IconButton
                  icon="chevron-left"
                  size="sm"
                  disabled={page.loading() || clearing() || offset() === 0}
                  accessibilityLabel={t("admin.previousRequestsPage")}
                  onPress={() => goTo(offset() - PAGE_SIZE)}
                />
                <Text class="text-xs text-muted-foreground">
                  {t("admin.recordsRange", {
                    total: data().total,
                    start: offset() + 1,
                    end: Math.min(data().total, offset() + data().items.length),
                  })}
                </Text>
                <IconButton
                  icon="chevron-right"
                  size="sm"
                  disabled={page.loading() || clearing() || offset() + PAGE_SIZE >= data().total}
                  accessibilityLabel={t("admin.nextRequestsPage")}
                  onPress={() => goTo(offset() + PAGE_SIZE)}
                />
              </Pad>
            </If>
          </Section>
        </>
      )}
    </AsyncView>
  );
  return (
    <>
      {props.layout ? (
        <>
          {props.layout.heading(actions())}
          {props.layout.body(body())}
        </>
      ) : (
        body()
      )}

      <RequestInspector
        open={inspected() !== null}
        summary={inspected()}
        runId={props.runId}
        onClose={() => inspected.set(null)}
      />

      <ConfirmDialog
        open={confirmClear()}
        destructive
        loading={clearing()}
        title={props.runId ? t("admin.clearRunRequestsQuestion") : t("admin.clearAllRequestsQuestion")}
        description={clearError() ?? t("admin.clearRequestsHint")}
        confirmLabel={t("admin.clearRecords")}
        onConfirm={() => void clear()}
        onClose={() => {
          if (!clearing()) confirmClear.set(false);
        }}
      />
    </>
  );
}

// ── Run detail ───────────────────────────────────────────────────────────────

type RunTab = "content" | "tools" | "metadata" | "requests";
function publicReply(run: AdminRunDetailDto): string {
  const text = (run.items ?? []).filter((item) => item.kind === "text");
  const finals = text.filter((item) => item.phase === "final");
  const blocks: { source: string; round: string; text: string }[] = [];
  for (const item of run.status === "completed" && finals.some((item) => item.text?.trim()) ? finals : text) {
    if (!item.text) continue;
    const last = blocks.at(-1);
    if (last && last.source === item.source_id && last.round === item.round_id) last.text += item.text;
    else blocks.push({ source: item.source_id, round: item.round_id, text: item.text });
  }
  return blocks
    .filter((block) => block.text.trim())
    .map((block) => block.text)
    .join("\n\n");
}

const runTitle = (run: AdminRunDto | null) =>
  run?.prompt?.trim() || run?.thread_title?.trim() || run?.session_title?.trim() || t("admin.newChat");

const runModel = (run: AdminRunDto) => run.model_name?.trim() || run.model_id;
const runAccount = (run: AdminRunDto) => run.display_name || run.username;
type ToolItem = Extract<AdminRunItem, { kind: "tool" }>;

function toolResult(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

function readableToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "";
  const fields = value as Record<string, unknown>;
  return [...new Set(["summary", "stdout", "stderr", "content", "message", "text", "error", "output"]
    .map((key) => fields[key])
    .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())))].join("\n");
}

function toolText(args: ToolItem["arguments"], keys: readonly string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function RunToolRow(props: { step: ToolItem; owned: boolean }) {
  const open = signal(false);
  const technical = signal(false);
  const step = () => props.step;
  const taskUpdate = () => step().name === "task_update";
  const metadata = computed(() => JSON.parse(OchiInfo.toolInfo(step().name, activeLocale())) as {
    label: string; running: string; known: boolean;
  });
  const label = computed(() => {
    if (taskUpdate()) return t("process.progress");
    if (!props.owned) return step().name;
    return step().status === "running" ? metadata().running : metadata().label;
  });
  const subject = computed(() => {
    const args = step().arguments;
    if (taskUpdate()) return toolText(args, ["objective", "summary", "task"]);
    if (!props.owned) return toolText(args, ["command", "url", "path", "query"]);
    return toolText(args, ["command", "cmd", "path", "url", "query", "target", "text", "question", "summary", "prompt", "name"])
      || (!metadata().known ? step().name.replace(/^mcp_/, "").replaceAll("_", " ") : "");
  });
  const status = () => step().outcome === "failure" ? "failed" : step().status;
  const result = computed(() => {
    const output = step().output;
    return open() && output ? toolResult(output) : undefined;
  });
  const summary = computed(() => readableToolResult(result()).trim());

  return (
    <Collapsible
      open={open()}
      reveal={!settingsMotionReduced()}
      class="rounded-(--radius-md) border border-border"
      content={
        <If when={open()}>
          <View class="gap-2 px-3 pb-3">
            <If when={subject()}>
              <View selectable>
                <Text class="text-[13px] text-foreground">{subject()}</Text>
              </View>
            </If>
            <If when={summary() && summary() !== subject().trim()}>
              <View selectable>
                <Text class="text-[13px] text-muted-foreground">{summary().slice(0, 32000)}</Text>
              </View>
            </If>
            <If when={(props.owned && step().arguments) || step().output}>
              <BaseButton
                accessibilityLabel={t("process.technicalDetails")}
                accessibilityState={{ expanded: technical() }}
                class="self-start flex-row items-center gap-1.5 py-1 rounded-(--radius-xs) hover:bg-hover"
                onPress={() => technical.update((value) => !value)}
              >
                <Icon name={technical() ? "chevron-down" : "chevron-right"} size={12} tone="muted" />
                <Text class="text-xs text-muted-foreground">{t("process.technicalDetails")}</Text>
              </BaseButton>
              <If when={technical()}>
                <View class="h-[160px]">
                  <CodeViewer
                    code={JSON.stringify({ name: step().name, arguments: props.owned ? step().arguments : undefined, result: result() }, null, 2).slice(0, 64000)}
                    language="json"
                    softWrap
                  />
                </View>
              </If>
            </If>
          </View>
        </If>
      }
    >
      <BaseButton
        accessibilityLabel={label()}
        accessibilityState={{ expanded: open() }}
        onPress={() => open.update((value) => !value)}
        class="w-full flex-row items-center gap-2 px-3 py-2 rounded-(--radius-md) hover:bg-hover"
      >
        <Icon name={open() ? "chevron-down" : "chevron-right"} size={14} tone="muted" />
        <Text class="text-[13px] font-medium text-foreground">{label()}</Text>
        <Text class="flex-1 min-w-0 text-xs text-muted-foreground truncate">{subject()}</Text>
        <Text class="text-xs text-muted-foreground">{durationLabel(step().duration_ms)}</Text>
        <Badge tone={runStatusTone(status())} label={runStatusLabel(status())} />
      </BaseButton>
    </Collapsible>
  );
}

function RunDetailDrawer(props: {
  run: AdminRunDto | null;
  onClose: () => void;
  onOpenThread: (id: string) => void;
}) {
  const detail = signal<AdminRunDetailDto | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  const tab = signal<RunTab>("content");
  const revision = signal(0);
  const preview = signal<DocumentArtifact | null>(null);
  let request: AbortController | undefined;
  let previousId: string | undefined;
  cleanup(() => request?.abort());
  effect(() => {
    revision();
    const runId = props.run?.run_id;
    request?.abort();
    detail.set(null);
    error.set(null);
    preview.set(null);
    if (runId !== previousId) {
      tab.set("content");
      previousId = runId;
    }
    if (!runId) return;
    const controller = new AbortController();
    request = controller;
    loading.set(true);
    void transport
      .get<AdminRunDetailDto>(`${ADMIN_PREFIX}/runs/${enc(runId)}`, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) detail.set(next);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) error.set(errorText(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) loading.set(false);
      });
  });
  const current = () => detail() ?? props.run;
  const threadId = () => current()?.thread_id ?? current()?.session_id;
  const ownsRun = () => current() !== null && current()?.user_id === sessionUser()?.id;
  const canOpen = () => Boolean(threadId() && ownsRun());
  const compact = () => windowSize().width <= 720;
  const subtitle = () => {
    const run = current();
    return run ? [runModel(run), runAccount(run), formatDateTime(run.created_at)].filter(Boolean).join(" · ") : "";
  };
  return (
    <>
      <BaseSheet
        open={props.run !== null}
        side="right"
        accessibilityLabel={runTitle(current())}
        backdropClass="bg-scrim"
        popupClass={`bg-raised ${compact() ? "" : "rounded-l-(--radius-xl)"}`}
        popupStyle={{ width: compact() ? windowSize().width : 620,
          boxShadow: [{ x: 0, y: 18, blur: 52, spread: 0, color: token("scrim") }],
        }}
        onOpenChange={({ open }) => {
          if (!open) props.onClose();
        }}
        footerClass="border-t border-border"
        footer={
          <View class="flex-row flex-wrap items-center gap-2 px-5 pt-3" style={{ paddingBottom: safeArea().bottom + 12 }}>
            <If when={current()}>
              {(run) => <Badge tone={runStatusTone(run().status)} label={runStatusLabel(run().status)} />}
            </If>
            <Text class="text-xs text-muted-foreground">{runDurationLabel(current()?.duration_ms)}</Text>
            <View class="flex-1" />
            <If when={canOpen()}>
              <Button
                size="sm"
                variant="secondary"
                icon="external-link"
                label={t("admin.openConversation")}
                onPress={() => {
                  if (canOpen()) props.onOpenThread(threadId()!);
                }}
              />
            </If>
            <Button
              size="sm"
              variant="secondary"
              icon="refresh"
              turnIconOnLoad
              label={t("admin.refresh")}
              loading={loading()}
              onPress={() => revision.set(revision() + 1)}
            />
          </View>
        }
      >
        <View class="flex-row items-start justify-between gap-3 pl-5 pr-4 pb-3 border-b border-border" style={{ paddingTop: safeArea().top + 16 }}>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text role="header" class="text-[15px] font-semibold text-foreground">{runTitle(current())}</Text>
            <Text class="text-xs text-muted-foreground">{subtitle()}</Text>
          </View>
          <IconButton icon="x" size="sm" accessibilityLabel={t("common.close")} onPress={props.onClose} />
        </View>
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 px-5 py-4" keyboardShouldPersistTaps="handled">
          <SegmentedControl<RunTab>
            accessibilityLabel={t("admin.runDetails")}
            value={tab()}
            compact={compact() ? {
              width: windowSize().width - 40,
              tabMinHeight: 36,
              fontSize: settingsFontSize("xs"),
            } : undefined}
            options={[
              { value: "content", label: t("admin.content") },
              { value: "tools", label: t("admin.toolCount", { count: current()?.step_count ?? 0 }) },
              { value: "metadata", label: t("admin.data") },
              { value: "requests", label: t("admin.requestDiagnostics") },
            ]}
            onChange={tab.set}
          />
          <Banner text={error()} />
          <If
            when={detail()}
            else={
              <If when={loading()}>
                <SkeletonRow />
              </If>
            }
          >
            {(run) => {
              const steps = () => (run().items ?? []).filter((item) => item.kind === "tool");
              const reply = () => publicReply(run());
              return (
                <>
                  <If when={tab() === "content"}>
                    <View selectable class="bg-sunken rounded-(--radius-md) p-3">
                      <Text class="text-[13px] text-foreground">{run().prompt}</Text>
                    </View>
                    <Banner text={run().error} />
                    <If when={reply()}>
                      {(markdown) => <MarkdownView markdown={markdown()} streaming={false} selectable />}
                    </If>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={run().artifacts ?? []} key={(file) => file.id}>
                        {(file) => (
                          <If when={ownsRun() && file().url && file().mime_type} else={<Hint text={file().name} />}>
                            <BaseButton
                              accessibilityLabel={t("files.openNamed", { name: file().name })}
                              class="w-[300px] max-w-full flex-row items-center gap-2 p-2 rounded-(--radius-lg) border border-border bg-raised hover:bg-hover"
                              onPress={() => {
                                const { id, name, version, mime_type, size, url } = file();
                                if (ownsRun() && url && mime_type) {
                                  preview.set({ id, name, version, mime_type, url, size_label: sizeLabel(size) });
                                }
                              }}
                            >
                              <Icon name="file" size={18} tone="muted" />
                              <View class="flex-1 min-w-0">
                                <Text class="text-[13px] font-medium text-foreground truncate">{file().name}</Text>
                                <Text class="text-xs text-muted-foreground truncate">
                                  {[file().mime_type, sizeLabel(file().size)].filter(Boolean).join(" · ")}
                                </Text>
                              </View>
                            </BaseButton>
                          </If>
                        )}
                      </Each>
                    </View>
                  </If>
                  <If when={tab() === "tools"}>
                    <If when={steps().length} else={<EmptyState icon="wrench" title={t("admin.noToolCalls")} />}>
                      <Each of={steps()} key={(step) => step.id}>
                        {(step) => <RunToolRow step={step()} owned={ownsRun()} />}
                      </Each>
                    </If>
                  </If>
                  <If when={tab() === "requests"}>
                    <Traces runId={run().run_id} />
                  </If>
                  <If when={tab() === "metadata"}>
                    <KeyValue label={t("admin.taskUser")} value={run().display_name || run().username} />
                    <KeyValue label={t("admin.provider")} value={run().provider_name} />
                    <KeyValue
                      label={t("admin.inputTokens")}
                      value={tokenLabel(run().usage?.input_tokens ?? run().usage?.prompt_tokens)}
                    />
                    <KeyValue
                      label={t("admin.outputTokens")}
                      value={tokenLabel(run().usage?.output_tokens ?? run().usage?.completion_tokens)}
                    />
                    <KeyValue label={t("admin.cachedTokens")} value={tokenLabel(run().usage?.cached_tokens)} />
                    <KeyValue label={t("admin.totalDuration")} value={runDurationLabel(run().duration_ms)} />
                    <KeyValue label={t("admin.update")} value={formatDateTime(run().updated_at)} />
                    <KeyValue label={t("admin.files")} value={run().artifact_count} />
                    <KeyValue label={t("admin.runID")} value={run().run_id} mono />
                    <KeyValue label={t("admin.sessionID")} value={run().thread_id ?? run().session_id} mono />
                    <KeyValue label={t("admin.userID")} value={run().user_id} mono />
                    <If when={run().resource}>
                      <KeyValue label={t("admin.resource")} value={run().resource} />
                    </If>
                    <If when={run().archived}>
                      <KeyValue label={t("admin.version")} value={t("admin.archivedVersion")} />
                    </If>
                  </If>
                </>
              );
            }}
          </If>
        </Scroll>
      </BaseSheet>
      <DocumentViewer open={ownsRun() && preview() !== null} artifact={preview()} onClose={() => preview.set(null)} />
    </>
  );
}

// ── Runs ─────────────────────────────────────────────────────────────────────

function RunRow(props: { run: AdminRunDto; compact: boolean; onPress: () => void }) {
  const run = () => props.run;
  const tone = () => runStatusTone(run().status);
  const statusIcon = () => {
    switch (tone()) {
      case "success": return { name: "check", tone: "success" } as const;
      case "danger": return { name: "x", tone: "destructive" } as const;
      case "warning": return { name: "clock", tone: "warning" } as const;
      case "accent": return { name: "play", tone: "primary" } as const;
      default: return { name: "minus", tone: "muted" } as const;
    }
  };
  const usageHint = () => t("admin.usageSummary", {
    input: tokenLabel(run().usage?.input_tokens ?? run().usage?.prompt_tokens),
    output: tokenLabel(run().usage?.output_tokens ?? run().usage?.completion_tokens),
    cached: tokenLabel(run().usage?.cached_tokens),
  });
  return (
    <View class={sectionDividerClass}>
      <BaseButton
        accessibilityLabel={t("admin.viewRunNamed", { name: runTitle(run()) })}
        accessibilityHint={runStatusLabel(run().status)}
        onPress={props.onPress}
        class="w-full min-w-0 flex-row items-center gap-3 px-3.5 py-2 hover:bg-hover active:bg-active focus-visible:ring-2 focus-visible:ring-ring"
      >
        <View class={`size-6 shrink-0 items-center justify-center rounded-(--radius-pill) ${
          tone() === "success" ? "bg-success-soft" : tone() === "danger" ? "bg-danger-soft" : tone() === "accent" ? "bg-accent-soft" : "bg-hover"
        }`}>
          <Icon name={statusIcon().name} tone={statusIcon().tone} size={14} />
        </View>
        <View class="flex-1 min-w-0">
          <Text class="text-[13px] font-medium text-foreground truncate">{runTitle(run())}</Text>
          <Text class="text-xs text-muted-foreground truncate">{[runModel(run()), runAccount(run())].filter(Boolean).join(" · ")}</Text>
        </View>
        <If when={!props.compact}>
          <Text class="min-w-14 text-xs text-right text-ink-2" tooltip={<Hint text={usageHint()} />}>
            {tokenLabel(run().usage?.total_tokens || undefined)}
          </Text>
          <View class="min-w-14 flex-row items-center justify-end gap-1" tooltip={<Hint text={t("admin.toolCount", { count: run().step_count })} />}>
            <Icon name="wrench" size={13} tone="muted" />
            <Text class="text-xs text-ink-2">{tokenLabel(run().step_count)}</Text>
          </View>
        </If>
        <Text class="min-w-14 text-xs text-right text-ink-2">{runDurationLabel(run().duration_ms)}</Text>
        <If when={!props.compact}>
          <Text class="min-w-[72px] text-xs text-right text-muted-foreground" tooltip={<Hint text={formatDateTime(run().created_at)} />}>
            {ageLabel(run().created_at)}
          </Text>
        </If>
        <Icon name="chevron-right" size={14} tone="muted" />
      </BaseButton>
    </View>
  );
}

export function RunsAdmin(props: AdminLayout & { onOpenThread: (id: string) => void }) {
  const users = adminList<UserAccountDto>("/users");
  const models = adminList<ModelDto>("/models");

  const range = signal<Range>("30");
  const search = signal("");
  const terms = signal("");
  const status = signal("");
  const modelId = signal("");
  const userId = signal("");
  const offset = signal(0);
  const selected = signal<AdminRunDto | null>(null);
  const compact = () => windowSize().width <= 720;

  const filters = () => ({
    ...rangeFilter(range()),
    q: terms(),
    status: status(),
    model_id: modelId(),
    user_id: userId(),
  });

  const stats = createLoader((signal) =>
    transport.get<AdminRunStatsDto>(`${ADMIN_PREFIX}/runs/stats${query(filters())}`, signal),
  );
  const runs = createLoader((signal) =>
    transport.get<AdminRunPageDto>(
      `${ADMIN_PREFIX}/runs${query({ ...filters(), limit: PAGE_SIZE, offset: offset() })}`,
      signal,
    ),
  );

  const refresh = (resetPage: boolean) => {
    if (resetPage) offset.set(0);
    void stats.reload();
    void runs.reload();
  };

  const applySearch = () => {
    if (search().trim() === terms()) return;
    terms.set(search().trim());
    refresh(true);
  };
  const searchLater = debounced(applySearch, 250);

  const withAll = (items: { value: string; title: string }[], label: string) => [
    { value: "", title: label },
    ...items,
  ];

  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="secondary"
          icon="refresh"
          turnIconOnLoad
          label={t("admin.refresh")}
          accessibilityLabel={t("admin.refreshRuns")}
          loading={runs.loading()}
          onPress={() => refresh(false)}
        />,
        <View class="flex-row flex-wrap items-center gap-2">
          <InputField
            class="min-w-[190px]"
            value={search()}
            accessibilityLabel={t("admin.searchRuns")}
            placeholder={t("admin.searchRunsPlaceholder")}
            leadingIcon="search"
            onChange={({ value }) => {
              search.set(value);
              searchLater();
            }}
            onSubmit={applySearch}
          />
          <SelectControl
            value={status()}
            accessibilityLabel={t("admin.runStatus")}
            items={withAll(
              STATUSES.map((entry) => ({ value: entry, title: runStatusLabel(entry) })),
              t("admin.allStatuses"),
            )}
            onChange={(next) => {
              status.set(next ?? "");
              refresh(true);
            }}
          />
          <SelectControl
            value={modelId()}
            accessibilityLabel={t("admin.filterModel")}
            searchable
            items={withAll(
              (models.data() ?? []).map((model) => ({ value: model.id, title: model.name })),
              t("admin.allModels"),
            )}
            onChange={(next) => {
              modelId.set(next ?? "");
              refresh(true);
            }}
          />
          <SelectControl
            value={userId()}
            accessibilityLabel={t("admin.filterUser")}
            searchable
            items={withAll(
              (users.data() ?? []).map((user) => ({ value: user.id, title: user.display_name || user.username })),
              t("admin.allUsers"),
            )}
            onChange={(next) => {
              userId.set(next ?? "");
              refresh(true);
            }}
          />
          <View class="flex-1" />
          <SegmentedControl<Range>
            accessibilityLabel={t("admin.statisticsRange")}
            value={range()}
            options={[
              { value: "today", label: t("admin.today") },
              { value: "7", label: t("admin.last7Days") },
              { value: "30", label: t("admin.last30Days") },
              { value: "90", label: t("admin.last90Days") },
            ]}
            onChange={(next) => {
              range.set(next);
              refresh(true);
            }}
          />
        </View>,
      )}
      {props.body(
        <>
          <Banner text={stats.error() ?? users.error() ?? models.error()} />
          <If when={stats.data()}>
            {(data) => (
              <>
                <StatGrid>
                  <StatTile
                    label={t("admin.runs")}
                    value={tokenLabel(data().runs)}
                    hint={t("admin.runsCompletedActive", { completed: data().completed, active: data().active })}
                  />
                  <StatTile
                    label={t("admin.successRate")}
                    value={
                      data().runs
                        ? `${Math.round(((data().runs - data().failed - data().interrupted) / data().runs) * 1000) / 10}%`
                        : "—"
                    }
                    hint={t("admin.runsFailedInterrupted", {
                      failed: data().failed,
                      interrupted: data().interrupted,
                    })}
                  />
                  <StatTile
                    label={t("admin.averageDuration")}
                    value={runDurationLabel(data().average_duration_ms)}
                    hint={t("admin.cancelledCount", { count: data().cancelled })}
                  />
                  <StatTile
                    label={t("admin.tokenUsage")}
                    value={data().usage_reported_runs ? tokenLabel(data().total_tokens) : "—"}
                    hint={
                      data().usage_reported_runs
                        ? t("admin.inputOutputSummary", {
                            input: tokenLabel(data().prompt_tokens),
                            output: tokenLabel(data().completion_tokens),
                          })
                        : undefined
                    }
                  />
                </StatGrid>
                <If when={data().models.length}>
                  <View class="rounded-(--radius-panel) border border-border bg-raised overflow-hidden">
                    <View class="flex-row items-center gap-2 px-3 py-2 bg-sunken">
                      <Text class="flex-1 text-xs text-muted-foreground">{t("admin.modelProvider")}</Text>
                      <Text class="w-14 text-xs text-right text-muted-foreground">{t("admin.runs")}</Text>
                      <Text class="w-14 text-xs text-right text-muted-foreground">{t("admin.issues")}</Text>
                      <Text class="w-16 text-xs text-right text-muted-foreground capitalize">{t("common.tokens")}</Text>
                      <If when={!compact()}>
                        <Text class="w-16 text-xs text-right text-muted-foreground">{t("admin.cache")}</Text>
                      </If>
                    </View>
                    <Each of={data().models} key={(model) => `${model.model_id}:${model.model_name}`}>
                      {(model) => (
                        <View class="flex-row items-center gap-2 px-3 py-2 border-t border-border">
                          <View class="flex-1 min-w-0">
                            <Text class="text-xs font-medium text-foreground truncate">
                              {model().model_name || "—"}
                            </Text>
                            <Text class="text-[11px] text-muted-foreground truncate">
                              {model().provider_name || "—"}
                            </Text>
                          </View>
                          <Text class="w-14 text-xs text-right text-foreground">{tokenLabel(model().runs)}</Text>
                          <Text
                            class={`w-14 text-xs text-right ${model().failed ? "text-destructive" : "text-foreground"}`}
                          >
                            {tokenLabel(model().failed)}
                          </Text>
                          <Text
                            class="w-16 text-xs text-right text-foreground"
                            tooltip={<Hint text={t("admin.inputOutputSummary", {
                              input: tokenLabel(model().prompt_tokens), output: tokenLabel(model().completion_tokens),
                            })} />}
                          >
                            {tokenLabel(model().total_tokens || undefined)}
                          </Text>
                          <If when={!compact()}>
                            <Text class="w-16 text-xs text-right text-foreground">{tokenLabel(model().cached_tokens)}</Text>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </>
            )}
          </If>
          <View class="rounded-(--radius-panel) border border-border bg-raised overflow-hidden">
            <AsyncView loader={runs}>
              {(data) => (
                <If
                  when={data().items.length > 0}
                  else={
                    <EmptyState icon="clock" title={t("pages.admin.noRuns")} description={t("admin.runsEmptyHint")} />
                  }
                >
                  <Each of={data().items} key={(run) => run.run_id}>
                    {(run) => <RunRow run={run()} compact={compact()} onPress={() => selected.set(run())} />}
                  </Each>
                  <Pad class="flex-row items-center justify-between">
                    <IconButton
                      icon="chevron-left"
                      size="sm"
                      disabled={offset() === 0}
                      accessibilityLabel={t("admin.previousRunsPage")}
                      onPress={() => {
                        offset.set(Math.max(0, offset() - PAGE_SIZE));
                        void runs.reload();
                      }}
                    />
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.recordsRange", {
                        total: data().total,
                        start: offset() + 1,
                        end: Math.min(data().total, offset() + data().items.length),
                      })}
                    </Text>
                    <IconButton
                      icon="chevron-right"
                      size="sm"
                      disabled={offset() + PAGE_SIZE >= data().total}
                      accessibilityLabel={t("admin.nextRunsPage")}
                      onPress={() => {
                        offset.set(offset() + PAGE_SIZE);
                        void runs.reload();
                      }}
                    />
                  </Pad>
                </If>
              )}
            </AsyncView>
          </View>
        </>,
      )}
      <RunDetailDrawer run={selected()} onClose={() => selected.set(null)} onOpenThread={props.onOpenThread} />
    </>
  );
}

export function TracesAdmin(props: AdminLayout) {
  return <Traces layout={props} />;
}
