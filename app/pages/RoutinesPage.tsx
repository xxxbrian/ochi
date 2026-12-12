import { Scroll, Text, View, effect, platform, safeArea, signal, untracked, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { mainAssistantId, preferences, transport } from "../lib/state";
import { Button, ConfirmDialog, Icon, IconButton, SkeletonRow, StatusPill, SwitchControl } from "../ui";
import {
  getRoutineRun,
  listRoutines,
  routineRunExpired,
  type RoutineDto,
  type RoutineRunDto,
  type RoutineRunSnapshot,
} from "./bots/api";
import type { ModelDto } from "./settings/api";
import type { Page } from "../lib/transport";
import {
  ErrorLine,
  createLoader,
  formatDateTime,
  isCompactWidth,
  runStatusLabel,
  runStatusTone,
  watchRequest,
} from "./bots/kit";
import {
  RoutineEditorDialog,
  RoutineHistory,
  createRoutineActions,
  scheduleSummary,
} from "./bots/RoutineParts";
import { RoutineResult } from "./RoutineResult";
import type { AppRoute, PageComponentProps } from "./routeTypes";

export type RoutinesRoute = Extract<AppRoute, { page: "routines" }>;
const FILTERS = ["all", "enabled", "disabled"] as const;
const native = platform.os === "ios" || platform.os === "android";

/** Scheduled Tasks belongs to the account's main assistant. Bot routines are managed in their panels. */
export function RoutinesPage(props: PageComponentProps<RoutinesRoute>) {
  const routines = createLoader(async (abort) => {
    const owner = mainAssistantId();
    return owner ? listRoutines(abort, owner) : [];
  });
  const models = createLoader(async (abort) => {
    const items = await transport.getList<ModelDto>("/api/v1/models", abort);
    return items.filter((model) => model.kind === "chat" || !model.kind);
  });
  let owner = mainAssistantId();
  effect(() => {
    const next = mainAssistantId();
    if (owner === next) return;
    owner = next;
    untracked(() => {
      routines.set(null);
      void routines.reload();
    });
  });

  const filter = signal<(typeof FILTERS)[number]>("all");
  const editor = signal<{ routine: RoutineDto | null } | null>(null);
  const toDelete = signal<RoutineDto | null>(null);

  const list = () => (routines.data() ?? []).filter((routine) => routine.assistant_id === mainAssistantId());
  const enabled = () => list().filter((routine) => routine.enabled).length;
  const visible = () =>
    list().filter((routine) => filter() === "all" || routine.enabled === (filter() === "enabled"));
  const selected = () => list().find((routine) => routine.id === props.route.routineId) ?? null;
  const compact = () => native || windowSize().width < 1000;
  const showingResult = () => props.route.runId ?? null;
  const back = () => {
    if (native) props.onToggleSidebar();
    else if (showingResult())
      props.onNavigate({ page: "routines", routineId: props.route.routineId }, { replace: true });
    else props.onNavigate({ page: "routines" });
  };
  const create = () => editor.set({ routine: null });
  const count = (value: (typeof FILTERS)[number]) =>
    value === "all" ? list().length : value === "enabled" ? enabled() : list().length - enabled();
  const replace = (routine: RoutineDto) =>
    routines.set(list().map((item) => (item.id === routine.id ? routine : item)));
  const actions = createRoutineActions({
    replace,
    remove: (id) => routines.set(list().filter((item) => item.id !== id)),
  });

  const openTask = (routine: RoutineDto) => props.onNavigate({ page: "routines", routineId: routine.id });
  const openRun = (routine: RoutineDto, runId: string) =>
    props.onNavigate({ page: "routines", routineId: routine.id, runId });
  const run = async (routine: RoutineDto) => {
    const outcome = await actions.run(routine);
    if (!outcome) return;
    props.onRefreshSidebarData();
    if (outcome.run) openRun(routine, outcome.run.run_id);
  };
  const remove = async () => {
    const target = toDelete();
    if (!target || !(await actions.remove(target))) return;
    toDelete.set(null);
    props.onRefreshSidebarData();
    back();
  };
  const upsert = (saved: RoutineDto) => {
    if (list().some((item) => item.id === saved.id)) replace(saved);
    else routines.set([saved, ...list()]);
    props.onRefreshSidebarData();
  };

  const toggle = (routine: RoutineDto) => (
    <SwitchControl
      checked={routine.enabled}
      disabled={actions.busy().has(routine.id)}
      accessibilityLabel={t("tasks.enableName", { name: routine.name })}
      onChange={(next) => void actions.toggle(routine, next)}
    />
  );
  const taskTiming = (routine: RoutineDto) =>
    routine.enabled
      ? routine.next_run_at
        ? t("tasks.schedule.nextAt", {
            time: formatDateTime(
              routine.next_run_at,
              "timezone" in routine.schedule ? routine.schedule.timezone : undefined,
            ),
          })
        : ""
      : t("tasks.disabled");
  const taskModelName = (routine: RoutineDto): string | null => {
    const available = models.data() ?? [];
    if (routine.model_id) {
      return available.find((model) => model.id === routine.model_id)?.name ?? null;
    }
    const preferredId = preferences().account?.preferred_model_id;
    const resolved =
      (preferredId ? available.find((model) => model.id === preferredId) : undefined) ??
      available.find((model) => model.is_default) ??
      available[0];
    return resolved?.name ?? null;
  };
  const executionCountLabel = (count: number) =>
    count === 1
      ? t("tasks.executionCount.one", { count })
      : t("tasks.executionCount.other", { count });
  const taskActions = (routine: RoutineDto) => (
    <View class="flex-row items-center gap-1">
      <IconButton
        icon="play"
        size="sm"
        disabled={actions.busy().has(routine.id)}
        accessibilityLabel={t("tasks.runName", { name: routine.name })}
        onPress={() => void run(routine)}
      />
      <IconButton
        icon="edit"
        size="sm"
        disabled={actions.busy().has(routine.id)}
        accessibilityLabel={t("tasks.editName", { name: routine.name })}
        onPress={() => editor.set({ routine })}
      />
    </View>
  );

  return (
    <View class="flex-1 bg-background">
      <View
        class={`flex-row items-center gap-2 px-3 ${native ? "" : "border-b border-border"}`}
        style={{ paddingTop: safeArea().top, height: safeArea().top + (native ? 52 : 48) }}
      >
        <If
          when={props.route.routineId}
          else={
            <If when={native || isCompactWidth()}>
              <IconButton
                icon={native ? "chevron-left" : "menu"}
                accessibilityLabel={t(native ? "common.back" : "chat.openSidebar")}
                onPress={props.onToggleSidebar}
              />
            </If>
          }
        >
          <IconButton icon="arrow-left" accessibilityLabel={t("tasks.back")} onPress={back} />
        </If>
        <Text class="flex-1 text-[14px] font-semibold text-foreground truncate">
          {t(showingResult() ? "tasks.result" : native && selected() ? "tasks.task" : "tasks.title")}
        </Text>
        <If when={(!native || !props.route.routineId) && mainAssistantId()}>
          <If
            when={native}
            else={
              <Button size="sm" variant="secondary" icon="plus" label={t("tasks.create")} onPress={create} />
            }
          >
            <IconButton icon="plus" accessibilityLabel={t("tasks.create")} onPress={create} />
          </If>
        </If>
        <If when={native && !showingResult() ? selected() : null}>
          {(routine) => (
            <IconButton
              icon="edit"
              accessibilityLabel={t("tasks.edit")}
              onPress={() => editor.set({ routine: routine() })}
            />
          )}
        </If>
      </View>
      <Scroll
        class="flex-1"
        refreshing={native && routines.data() !== null && routines.loading()}
        onRefresh={
          native
            ? () => {
                if (actions.busy().size === 0) void routines.reload();
              }
            : undefined
        }
        contentClass={`w-full max-w-[1100px] self-center ${native ? "px-4 pt-1" : "px-4 pt-5"}`}
        style={{ paddingBottom: safeArea().bottom + 24 }}
      >
        <ErrorLine text={routines.error()} />
        <If when={!props.route.routineId && (native || routines.data() !== null)}>
          <View class="flex-row flex-wrap items-center gap-1 pb-3" accessibilityLabel={t("tasks.filter")}>
            <Each of={FILTERS} key={(value) => value}>
              {(value) => (
                <BaseButton
                  selected={filter() === value()}
                  class={`min-h-[32px] flex-row items-center gap-1.5 rounded-(--radius-pill) px-3 hover:bg-hover ${filter() === value() ? "bg-active" : ""}`}
                  onPress={() => filter.set(value())}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {value() === "all"
                      ? t("common.all")
                      : t(value() === "enabled" ? "tasks.enabled" : "tasks.disabled")}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground">{count(value())}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
        <If
          when={routines.data() !== null}
          else={
            <If when={routines.loading()}>
              <View class="gap-3">
                <SkeletonRow lines={2} />
                <SkeletonRow lines={2} />
                <SkeletonRow lines={2} />
                <SkeletonRow lines={2} />
                <SkeletonRow lines={2} />
              </View>
            </If>
          }
        >
          <If
            when={selected()}
            else={
              <If when={!props.route.routineId}>
                <If
                  when={visible().length > 0}
                  else={
                    <View class="min-h-[96px] items-center justify-center gap-2 py-5">
                      <Icon name="calendar" size={23} tone="muted" />
                      <Text class="text-[13px] text-muted-foreground">
                        {t(list().length ? "tasks.emptyFiltered" : "tasks.empty")}
                      </Text>
                    </View>
                  }
                >
                  <If when={!compact()}>
                    <View class="flex-row gap-4 border-b border-border px-1 pb-2">
                      <Text class="flex-1 text-xs text-muted-foreground">{t("tasks.task")}</Text>
                      <Text class="w-[166px] text-xs text-muted-foreground">{t("tasks.schedule.title")}</Text>
                      <Text class="w-[118px] text-xs text-muted-foreground">{t("tasks.latestRun")}</Text>
                      <View class="w-[64px]" />
                      <Text class="w-[44px] text-xs text-muted-foreground">{t("tasks.enableLabel")}</Text>
                    </View>
                  </If>
                  <Each of={visible()} key={(routine) => routine.id}>
                    {(routine) => {
                      const title = () => (
                        <BaseButton
                          class="flex-1 min-w-0 gap-0.5 py-1 hover:bg-hover"
                          accessibilityLabel={t("tasks.schedule.viewNamed", { name: routine().name })}
                          onPress={() => openTask(routine())}
                        >
                          <Text class="text-[15px] font-medium text-foreground truncate">
                            {routine().name}
                          </Text>
                          <Text class="text-xs text-muted-foreground truncate">{routine().prompt}</Text>
                        </BaseButton>
                      );
                      const timing = () => (
                        <Text class="text-xs text-muted-foreground truncate">
                          {[scheduleSummary(routine().schedule), taskTiming(routine())]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      );
                      const latest = () => (
                        <LatestTaskRun routine={routine()} onOpen={(id) => openRun(routine(), id)} />
                      );
                      return (
                        <View class="border-b border-border px-1 py-3">
                          <If
                            when={compact()}
                            else={
                              <View class="flex-row items-center gap-4">
                                {title()}
                                <View class="w-[166px] gap-0.5">
                                  <Text class="text-[13px] text-foreground truncate">
                                    {scheduleSummary(routine().schedule)}
                                  </Text>
                                  <Text class="text-xs text-muted-foreground truncate">
                                    {taskTiming(routine())}
                                  </Text>
                                </View>
                                <View class="w-[118px]">{latest()}</View>
                                <View class="w-[64px]">{taskActions(routine())}</View>
                                <View class="w-[44px] items-center">{toggle(routine())}</View>
                              </View>
                            }
                          >
                            <View class="gap-1">
                              <View class="flex-row items-center gap-2">
                                {title()}
                                {toggle(routine())}
                              </View>
                              {timing()}
                              <View class="flex-row justify-between items-center gap-2">
                                {latest()}
                                {taskActions(routine())}
                              </View>
                            </View>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </If>
            }
          >
            {(routine) => (
              <If
                when={showingResult()}
                else={
                  <View class="gap-4 py-2">
                    <View class="flex-row flex-wrap items-start gap-3">
                      <View class="flex-1 min-w-[140px] gap-2">
                        <Text class="text-xl font-semibold text-foreground">{routine().name}</Text>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Icon name="clock" size={15} tone="muted" />
                          <Text class="text-xs text-muted-foreground">
                            {scheduleSummary(routine().schedule)}
                          </Text>
                          <If when={"timezone" in routine().schedule}>
                            <Text class="text-xs text-subtle">
                              {(routine().schedule as { timezone?: string }).timezone}
                            </Text>
                          </If>
                        </View>
                      </View>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Text class="text-xs text-muted-foreground">
                          {t(routine().enabled ? "tasks.enabled" : "tasks.disabled")}
                        </Text>
                        {toggle(routine())}
                        <Button
                          size="sm"
                          variant="secondary"
                          icon="play"
                          label={t("tasks.run")}
                          accessibilityLabel={t("tasks.runName", { name: routine().name })}
                          loading={actions.busy().has(routine().id)}
                          onPress={() => void run(routine())}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon="edit"
                          label={t("common.edit")}
                          onPress={() => editor.set({ routine: routine() })}
                        />
                        <IconButton
                          icon="trash"
                          accessibilityLabel={t("tasks.delete")}
                          onPress={() => toDelete.set(routine())}
                        />
                      </View>
                    </View>
                    <Text class="rounded-(--radius-panel) border border-border bg-raised p-4 text-[14px] text-foreground">
                      {routine().prompt}
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-3">
                      <Text class="text-xs text-muted-foreground">
                        {t(
                          routine().thread_id || routine().delivery_mode === "in_chat"
                            ? "tasks.continuous"
                            : "tasks.isolated",
                        )}
                      </Text>
                      <If when={taskModelName(routine())}>
                        {(name) => <Text class="text-xs text-muted-foreground">{name()}</Text>}
                      </If>
                      <If when={routine().enabled && routine().next_run_at}>
                        <Text class="text-xs text-muted-foreground">{taskTiming(routine())}</Text>
                      </If>
                    </View>
                    <View class="flex-row items-baseline gap-2">
                      <Text class="text-[14px] font-medium text-foreground">{t("tasks.history")}</Text>
                      <If when={typeof routine().execution_count === "number"}>
                        <Text class="text-xs text-muted-foreground">
                          {executionCountLabel(routine().execution_count!)}
                        </Text>
                      </If>
                    </View>
                    <RoutineHistory
                      routine={routine()}
                      refreshKey={routine().last_run_id}
                      onOpenRun={(run: RoutineRunDto) => openRun(routine(), run.run_id)}
                    />
                  </View>
                }
              >
                {(execution) => (
                  <RoutineResult
                    routine={routine()}
                    runId={execution()}
                    onOpenThread={(threadId) => props.onNavigate({ page: "chat", threadId })}
                  />
                )}
              </If>
            )}
          </If>
        </If>
      </Scroll>

      <RoutineEditorDialog
        open={editor() !== null}
        routine={editor()?.routine ?? null}
        assistants={[]}
        assistantId={mainAssistantId()}
        scheduledTask
        onClose={() => editor.set(null)}
        onSaved={upsert}
      />
      <ConfirmDialog
        open={toDelete() !== null}
        title={t("tasks.deleteConfirm")}
        description={toDelete()?.name}
        confirmLabel={t("common.delete")}
        destructive
        loading={actions.busy().has(toDelete()?.id ?? "")}
        onClose={() => toDelete.set(null)}
        onConfirm={() => void remove()}
      />
    </View>
  );
}

function LatestTaskRun(props: { routine: RoutineDto; onOpen: (runId: string) => void }) {
  const run = signal<RoutineRunSnapshot | null>(null);
  watchRequest(
    () => props.routine.last_run_id,
    async (id, abort) => {
      run.set(null);
      if (!id) return;
      try {
        const latest = await getRoutineRun(id, abort);
        if (!abort.aborted) run.set(latest);
      } catch {
        // The list can still open the run by its persisted ID.
      }
    },
  );
  return (
    <If
      when={props.routine.last_run_id}
      else={<Text class="text-xs text-muted-foreground">{t("tasks.notRun")}</Text>}
    >
      {(id) => (
        <BaseButton
          class="gap-0.5 min-w-0"
          accessibilityLabel={t("tasks.viewLatest", { name: props.routine.name })}
          onPress={() => props.onOpen(id())}
        >
          <If when={run()}>
            {(snapshot) => (
              <StatusPill
                label={runStatusLabel(
                  snapshot().phase.outcome ?? snapshot().phase.phase,
                  routineRunExpired(snapshot()),
                )}
                tone={runStatusTone(
                  snapshot().phase.outcome ?? snapshot().phase.phase,
                  routineRunExpired(snapshot()),
                )}
              />
            )}
          </If>
          <Text class="text-xs text-muted-foreground truncate">
            {formatDateTime(props.routine.last_run_at)}
          </Text>
        </BaseButton>
      )}
    </If>
  );
}
