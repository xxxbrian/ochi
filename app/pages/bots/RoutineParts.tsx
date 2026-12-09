import { Text, View, computed, effect, signal, untracked, type Signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { activeLocale, transport } from "../../lib/state";
import {
  Badge,
  BotAvatar,
  Button,
  Icon,
  IconButton,
  InputField,
  OchiMenu,
  SegmentedControl,
  SelectControl,
  SkeletonRow,
  SwitchControl,
  sectionDividerClass,
  type OchiMenuEntry,
} from "../../ui";
import {
  deleteRoutine,
  deviceTimeZone,
  errorText,
  isAbort,
  listRoutineRuns,
  getList,
  listProjects,
  patchRoutine,
  runRoutineNow,
  saveRoutine,
  toLocalInput,
  zoneOffsetMinutes,
  type Page,
  type ProjectRef,
  type RoutineDeliveryMode,
  type RoutineDraft,
  type RoutineDto,
  type RoutineRecurrence,
  type RoutineRunDto,
  type RoutineSchedule,
} from "./api";
import type { ModelDto, ThreadDto } from "../settings/api";
import {
  ErrorLine,
  FormDialog,
  Row,
  attempt,
  formatDateTime,
  notify,
  notifyError,
  runStatusLabel,
  runStatusTone,
  watchRequest,
} from "./kit";

/** An assistant a routine can belong to: the main assistant or a named Bot. */
export interface AssistantOption {
  id: string;
  name: string;
  avatar?: string | null;
  main?: boolean;
}

// ── Schedule wording ─────────────────────────────────────────────────────────

const ISO_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** Short weekday name for an ISO weekday (1 = Monday ... 7 = Sunday). */
function weekdayName(iso: number): string {
  // 2024-01-01 was a Monday.
  const date = new Date(Date.UTC(2024, 0, iso));
  try {
    return new Intl.DateTimeFormat(activeLocale(), { weekday: "short", timeZone: "UTC" }).format(date);
  } catch {
    return String(iso);
  }
}

export function scheduleSummary(schedule: RoutineSchedule): string {
  switch (schedule.recurrence) {
    case "interval": {
      const minutes = schedule.interval_minutes;
      if (minutes > 0 && minutes % 60 === 0) {
        const count = minutes / 60;
        return count === 1
          ? t("routines.everyHours.one", { count })
          : t("routines.everyHours.other", { count });
      }
      return minutes === 1
        ? t("tasks.schedule.everyMinutes.one", { count: minutes })
        : t("tasks.schedule.everyMinutes.other", { count: minutes });
    }
    case "once":
      return t("routines.onceAt", { time: formatDateTime(schedule.run_at) });
    case "daily":
      return t("routines.everyDayAt", { time: schedule.time_of_day });
    case "weekly": {
      const days = [...schedule.weekdays].sort((a, b) => a - b);
      if (days.length === 7) return t("routines.everyDayAt", { time: schedule.time_of_day });
      if (days.join(",") === "1,2,3,4,5") return t("routines.weekdaysAt", { time: schedule.time_of_day });
      return t("routines.daysAt", { days: days.map(weekdayName).join(", "), time: schedule.time_of_day });
    }
  }
}

function deliveryLabel(mode: RoutineDeliveryMode): string {
  return mode === "in_chat" ? t("routines.queued") : t("routines.alongside");
}

// ── Schedule form (interval / daily / weekly / once) ─────────────────────────

interface ScheduleForm {
  recurrence: Signal<RoutineRecurrence>;
  intervalMinutes: Signal<string>;
  time: Signal<string>;
  weekdays: Signal<number[]>;
  timezone: Signal<string>;
  onceAt: Signal<string>;
}

function defaultOnceAt(): string {
  return toLocalInput(new Date(Date.now() + 60 * 60 * 1000));
}

function createScheduleForm(): ScheduleForm {
  return {
    recurrence: signal<RoutineRecurrence>("daily"),
    intervalMinutes: signal("60"),
    time: signal("09:00"),
    weekdays: signal<number[]>([1, 2, 3, 4, 5]),
    timezone: signal(deviceTimeZone()),
    onceAt: signal(defaultOnceAt()),
  };
}

function loadScheduleForm(form: ScheduleForm, schedule: RoutineSchedule | null): void {
  form.recurrence.set(schedule?.recurrence ?? "daily");
  form.intervalMinutes.set(schedule?.recurrence === "interval" ? String(schedule.interval_minutes) : "60");
  form.time.set(
    schedule && (schedule.recurrence === "daily" || schedule.recurrence === "weekly")
      ? schedule.time_of_day
      : "09:00",
  );
  form.weekdays.set(schedule?.recurrence === "weekly" ? [...schedule.weekdays] : [1, 2, 3, 4, 5]);
  form.timezone.set(
    schedule && (schedule.recurrence === "daily" || schedule.recurrence === "weekly")
      ? schedule.timezone
      : deviceTimeZone(),
  );
  form.onceAt.set(
    schedule?.recurrence === "once" ? toLocalInput(new Date(schedule.run_at)) : defaultOnceAt(),
  );
}

function buildSchedule(form: ScheduleForm): RoutineSchedule | null {
  switch (form.recurrence()) {
    case "interval": {
      const minutes = Number.parseInt(form.intervalMinutes().trim(), 10);
      return Number.isFinite(minutes) ? { recurrence: "interval", interval_minutes: minutes } : null;
    }
    case "once": {
      const at = new Date(form.onceAt().trim());
      return Number.isNaN(at.getTime()) ? null : { recurrence: "once", run_at: at.toISOString() };
    }
    case "daily":
      return { recurrence: "daily", time_of_day: form.time().trim(), timezone: form.timezone().trim() };
    case "weekly":
      return {
        recurrence: "weekly",
        time_of_day: form.time().trim(),
        weekdays: [...form.weekdays()].sort((a, b) => a - b),
        timezone: form.timezone().trim(),
      };
  }
}

interface SchedulePreview {
  ok: boolean;
  error?: string;
  next?: string;
}

/** Localized reason a schedule is rejected, using the same rules as `OchiInfo.validateRoutineSchedule`. */
function explainInvalid(form: ScheduleForm): string {
  switch (form.recurrence()) {
    case "interval":
      return t("pages.routines.intervalRange");
    case "once":
      return Number.isNaN(new Date(form.onceAt().trim()).getTime())
        ? t("tasks.schedule.invalidDate")
        : t("pages.routines.futureOnly");
    default:
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(form.time().trim())) return t("tasks.schedule.invalidTime");
      if (zoneOffsetMinutes(form.timezone().trim()) === null) return t("routines.invalidTimezone");
      if (form.recurrence() === "weekly" && form.weekdays().length === 0)
        return t("tasks.schedule.chooseWeekday");
      return t("tasks.schedule.invalidDate");
  }
}

