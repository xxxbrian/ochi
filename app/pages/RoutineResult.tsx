import { Text, View, cleanup, computed, signal } from "nsh";
import { t } from "nsh/i18n";
import { ConversationEngine, OchiInfo } from "ochi/core";
import { activeLocale, activeLook, serverOrigin, sessionUser } from "../lib/state";
import {
  Button,
  DocumentViewer,
  MarkdownView,
  ProcessTimeline,
  SkeletonRow,
  StatusPill,
  WaitingCard,
  type DocumentArtifact,
  type HeaderModel,
  type ProcessRowView,
  type WaitingCardView,
} from "../ui";
import {
  enc,
  getRoutineRun,
  routineRunExpired,
  waitResponseBody,
  transport,
  type RoutineDto,
  type RoutineRunSnapshot,
} from "./bots/api";
import {
  ErrorLine,
  errorText,
  formatDateTime,
  runStatusLabel,
  runStatusTone,
  watchRequest,
} from "./bots/kit";

export function RoutineResult(props: {
  routine: RoutineDto;
  runId: string;
  showProcess?: boolean;
  onOpenThread: (threadId: string) => void;
}) {
  const result = signal<RoutineRunSnapshot | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(true);
  const retry = signal(0);
  const artifact = signal<DocumentArtifact | null>(null);
  const engine = new ConversationEngine(serverOrigin(), sessionUser()?.id ?? null, activeLocale());
  const processRows = computed<ProcessRowView[]>(() => {
    if (props.showProcess === false) return [];
    const snapshot = result();
    if (!snapshot?.items?.some((item) => item.kind !== "text")) return [];
    engine.setLocale(activeLocale());
    const rows = JSON.parse(engine.snapshotProcessRows(JSON.stringify(snapshot))) as ProcessRowView[];
    return rows.filter((row) => row.kind === "tool_group" || row.item.kind !== "progress");
  });
  const files = () =>
    (result()?.artifacts ?? []).map(
      (file): DocumentArtifact => ({ ...file, size_label: OchiInfo.formatBytes(file.size) }),
    );
  const openArtifact = (id: string) => artifact.set(files().find((file) => file.id === id) ?? null);
  const sending = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    clearTimeout(timer);
    engine.dispose();
  });
  watchRequest(
    () => ({ id: props.runId, retry: retry() }),
    ({ id }, signal) => {
      result.set(null);
      loading.set(true);
      error.set(null);
      clearTimeout(timer);
      const read = async () => {
        try {
          const snapshot = await getRoutineRun(id, signal);
          if (signal.aborted) return;
          if (snapshot.origin && snapshot.origin.routine_id !== props.routine.id) {
            error.set(t("tasks.executionMissing"));
            return;
          }
          result.set(snapshot);
          error.set(null);
          if (snapshot.phase.phase !== "terminal") timer = setTimeout(() => void read(), 2200);
        } catch (reason) {
          if (!signal.aborted) error.set(errorText(reason));
        } finally {
          if (!signal.aborted) loading.set(false);
        }
      };
      void read();
    },
  );
  const act = async (action: "cancel" | "respond", body?: Record<string, unknown>) => {
    if (sending()) return;
    const runId = props.runId;
    sending.set(true);
    error.set(null);
    try {
      await transport.post(`/api/v1/runs/${enc(runId)}/${action}`, body ?? {});
      if (props.runId === runId) retry.update((value) => value + 1);
    } catch (reason) {
      if (props.runId === runId) error.set(errorText(reason));
    } finally {
      sending.set(false);
    }
  };
  return (
    <View class="gap-4">
      <ErrorLine text={error()} />
      <If when={error()}>
        <Button
          size="sm"
          variant="ghost"
          label={t("common.retry")}
          class="self-start"
          onPress={() => retry.update((value) => value + 1)}
        />
      </If>
      <If when={loading()}>
        <SkeletonRow lines={2} />
        <SkeletonRow lines={2} />
        <SkeletonRow lines={2} />
      </If>
      <If when={result()}>
        {(snapshot) => {
          const status = () => snapshot().phase.outcome ?? snapshot().phase.phase;
          const active = () => snapshot().phase.phase !== "terminal";
          const header = (): HeaderModel => ({
            id: snapshot().run_id,
            state: active()
              ? status() === "waiting_user" || status() === "waiting_resource"
                ? "waiting"
                : "running"
              : routineRunExpired(snapshot())
                ? "expired"
                : status() === "cancelled"
                  ? "stopped"
                  : status() === "completed"
                    ? "done"
                    : "failed",
            label: runStatusLabel(status(), routineRunExpired(snapshot())),
            sub: "",
            mono: activeLook() === "mono",
            counted_tools: processRows().reduce(
              (count, row) =>
                count + (row.kind === "tool_group" ? row.count : row.item.kind === "tool" ? 1 : 0),
              0,
            ),
            families: [],
            duration: "",
          });
          const paragraphs = () =>
            (snapshot().items ?? []).filter(
              (item) => item.kind === "text" && item.phase !== "pending" && item.text,
            );
          return (
            <>
              <View class="flex-row flex-wrap justify-between items-start gap-3">
                <View class="min-w-0 gap-2">
                  <Text class="text-xl font-semibold text-foreground">{props.routine.name}</Text>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <StatusPill
                      tone={runStatusTone(status(), routineRunExpired(snapshot()))}
                      label={runStatusLabel(status(), routineRunExpired(snapshot()))}
                      pulsing={active()}
                    />
                    <Text class="text-xs text-muted-foreground">{formatDateTime(snapshot().created_at)}</Text>
                  </View>
                </View>
                <View class="flex-row items-center gap-2">
                  <If when={active() && status() !== "cancelling"}>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="stop"
                      label={t("tasks.schedule.stop")}
                      loading={sending()}
                      onPress={() => void act("cancel")}
                    />
                  </If>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="external-link"
                    label={t("chat.open")}
                    onPress={() => props.onOpenThread(snapshot().thread_id)}
                  />
                </View>
              </View>
              <If when={snapshot().phase.phase === "waiting_user" ? snapshot().phase.prompt : undefined}>
                {(prompt) => (
                  <WaitingCard
                    card={JSON.parse(OchiInfo.waitingCard(JSON.stringify(prompt()), activeLocale())) as WaitingCardView}
                    submitting={sending()}
                    onRespond={(answer) => void act("respond", waitResponseBody(prompt(), answer))}
                  />
                )}
              </If>
              <ErrorLine text={snapshot().phase.message} />
              <If when={processRows().length > 0}>
                <ProcessTimeline
                  header={header()}
                  rows={processRows()}
                  createdAt={snapshot().created_at}
                  updatedAt={snapshot().updated_at}
                  onInspectArtifact={openArtifact}
                />
              </If>
              <If
                when={paragraphs().length > 0}
                else={
                  <Text class="py-6 text-xs text-muted-foreground">
                    {active() ? runStatusLabel(status()) : t("tasks.noResult")}
                  </Text>
                }
              >
                <Each of={paragraphs()} key={(item) => item.id}>
                  {(item) => <MarkdownView markdown={item().text ?? ""} streaming={active()} selectable />}
                </Each>
              </If>
              <If when={files().length > 0}>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={files()} key={(file) => file.id}>
                    {(file) => (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="file"
                        label={file().name}
                        onPress={() => openArtifact(file().id)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </>
          );
        }}
      </If>
      <DocumentViewer open={artifact() !== null} artifact={artifact()} onClose={() => artifact.set(null)} />
    </View>
  );
}