/** Live validity and next-run preview of the schedule being edited (`OchiInfo` is the authority). */
function createSchedulePreview(form: ScheduleForm) {
  return computed<SchedulePreview>(() => {
    const schedule = buildSchedule(form);
    if (!schedule) return { ok: false, error: explainInvalid(form) };

    let offset = 0;
    let zone: string | undefined;
    if (schedule.recurrence === "daily" || schedule.recurrence === "weekly") {
      const resolved = zoneOffsetMinutes(schedule.timezone);
      if (resolved === null) return { ok: false, error: t("routines.invalidTimezone") };
      offset = resolved;
      zone = schedule.timezone;
    }

    const body = JSON.stringify(schedule);
    const verdict = JSON.parse(OchiInfo.validateRoutineSchedule(body)) as { valid: boolean };
    if (!verdict.valid) return { ok: false, error: explainInvalid(form) };
    const next = JSON.parse(OchiInfo.previewNextRoutineRun(body, offset)) as { next_run_utc?: string };
    return { ok: true, next: next.next_run_utc ? formatDateTime(next.next_run_utc, zone) : undefined };
  });
}

// ── Routine editor dialog ────────────────────────────────────────────────────

export interface RoutineEditorProps {
  open: boolean;
  /** Routine to edit; `null` creates a new one. */
  routine: RoutineDto | null;
  assistants: readonly AssistantOption[];
  /** Fixes the owner (Bot panel) and hides the assistant picker. */
  assistantId?: string | null;
  /** Owner preselected for a new routine when the picker is shown. */
  defaultAssistantId?: string | null;
  scheduledTask?: boolean;
  inline?: boolean;
  /** Hide the Enable switch when the parent renders a live Active control elsewhere. */
  hideEnable?: boolean;
  onClose: () => void;
  onSaved: (routine: RoutineDto) => void;
}

export function RoutineEditorDialog(props: RoutineEditorProps) {
  const name = signal("");
  const prompt = signal("");
  const assistantId = signal<string | null>(null);
  const delivery = signal<RoutineDeliveryMode>("alongside");
  const enabled = signal(true);
  const showOptions = signal(false);
  const projectId = signal<string | null>(null);
  const modelId = signal<string | null>(null);
  const effort = signal("");
  const threadId = signal<string | null>(null);
  const reuseChat = signal(false);
  const projects = signal<ProjectRef[]>([]);
  const models = signal<ModelDto[]>([]);
  const threads = signal<ThreadDto[]>([]);
  const optionsError = signal<string | null>(null);
  const selectedModel = () =>
    models().find((model) => model.id === modelId()) ?? models().find((model) => model.is_default);
  watchRequest(
    () => Boolean(props.scheduledTask && props.open && showOptions()),
    async (open, abort) => {
      if (!open) return;
      const [projectResult, modelResult] = await Promise.allSettled([
        listProjects(abort),
        getList<ModelDto>("/api/v1/models", abort),
      ]);
      if (abort.aborted) return;
      if (projectResult.status === "fulfilled") projects.set(projectResult.value);
      if (modelResult.status === "fulfilled")
        models.set(modelResult.value.filter((model) => model.kind === "chat" || !model.kind));
      const failure =
        projectResult.status === "rejected"
          ? projectResult.reason
          : modelResult.status === "rejected"
            ? modelResult.reason
            : null;
      if (failure) optionsError.set(errorText(failure));
    },
  );
  watchRequest(
    () => ({
      open: Boolean(props.scheduledTask && props.open && showOptions() && reuseChat()),
      project: projectId(),
    }),
    async ({ open, project }, abort) => {
      if (!open) return;
      threads.set([]);
      const query = new URLSearchParams({ kind: "direct", limit: "200" });
      if (project) query.set("project_id", project);
      try {
        const items = await getList<ThreadDto>(`/api/v1/threads?${query}`, abort);
        if (!abort.aborted) threads.set(items);
      } catch (reason) {
        if (!abort.aborted) optionsError.set(errorText(reason));
      }
    },
  );
  const schedule = createScheduleForm();
  const preview = createSchedulePreview(schedule);
  const saving = signal(false);
  const error = signal<string | null>(null);
  const initialSnapshot = signal("");

  const snapshot = () =>
    JSON.stringify({
      name: name().trim(),
      prompt: prompt().trim(),
      assistant_id: assistantId(),
      delivery_mode: props.scheduledTask ? (reuseChat() ? "in_chat" : "alongside") : delivery(),
      enabled: enabled(),
      project_id: projectId(),
      model_id: modelId(),
      effort: effort(),
      thread_id: reuseChat() ? threadId() : null,
      recurrence: schedule.recurrence(),
      intervalMinutes: schedule.intervalMinutes().trim(),
      time: schedule.time().trim(),
      weekdays: [...schedule.weekdays()].sort((a, b) => a - b),
      timezone: schedule.timezone().trim(),
      onceAt: schedule.onceAt().trim(),
    });

  effect(() => {
    if (!props.open) return;
    untracked(() => {
      const routine = props.routine;
      name.set(routine?.name ?? "");
      prompt.set(routine?.prompt ?? "");
      assistantId.set(
        routine?.assistant_id ??
          props.assistantId ??
          props.defaultAssistantId ??
          props.assistants[0]?.id ??
          null,
      );
      delivery.set(routine?.delivery_mode ?? "alongside");
      enabled.set(routine?.enabled ?? true);
      showOptions.set(false);
      optionsError.set(null);
      projectId.set(routine?.project_id ?? null);
      modelId.set(routine?.model_id ?? null);
      effort.set(routine?.effort ?? "");
      threadId.set(routine?.thread_id ?? null);
      reuseChat.set(Boolean(routine?.thread_id));
      loadScheduleForm(schedule, routine?.schedule ?? null);
      error.set(null);
      initialSnapshot.set(routine ? snapshot() : "");
    });
  });

  const complete = () =>
    name().trim().length > 0 &&
    prompt().trim().length > 0 &&
    assistantId() !== null &&
    (!props.scheduledTask || !reuseChat() || Boolean(threadId()));

  const dirty = () => !props.routine || snapshot() !== initialSnapshot();

  const save = async () => {
    if (!complete()) {
      error.set(t("routines.incomplete"));
      return;
    }
    const built = buildSchedule(schedule);
    if (!built || !preview().ok) {
      error.set(preview().error ?? t("tasks.schedule.invalidDate"));
      return;
    }
    const target = props.routine;
    const effectiveEnabled = props.hideEnable && target ? target.enabled : enabled();
    const draft: RoutineDraft = {
      assistant_id: assistantId() as string,
      name: name().trim(),
      prompt: prompt().trim(),
      schedule: built,
      delivery_mode: props.scheduledTask ? (reuseChat() ? "in_chat" : "alongside") : delivery(),
      enabled: effectiveEnabled,
      ...(props.scheduledTask
        ? {
            project_id: projectId(),
            model_id: modelId(),
            effort: effort(),
            thread_id: reuseChat() ? threadId() : null,
          }
        : {}),
    };
    const saved = await attempt({ busy: saving, error }, () =>
      saveRoutine(target?.id ?? null, draft, target?.version),
    );
    if (saved) {
      notify(t("routines.saved"));
      props.onSaved(saved);
      props.onClose();
    }
  };

  const recurrenceOptions = () => [
    { value: "interval" as const, label: t("tasks.schedule.interval") },
    { value: "daily" as const, label: t("tasks.schedule.daily") },
    { value: "weekly" as const, label: t("tasks.schedule.weekly") },
    { value: "once" as const, label: t("tasks.schedule.once") },
  ];

  const toggleWeekday = (day: number) => {
    const current = schedule.weekdays();
    schedule.weekdays.set(current.includes(day) ? current.filter((d) => d !== day) : [...current, day]);
  };

  const form = () => (
    <>
      <InputField
        label={t("common.name")}
        placeholder={t("routines.namePlaceholder")}
        value={name()}
        autoFocus
        onChange={({ value }) => name.set(value)}
      />
      <InputField
        multiline
        label={t("routines.instruction")}
        placeholder={t("routines.instructionPlaceholder")}
        value={prompt()}
        inputClass="min-h-[72px]"
        onChange={({ value }) => prompt.set(value)}
      />

      <If when={!props.assistantId && props.assistants.length > 1}>
        <SelectControl
          label={t("memory.assistant")}
          value={assistantId()}
          items={props.assistants.map((assistant) => ({ value: assistant.id, title: assistant.name }))}
          onChange={(value) => assistantId.set(value)}
        />
      </If>

      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-2">
          {t(props.scheduledTask ? "tasks.schedule.frequency" : "routines.whenToRun")}
        </Text>
        <SegmentedControl
          options={recurrenceOptions()}
          value={schedule.recurrence()}
          accessibilityLabel={t("tasks.schedule.frequency")}
          onChange={(value) => schedule.recurrence.set(value)}
        />
      </View>

      <If when={schedule.recurrence() === "interval"}>
        <InputField
          label={t("tasks.schedule.intervalMinutes")}
          value={schedule.intervalMinutes()}
          keyboardType="number-pad"
          onChange={({ value }) => schedule.intervalMinutes.set(value.replace(/[^0-9]/g, ""))}
        />
      </If>

      <If when={schedule.recurrence() === "once"}>
        <InputField
          label={t("routines.field.onceAt")}
          value={schedule.onceAt()}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => schedule.onceAt.set(value)}
        />
      </If>

      <If when={schedule.recurrence() === "daily" || schedule.recurrence() === "weekly"}>
        <View class="gap-3">
          <If when={schedule.recurrence() === "weekly"}>
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-2">{t("routines.field.weekdaysLabel")}</Text>
              <View class="flex-row flex-wrap gap-1.5">
                {ISO_WEEKDAYS.map((day) => (
                  <BaseButton
                    selected={schedule.weekdays().includes(day)}
                    accessibilityLabel={weekdayName(day)}
                    onPress={() => toggleWeekday(day)}
                    class={`h-8 px-2.5 items-center justify-center rounded-(--radius-pill) border transition-colors ${
                      schedule.weekdays().includes(day)
                        ? "border-accent-line bg-accent-soft"
                        : "border-border bg-sunken hover:bg-hover"
                    }`}
                  >
                    <Text
                      class={`text-xs font-medium ${
                        schedule.weekdays().includes(day) ? "text-primary" : "text-ink-2"
                      }`}
                    >
                      {weekdayName(day)}
                    </Text>
                  </BaseButton>
                ))}
              </View>
            </View>
          </If>
          <View class="flex-row gap-3">
            <InputField
              class="flex-1"
              label={t("tasks.schedule.time")}
              value={schedule.time()}
              keyboardType="numbers-and-punctuation"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => schedule.time.set(value)}
            />
            <InputField
              class="flex-[2]"
              label={t("tasks.schedule.timezone")}
              value={schedule.timezone()}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => schedule.timezone.set(value)}
            />
          </View>
        </View>
      </If>

      <View
        class={`rounded-(--radius-field) border px-3 py-2 gap-0.5 ${
          preview().ok ? "bg-sunken border-border" : "bg-danger-soft border-danger-line"
        }`}
      >
        <Text class="text-[11px] font-medium text-muted-foreground">{t("tasks.schedule.next")}</Text>
        <If
          when={preview().ok}
          else={<Text class="text-[13px] text-destructive">{preview().error ?? ""}</Text>}
        >
          <Text class="text-[13px] text-foreground">{preview().next ?? t("tasks.notRun")}</Text>
        </If>
      </View>

      <If
        when={props.scheduledTask}
        else={
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-2">{t("routines.delivery")}</Text>
            <SegmentedControl
              options={[
                { value: "alongside" as const, label: t("routines.alongside") },
                { value: "in_chat" as const, label: t("routines.queued") },
              ]}
              value={delivery()}
              accessibilityLabel={t("routines.mode")}
              onChange={(value) => delivery.set(value)}
            />
            <Text class="text-xs text-muted-foreground">
              {delivery() === "alongside" ? t("routines.alongsideHint") : t("routines.queuedHint")}
            </Text>
          </View>
        }
      >
        <View class="gap-2">
          <BaseButton
            class="flex-row items-center gap-1.5 self-start min-h-[32px]"
            accessibilityState={{ expanded: showOptions() }}
            onPress={() => showOptions.update((value) => !value)}
          >
            <Text class="text-xs font-medium text-muted-foreground">{t("common.advanced")}</Text>
            <Icon name={showOptions() ? "chevron-up" : "chevron-down"} size={14} tone="muted" />
          </BaseButton>
          <If when={showOptions()}>
            <ErrorLine text={optionsError()} />
            <View class="flex-row gap-3">
              <SelectControl
                class="flex-1"
                label={t("projects.title")}
                value={projectId() ?? "none"}
                items={[
                  { value: "none", title: t("projects.none") },
                  ...projects().map((project) => ({ value: project.id, title: project.name })),
                ]}
                onChange={(value) => {
                  projectId.set(value === "none" ? null : value);
                  threadId.set(null);
                }}
              />
              <SelectControl
                class="flex-1"
                label={t("admin.model")}
                value={modelId() ?? "default"}
                items={[
                  { value: "default", title: t("common.default") },
                  ...models().map((model) => ({ value: model.id, title: model.name })),
                ]}
                onChange={(value) => {
                  modelId.set(value === "default" ? null : value);
                  effort.set(selectedModel()?.default_effort ?? "");
                }}
              />
            </View>
            <If when={selectedModel()?.efforts?.length}>
              <SelectControl
                label={t("chat.model.thinkingLevel")}
                value={effort() || selectedModel()?.default_effort || null}
                items={(selectedModel()?.efforts ?? []).map((value) => ({
                  value,
                  title: OchiInfo.effortLabel(value, activeLocale()) || value,
                }))}
                onChange={(value) => effort.set(value ?? "")}
              />
            </If>
            <SelectControl
              label={t("tasks.schedule.context")}
              value={reuseChat() ? "reuse" : "routine"}
              items={[
                { value: "routine", title: t("tasks.schedule.isolated") },
                { value: "reuse", title: t("tasks.schedule.reuse") },
              ]}
              onChange={(value) => reuseChat.set(value === "reuse")}
            />
            <If when={reuseChat()}>
              <SelectControl
                label={t("chat.conversations")}
                searchable
                value={threadId()}
                placeholder={t(threadId() ? "chat.selected" : "chat.choose")}
                items={threads().map((thread) => ({
                  value: thread.id,
                  title: thread.title || t("chat.newConversation"),
                }))}
                onChange={threadId.set}
              />
            </If>
          </If>
        </View>
      </If>

      <If when={!props.hideEnable}>
        <SwitchControl
          label={t("tasks.enableLabel")}
          checked={enabled()}
          onChange={(value) => enabled.set(value)}
        />
      </If>
    </>
  );

  const saveLabel = () =>
    props.routine ? t("common.save") : t(props.scheduledTask ? "tasks.create" : "routines.create");
  if (props.inline) {
    return (
      <View class="gap-3">
        <ErrorLine text={error()} />
        {form()}
        <Button
          size="sm"
          variant="primary"
          class="self-end"
          label={saveLabel()}
          loading={saving()}
          disabled={!complete() || !preview().ok || !dirty()}
          onPress={() => void save()}
        />
      </View>
    );
  }

  return (
    <FormDialog
      open={props.open}
      title={props.routine ? t("tasks.edit") : t(props.scheduledTask ? "tasks.create" : "routines.new")}
      saving={saving()}
      saveDisabled={!complete() || !preview().ok || !dirty()}
      saveLabel={saveLabel()}
      error={error()}
      onSave={() => void save()}
      onClose={props.onClose}
    >
      {form()}
    </FormDialog>
  );
}

// ── Run history ──────────────────────────────────────────────────────────────

export interface RoutineHistoryProps {
  routine: RoutineDto | null;
  onClose: () => void;
  onOpenRun?: (run: RoutineRunDto) => void;
}

const LIVE_RUN_STATUSES = new Set(["running", "queued", "waiting_user", "waiting_resource", "cancelling"]);

/** Recent runs of a routine; names are the snapshots recorded when each run was created. */
export function RoutineHistory(props: {
  routine: RoutineDto | null;
  refreshKey?: string | null;
  refreshTick?: number;
  onOpenRun?: (run: RoutineRunDto) => void;
}) {
  const runs = signal<RoutineRunDto[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);

  watchRequest(
    () => [props.routine?.id, props.refreshKey, props.refreshTick] as const,
    async ([id], abort) => {
      runs.set([]);
      error.set(null);
      loading.set(Boolean(id));
      if (!id) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      abort.addEventListener("abort", () => clearTimeout(timer), { once: true });

      const poll = async (initial: boolean) => {
        try {
          const next = await listRoutineRuns(id, abort);
          if (abort.aborted) return;
          runs.set(next);
          if (next.some((item) => LIVE_RUN_STATUSES.has(item.status))) {
            timer = setTimeout(() => void poll(false), 2500);
          }
        } catch (reason) {
          if (initial && !abort.aborted && !isAbort(reason)) error.set(errorText(reason));
        } finally {
          if (initial && !abort.aborted) loading.set(false);
        }
      };

      await poll(true);
    },
  );

  return (
    <View class="gap-2">
      <ErrorLine text={error()} />
      <If
        when={loading()}
        else={
          <If
            when={runs().length > 0}
            else={
              <If when={!error()}>
                <Text class="text-xs text-muted-foreground py-3 text-center">{t("tasks.emptyHistory")}</Text>
              </If>
            }
          >
            <Each of={runs()} key={(run) => run.run_id}>
              {(run) => (
                <Row
                  title={t("routines.meta", {
                    name: run().origin_name ?? props.routine?.name ?? "",
                    time: formatDateTime(run().created_at),
                  })}
                  onPress={props.onOpenRun ? () => props.onOpenRun?.(run()) : undefined}
                  trailing={
                    <Badge
                      label={runStatusLabel(run().status, run().expired)}
                      tone={runStatusTone(run().status, run().expired)}
                    />
                  }
                />
              )}
            </Each>
          </If>
        }
      >
        <SkeletonRow lines={2} />
      </If>
    </View>
  );
}

export function RoutineHistoryDialog(props: RoutineHistoryProps) {
  return (
    <FormDialog
      open={props.routine !== null}
      title={props.routine?.name ?? t("tasks.history")}
      description={t("tasks.history")}
      onClose={props.onClose}
    >
      <RoutineHistory routine={props.routine} onOpenRun={props.onOpenRun} />
    </FormDialog>
  );
}

// ── Row and mutation helpers ─────────────────────────────────────────────────

export interface RoutineActionHooks {
  replace: (routine: RoutineDto) => void;
  remove: (id: string) => void;
}

/** Toggle, manual run and delete for routines, shared by the Bot panel and the Routines page. */
export function createRoutineActions(hooks: RoutineActionHooks) {
  const busy = signal<ReadonlySet<string>>(new Set());
  const mark = (id: string, on: boolean) => {
    const next = new Set(busy());
    if (on) next.add(id);
    else next.delete(id);
    busy.set(next);
  };

  const toggle = async (routine: RoutineDto, enabled: boolean) => {
    if (busy().has(routine.id)) return;
    mark(routine.id, true);
    try {
      const updated = await patchRoutine(routine.id, { enabled }, routine.version);
      hooks.replace({ ...routine, ...(updated ?? {}), enabled });
    } catch (reason) {
      notifyError(reason);
    } finally {
      mark(routine.id, false);
    }
  };

  const run = async (routine: RoutineDto) => {
    if (busy().has(routine.id)) return;
    mark(routine.id, true);
    try {
      const result = await runRoutineNow(routine.id);
      if (result.routine?.id === routine.id) hooks.replace(result.routine);
      notify(t("routines.runStarted"));
      return result;
    } catch (reason) {
      notifyError(reason);
    } finally {
      mark(routine.id, false);
    }
  };

  const remove = async (routine: RoutineDto): Promise<boolean> => {
    if (busy().has(routine.id)) return false;
    mark(routine.id, true);
    try {
      await deleteRoutine(routine.id);
      hooks.remove(routine.id);
      return true;
    } catch (reason) {
      notifyError(reason);
      return false;
    } finally {
      mark(routine.id, false);
    }
  };

  return { busy, toggle, run, remove };
}

export interface RoutineRowProps {
  routine: RoutineDto;
  /** Shown as avatar and owner line on the unified page. */
  assistant?: AssistantOption;
  /** Narrow panels hide the labelled run button and use icon buttons only. */
  compact?: boolean;
  selected?: boolean;
  busy?: boolean;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onHistory: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

export function RoutineRow(props: RoutineRowProps) {
  const nextLine = () => {
    const routine = props.routine;
    if (!routine.enabled) return t("tasks.disabled");
    return routine.next_run_at
      ? t("tasks.schedule.nextAt", { time: formatDateTime(routine.next_run_at) })
      : "";
  };

  const entries = (): OchiMenuEntry[] => [
    { id: "run", label: t("tasks.runNow"), icon: "play", disabled: props.busy, onSelect: props.onRun },
    { id: "history", label: t("tasks.history"), icon: "clock", onSelect: props.onHistory },
    { id: "edit", label: t("common.edit"), icon: "edit", onSelect: props.onEdit },
    { kind: "separator" },
    { id: "delete", label: t("routines.delete"), icon: "trash", destructive: true, onSelect: props.onDelete },
  ];

  return (
    <View
      class={`flex-row items-center gap-3 px-3.5 py-3 ${sectionDividerClass} ${props.selected ? "bg-active" : ""}`}
    >
      <If when={props.assistant}>
        {(assistant) => (
          <BotAvatar botId={assistant().id} avatar={assistant().avatar} size={30} mood="static" />
        )}
      </If>
      <BaseButton
        accessibilityLabel={t("tasks.schedule.viewNamed", { name: props.routine.name })}
        onPress={props.onHistory}
        class="flex-1 gap-0.5 min-w-0"
      >
        <Text class="text-[13px] font-medium text-foreground truncate">{props.routine.name}</Text>
        <Text class="text-xs text-muted-foreground truncate">
          {[scheduleSummary(props.routine.schedule), deliveryLabel(props.routine.delivery_mode)].join(" · ")}
        </Text>
        <If when={props.assistant || nextLine()}>
          <Text class="text-[11px] text-subtle truncate">
            {[props.assistant?.name, nextLine()].filter((part) => Boolean(part)).join(" · ")}
          </Text>
        </If>
      </BaseButton>
      <SwitchControl
        checked={props.routine.enabled}
        disabled={props.busy}
        accessibilityLabel={t("tasks.enableName", { name: props.routine.name })}
        onChange={props.onToggle}
      />
      <If
        when={!props.compact}
        else={
          <IconButton
            icon="play"
            size="sm"
            loading={props.busy}
            accessibilityLabel={t("tasks.runName", { name: props.routine.name })}
            onPress={props.onRun}
          />
        }
      >
        <Button
          size="sm"
          variant="secondary"
          icon="play"
          label={t("tasks.runNow")}
          loading={props.busy}
          accessibilityLabel={t("tasks.runName", { name: props.routine.name })}
          onPress={props.onRun}
        />
      </If>
      <OchiMenu
        align="end"
        trigger={<IconButton icon="more-horizontal" size="sm" accessibilityLabel={t("projects.options")} />}
        entries={entries()}
      />
    </View>
  );
}
