import { errorForDisplay, errorText, localizedError, type DisplayError } from "../lib/errors";
import { t, useI18n, getLocale, weekdayNames } from "../lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
  type NativeScrollEvent,
  type ScrollViewInstance,
} from "react-native";
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import {
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Clock3,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
} from "lucide-react-native";
import { router, useIsFocused } from "expo-router";
import { api, isActiveStatus, userFacingRunError } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import type { Schedule, ScheduleExecution } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { useRunStream } from "../hooks/useRunStream";
import {
  ActionIcon,
  AppText,
  Button,
  PageHeader,
  SectionTitle,
  screenStyles,
  usePageContentStyle,
} from "../components/ScreenChrome";
import { EmptyState, ErrorBanner, LoadingDots, SkelRows, bezier, uiFont } from "../ui/Primitives";
import { TaskEditor } from "../components/TaskEditor";
import { Activity } from "../components/Activity";
import { ArtifactCards } from "../components/Artifacts";
import { WaitingCard } from "../components/ChatMessages";
import { ArtifactMarkdown } from "../components/ArtifactMarkdown";

const POLL_MS = 10_000;
const LIVE_POLL_MS = 3_000;
const tabular = ["tabular-nums" as const];

function timing(task: Schedule) {
  if (task.recurrence === "once")
    return task.once_at ? taskDate(task.once_at, task.timezone) : t("schedule.once");
  if (task.recurrence === "daily") return t("schedule.dailyAt", { time: task.time_of_day ?? "09:00" });
  if (task.recurrence === "weekly")
    return t("schedule.weeklyAt", { days: (task.weekdays ?? []).map((day) => weekdayNames()[day - 1]).join(getLocale() === "en" ? ", " : "、"), time: task.time_of_day ?? "09:00" });
  return t("schedule.everyMinutes", { count: task.interval_minutes ?? 0 });
}
function taskDate(value?: string, timezone?: string) {
  if (!value) return "";
  const date = new Date(value);
  const year = new Intl.DateTimeFormat("en", {
    timeZone: timezone,
    year: "numeric",
  });
  return date.toLocaleString(getLocale(), {
    timeZone: timezone,
    year: year.format(date) !== year.format(new Date()) ? "numeric" : undefined,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
function statusText(status?: string) {
  return (
    (
      {
        completed: t("status.completed"),
        failed: t("common.failed"),
        running: t("status.running"),
        queued: t("status.queued"),
        waiting_user: t("status.waitingReply"),
        waiting_resource: t("status.waitingResource"),
        cancelling: t("status.stopping"),
        skipped: t("status.skipped"),
        cancelled: t("status.stopped"),
        interrupted: t("status.interrupted"),
      } as Record<string, string>
    )[status ?? ""] ?? t("schedule.notRun")
  );
}
function isLive(status?: string) {
  return status === "running" || status === "queued" || status === "cancelling" || Boolean(status?.startsWith("waiting_"));
}
/** "42s", "3m 05s", "1h 12m" — unit letters are universal across the three locales. */
function duration(start?: string, end?: string) {
  if (!start || !end) return "";
  const seconds = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Counts in-flight mutations so a poll that started before (or during) one never overwrites its optimistic result. */
function useMutationGuard() {
  const state = useRef({ active: 0, epoch: 0 });
  const run = useCallback(async <T,>(work: () => Promise<T>) => {
    state.current.active += 1;
    state.current.epoch += 1;
    try {
      return await work();
    } finally {
      state.current.active -= 1;
      state.current.epoch += 1;
    }
  }, []);
  return { state, run };
}

function useAppActive() {
  const [active, setActive] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => setActive(next === "active"));
    return () => subscription.remove();
  }, []);
  return active;
}

/** Polls while the screen is focused and the app is foregrounded; stale or mutation-overlapped responses are dropped. */
function useGuardedPoll<T>(
  guard: ReturnType<typeof useMutationGuard>["state"],
  fetcher: () => Promise<T>,
  apply: (value: T) => void,
  interval: number,
) {
  const focused = useIsFocused();
  const foreground = useAppActive();
  const latest = useRef({ fetcher, apply });
  latest.current = { fetcher, apply };
  useEffect(() => {
    if (!focused || !foreground) return;
    let alive = true;
    let flying = false;
    const timer = setInterval(() => {
      if (flying || guard.current.active) return;
      flying = true;
      const epoch = guard.current.epoch;
      void latest.current
        .fetcher()
        .then((value) => {
          if (alive && !guard.current.active && guard.current.epoch === epoch) latest.current.apply(value);
        })
        .catch(() => undefined)
        .finally(() => { flying = false; });
    }, interval);
    return () => { alive = false; clearInterval(timer); };
  }, [focused, foreground, guard, interval]);
}

function ErrorStrip({ error, retry }: { error: DisplayError; retry?: () => void }) {
  useI18n();
  const contentStyle = usePageContentStyle();
  if (!error) return null;
  return (
    <View style={[contentStyle, { paddingTop: 0, paddingBottom: 0, gap: 0 }]}>
      <ErrorBanner message={errorText(error)} onRetry={retry} retryLabel={t("common.retry")} />
    </View>
  );
}

/** A status dot that breathes while a run is live and stays still under reduced motion. */
function StatusDot({ status, size = 7 }: { status?: string; size?: number }) {
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const reduced = useReducedMotion();
  const live = isLive(status);
  const pulse = useSharedValue(0);
  useEffect(() => {
    if (!live || reduced) { cancelAnimation(pulse); pulse.value = 0; return; }
    pulse.value = withRepeat(withTiming(1, { duration: 800, easing: bezier(theme.motion.easeInOut) }), -1, true);
    return () => cancelAnimation(pulse);
  }, [live, pulse, reduced, theme.motion.easeInOut]);
  const motion = useAnimatedStyle(() => ({ opacity: 1 - 0.55 * pulse.value, transform: [{ scale: 1 + 0.3 * pulse.value }] }));
  const color = status === "failed" ? c.danger : status === "completed" ? c.success : live ? c.accent : c.subtle;
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[{ width: size, height: size, borderRadius: theme.radius.pill, backgroundColor: color }, motion]}
    />
  );
}

export function TasksScreen() {
  useI18n();
  const { invalidateVersion, invalidateLists } = useApp();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const contentStyle = usePageContentStyle({ horizontal: theme.space["5"], top: 0, bottom: 30, gap: 0 });
  const guard = useMutationGuard();
  const [items, setItems] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<DisplayError>("");
  const loadSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++loadSeq.current;
    const epoch = guard.state.current.epoch;
    setLoading(true);
    void api
      .schedules()
      .then((value) => {
        if (seq !== loadSeq.current || guard.state.current.active || guard.state.current.epoch !== epoch) return;
        setItems(value);
        setError("");
      })
      .catch((reason) => {
        if (seq === loadSeq.current) setError(errorForDisplay(reason, "error.load"));
      })
      .finally(() => {
        if (seq === loadSeq.current) setLoading(false);
      });
  }, [guard.state]);
  useEffect(refresh, [refresh, invalidateVersion]);
  useGuardedPoll(guard.state, api.schedules, setItems, POLL_MS);
  async function toggle(task: Schedule, enabled: boolean) {
    void haptics.select();
    setBusy(task.id);
    setItems((current) => current.map((item) => (item.id === task.id ? { ...item, enabled } : item)));
    try {
      const value = await guard.run(() => api.saveSchedule({ id: task.id, enabled }));
      setItems((current) => current.map((item) => (item.id === value.id ? value : item)));
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === task.id ? { ...item, enabled: task.enabled } : item)));
      setError(errorForDisplay(reason, "error.action"));
      void haptics.error();
    } finally {
      setBusy(null);
    }
  }
  async function run(task: Schedule) {
    void haptics.confirm();
    setBusy(task.id);
    try {
      const record = await guard.run(async () => {
        const snapshot = await api.runSchedule(task.id);
        invalidateLists();
        const executions = await api.scheduleExecutions(task.id);
        return executions.find((item) => item.run_id === snapshot.run_id);
      });
      router.push(record ? `/tasks/${task.id}/runs/${record.id}` : `/tasks/${task.id}`);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.runTask"));
      void haptics.error();
    } finally {
      setBusy(null);
    }
  }
  const counts = {
    all: items.length,
    enabled: items.filter((item) => item.enabled).length,
    disabled: items.filter((item) => !item.enabled).length,
  };
  const visible = items.filter((item) => filter === "all" || (filter === "enabled") === item.enabled);
  return (
    <View style={[screenStyles.fill, { backgroundColor: c.canvas }]}>
      <PageHeader
        title={t("schedule.title")}
        right={<ActionIcon icon={Plus} label={t("schedule.create")} onPress={() => setEditing("new")} />}
      />
      <View style={[contentStyle, styles.filters, { paddingTop: theme.space["1"], paddingBottom: theme.space["2"], gap: theme.space["1"] + 1 }]}>
        {(
          [
            { value: "all", title: t("common.all") },
            { value: "enabled", title: t("common.enabled") },
            { value: "disabled", title: t("common.disabled") },
          ] as const
        ).map((item) => {
          const selected = filter === item.value;
          return (
            <Pressable
              key={item.value}
              accessibilityRole="button"
              accessibilityLabel={`${item.title} ${counts[item.value]}`}
              accessibilityState={{ selected }}
              onPress={() => { if (!selected) void haptics.select(); setFilter(item.value); }}
              style={[
                styles.filter,
                {
                  borderRadius: theme.radius.pill,
                  paddingHorizontal: theme.space["3"],
                  gap: theme.space["1"] + 1,
                  backgroundColor: selected ? c.hover : "transparent",
                },
              ]}
            >
              <AppText size={theme.scaledType.sm} muted={!selected} weight="medium" style={{ fontFamily: uiFont(theme, "medium") }}>
                {item.title}
              </AppText>
              <AppText size={theme.scaledType.xs} muted style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
                {counts[item.value]}
              </AppText>
            </Pressable>
          );
        })}
      </View>
      <ErrorStrip error={error} retry={refresh} />
      {loading && !items.length ? (
        <SkelRows count={5} style={contentStyle} />
      ) : (
        <FlatList
          data={visible}
          keyExtractor={(item) => item.id}
          refreshing={loading}
          onRefresh={refresh}
          contentContainerStyle={contentStyle}
          renderItem={({ item }) => (
            <View style={[styles.taskRow, { borderBottomColor: c.line, paddingVertical: theme.space["3"], gap: theme.space["1"] }]}>
              <View style={[styles.taskTop, { gap: theme.space["2"] }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={item.name}
                  onPress={() => router.push(`/tasks/${item.id}`)}
                  style={{ flex: 1, paddingVertical: theme.space["1"], gap: 2 }}
                >
                  <AppText size={theme.scaledType.ui + 2} weight="medium" numberOfLines={1} style={{ fontFamily: uiFont(theme, "medium") }}>
                    {item.name}
                  </AppText>
                  <AppText muted size={theme.scaledType.sm} numberOfLines={1} style={{ fontFamily: uiFont(theme) }}>
                    {item.prompt}
                  </AppText>
                </Pressable>
                <Switch
                  accessibilityLabel={t("schedule.enableNamed", { name: item.name })}
                  value={item.enabled}
                  disabled={busy === item.id}
                  onValueChange={(enabled) => void toggle(item, enabled)}
                  trackColor={{ false: c.lineStrong, true: c.accent }}
                  ios_backgroundColor={c.lineStrong}
                  thumbColor={item.enabled ? c.accentInk : c.raised}
                />
              </View>
              <AppText muted size={theme.scaledType.xs} numberOfLines={1} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
                {timing(item)}
                {" · "}
                {item.enabled && item.next_run_at
                  ? `${t("schedule.next")}${taskDate(item.next_run_at, item.timezone)}`
                  : t("common.disabled")}
              </AppText>
              <View style={[styles.taskBottom, { gap: theme.space["1"] }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${item.name}: ${item.last_run_at || item.last_status ? `${statusText(item.last_status)}${item.last_run_at ? ` · ${taskDate(item.last_run_at, item.timezone)}` : ""}` : t("schedule.notRun")}`}
                  onPress={() => router.push(`/tasks/${item.id}`)}
                  style={[styles.result, { gap: theme.space["2"] }]}
                >
                  <StatusDot status={item.last_run_at || isLive(item.last_status) ? item.last_status : undefined} />
                  <AppText
                    size={theme.scaledType.xs}
                    numberOfLines={1}
                    style={{
                      flexShrink: 1,
                      fontFamily: uiFont(theme),
                      fontVariant: tabular,
                      color: item.last_status === "failed" ? c.danger : c.muted,
                    }}
                  >
                    {item.last_run_at || item.last_status
                      ? `${statusText(item.last_status)}${item.last_run_at ? ` · ${taskDate(item.last_run_at, item.timezone)}` : ""}`
                      : t("schedule.notRun")}
                  </AppText>
                </Pressable>
                {busy === item.id ? (
                  <View accessibilityLabel={t("tasks.starting")} accessibilityState={{ busy: true }} style={styles.pending}>
                    <LoadingDots />
                  </View>
                ) : (
                  <ActionIcon
                    icon={Play}
                    size={17}
                    label={t("schedule.runNamed", { name: item.name })}
                    onPress={() => void run(item)}
                    style={styles.rowAction}
                  />
                )}
                <ActionIcon
                  icon={Pencil}
                  size={17}
                  label={t("schedule.editNamed", { name: item.name })}
                  onPress={() => setEditing(item)}
                  style={styles.rowAction}
                />
                <View accessibilityElementsHidden importantForAccessibility="no" style={styles.rowChevron}>
                  <ChevronRight size={17} color={c.subtle} />
                </View>
              </View>
            </View>
          )}
          ListEmptyComponent={error ? undefined : <EmptyState icon={CalendarClock} title={t("schedule.none")} />}
        />
      )}
      <TaskEditor
        visible={Boolean(editing)}
        task={editing && editing !== "new" ? editing : undefined}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          invalidateLists();
          refresh();
        }}
      />
    </View>
  );
}

export function TaskScreen({ taskId }: { taskId: string }) {
  useI18n();
  const { invalidateLists, invalidateVersion } = useApp();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const contentStyle = usePageContentStyle();
  const guard = useMutationGuard();
  const [task, setTask] = useState<Schedule | null>(null);
  const [executions, setExecutions] = useState<ScheduleExecution[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const ready = task?.id === taskId;
  const loadSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++loadSeq.current;
    const epoch = guard.state.current.epoch;
    setLoading(true);
    void Promise.all([api.schedule(taskId), api.scheduleExecutions(taskId)])
      .then(([value, records]) => {
        if (seq !== loadSeq.current || guard.state.current.active || guard.state.current.epoch !== epoch) return;
        setTask(value);
        setExecutions(records);
        setError("");
      })
      .catch((reason) => {
        if (seq === loadSeq.current) setError(errorForDisplay(reason, "error.load"));
      })
      .finally(() => {
        if (seq === loadSeq.current) setLoading(false);
      });
  }, [guard.state, taskId]);
  useEffect(refresh, [refresh, invalidateVersion]);
  const hasLive = executions.some((item) => isLive(item.status));
  useGuardedPoll(
    guard.state,
    () => Promise.all([api.schedule(taskId), api.scheduleExecutions(taskId)]),
    ([value, records]) => { setTask(value); setExecutions(records); },
    hasLive ? LIVE_POLL_MS : POLL_MS,
  );
  async function execute() {
    if (busy) return;
    void haptics.confirm();
    setBusy(true);
    try {
      const record = await guard.run(async () => {
        const snapshot = await api.runSchedule(taskId);
        invalidateLists();
        const records = await api.scheduleExecutions(taskId);
        setExecutions(records);
        return records.find((item) => item.run_id === snapshot.run_id);
      });
      if (record) router.push(`/tasks/${taskId}/runs/${record.id}`);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.runTask"));
      void haptics.error();
    } finally {
      setBusy(false);
    }
  }
  async function setEnabled(current: Schedule, enabled: boolean) {
    void haptics.select();
    setTask({ ...current, enabled });
    try {
      setTask(await guard.run(() => api.saveSchedule({ id: current.id, enabled })));
    } catch (reason) {
      setTask(current);
      setError(errorForDisplay(reason, "error.action"));
      void haptics.error();
    }
  }
  function remove() {
    void haptics.warning();
    Alert.alert(t("schedule.deleteConfirm"), task?.name, [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () =>
          void api
            .deleteSchedule(taskId)
            .then(() => {
              invalidateLists();
              router.replace("/tasks");
            })
            .catch((reason) => setError(errorForDisplay(reason, "error.delete"))),
      },
    ]);
  }
  return (
    <View style={[screenStyles.fill, { backgroundColor: c.canvas }]}>
      <PageHeader
        title={t("schedule.task")}
        right={<ActionIcon icon={Pencil} label={t("schedule.edit")} disabled={!task} onPress={() => setEditing(true)} />}
      />
      <ErrorStrip error={error} retry={refresh} />
      {loading && !ready ? (
        <SkelRows count={3} style={contentStyle} />
      ) : (
        task && (
          <ScrollView contentContainerStyle={contentStyle}>
            <View style={[styles.detailHeading, { gap: theme.space["3"] }]}>
              <AppText size={theme.scaledType.prose + 6} weight="semibold" style={{ flex: 1, fontFamily: uiFont(theme, "semibold") }}>
                {task.name}
              </AppText>
              <Switch
                value={task.enabled}
                accessibilityLabel={t("schedule.enableTask")}
                onValueChange={(enabled) => void setEnabled(task, enabled)}
                trackColor={{ false: c.lineStrong, true: c.accent }}
                ios_backgroundColor={c.lineStrong}
                thumbColor={task.enabled ? c.accentInk : c.raised}
              />
            </View>
            <View style={[styles.badges, { gap: theme.space["2"] }]}>
              <View style={[styles.badge, { backgroundColor: c.sunken, borderRadius: theme.radius.pill, paddingHorizontal: theme.space["3"] }]}>
                <AppText size={theme.scaledType.xs} muted style={{ fontFamily: uiFont(theme, "medium") }}>
                  {task.context_mode === "session" ? t("tasks.continuous") : t("tasks.isolated")}
                </AppText>
              </View>
              <AppText muted size={theme.scaledType.xs} style={{ fontFamily: uiFont(theme), fontVariant: tabular, flexShrink: 1 }}>
                {timing(task)} · {task.timezone}
              </AppText>
            </View>
            <View style={[styles.promptCard, { backgroundColor: c.sunken, borderRadius: theme.radius.lg, padding: theme.space["3"] }]}>
              <AppText size={theme.scaledType.ui + 1} style={{ color: c.ink2, fontFamily: uiFont(theme) }}>{task.prompt}</AppText>
            </View>
            <View style={[styles.detailActions, { gap: theme.space["3"] }]}>
              <Button disabled={busy} onPress={() => void execute()} style={{ flex: 1 }}>
                {busy ? (
                  <View accessibilityLabel={t("tasks.starting")} accessibilityState={{ busy: true }} style={styles.runBusy}>
                    <AppText weight="medium" size={theme.scaledType.ui + 2} style={{ color: c.canvas, fontFamily: uiFont(theme, "medium") }}>
                      {t("tasks.starting")}
                    </AppText>
                    <LoadingDots color={c.canvas} size={4} />
                  </View>
                ) : t("schedule.runNow")}
              </Button>
              <ActionIcon icon={Trash2} label={t("schedule.delete")} color={c.muted} onPress={remove} />
            </View>
            <AppText muted size={theme.scaledType.xs} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
              {task.enabled && task.next_run_at
                ? `${t("schedule.next")}${taskDate(task.next_run_at, task.timezone)}`
                : t("common.disabled")}
            </AppText>
            <SectionTitle
              right={
                <AppText muted size={theme.scaledType.xs} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
                  {t("schedule.runCount", { count: task.execution_count ?? executions.length })}
                </AppText>
              }
            >
              {t("schedule.history")}</SectionTitle>
            {executions.map((item) => (
              <ExecutionRow
                key={item.id}
                item={item}
                timezone={task.timezone}
                onPress={() => router.push(`/tasks/${taskId}/runs/${item.id}`)}
              />
            ))}
            {!executions.length && <EmptyState icon={Clock3} title={t("schedule.noHistory")} />}
          </ScrollView>
        )
      )}
      <TaskEditor
        visible={editing}
        task={task ?? undefined}
        onClose={() => setEditing(false)}
        onSaved={(value) => {
          setTask(value);
          setEditing(false);
          invalidateLists();
        }}
      />
    </View>
  );
}

function ExecutionRow({
  item,
  onPress,
  timezone,
}: {
  item: ScheduleExecution;
  onPress: () => void;
  timezone?: string;
}) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const elapsed = duration(item.started_at, item.finished_at);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${statusText(item.status)} ${taskDate(item.started_at, timezone)}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.execution,
        { borderBottomColor: c.line, paddingVertical: theme.space["3"], gap: theme.space["1"], backgroundColor: pressed ? c.hover : undefined, borderRadius: theme.radius.md },
      ]}
    >
      <View style={[styles.executionTop, { gap: theme.space["2"] }]}>
        <StatusDot status={item.status} />
        <AppText size={theme.scaledType.ui + 1} weight="medium" style={{ fontFamily: uiFont(theme, "medium") }}>
          {statusText(item.status)}
        </AppText>
        <AppText muted size={theme.scaledType.xs} style={{ flex: 1, textAlign: "right", fontFamily: uiFont(theme), fontVariant: tabular }}>
          {elapsed ? `${elapsed} · ` : ""}{taskDate(item.started_at, timezone)}
        </AppText>
        <ArrowUpRight size={15} color={c.muted} />
      </View>
      {item.error || item.output ? (
        <AppText
          size={theme.scaledType.sm}
          muted
          numberOfLines={2}
          style={[{ fontFamily: uiFont(theme) }, item.error ? { color: c.danger } : undefined]}
        >
          {item.error ? userFacingRunError(item.error, Boolean(item.artifacts?.length), item.error_code) : item.output}
        </AppText>
      ) : item.artifacts?.length ? (
        <AppText muted size={theme.scaledType.sm} style={{ fontFamily: uiFont(theme) }}>
          {t("file.count", { count: item.artifacts.length })}
        </AppText>
      ) : null}
    </Pressable>
  );
}

export function TaskExecutionScreen({
  taskId,
  executionId,
}: {
  taskId: string;
  executionId: string;
}) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const c = theme.colors;
  const contentStyle = usePageContentStyle();
  const [execution, setExecution] = useState<ScheduleExecution | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayError>("");
  const [stopping, setStopping] = useState(false);
  const transcript = useRef<ScrollViewInstance>(null);
  const answerOffset = useRef(0);
  const answerFrame = useRef<number | null>(null);
  const [readingTranscript, setReadingTranscript] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(0);
  const updateReadingPosition = useCallback((event: NativeScrollEvent) => {
    const bottom = event.contentSize.height - event.contentOffset.y - event.layoutMeasurement.height < 96;
    setReadingTranscript((previous) => previous === !bottom ? previous : !bottom);
  }, []);
  const viewAnswer = useCallback((offset: number) => {
    setReadingTranscript(false);
    if (answerFrame.current !== null) cancelAnimationFrame(answerFrame.current);
    answerFrame.current = requestAnimationFrame(() => {
      answerFrame.current = null;
      transcript.current?.scrollTo({ y: Math.max(0, answerOffset.current + offset - 8), animated: true });
    });
  }, []);
  useEffect(() => () => { if (answerFrame.current !== null) cancelAnimationFrame(answerFrame.current); }, []);
  const refresh = useCallback(() => {
    void api
      .scheduleExecution(taskId, executionId)
      .then(setExecution)
      .catch((reason) => setError(errorForDisplay(reason, "error.load")));
  }, [taskId, executionId]);
  const stream = useRunStream(refresh, () => setError(localizedError("error.signInAgain")));
  useEffect(() => {
    setLoading(true);
    void api
      .scheduleExecution(taskId, executionId)
      .then((record) => {
        setExecution(record);
        if (record.snapshot) stream.follow(record.snapshot);
        else if (record.run_id)
          void api
            .run(record.run_id)
            .then(stream.follow)
            .catch(() => undefined);
      })
      .catch((reason) => setError(errorForDisplay(reason, "error.load")))
      .finally(() => setLoading(false));
    return () => stream.clear();
  }, [taskId, executionId]);
  const snapshot = stream.snapshot ?? execution?.snapshot;
  async function stop() {
    if (!snapshot || stopping) return;
    void haptics.confirm();
    setStopping(true);
    try {
      stream.follow(await api.cancelRun(snapshot.run_id));
    } catch (reason) {
      setError(errorForDisplay(reason, "error.stop"));
    } finally {
      setStopping(false);
    }
  }
  return (
    <View style={[screenStyles.fill, { backgroundColor: c.canvas }]}>
      <PageHeader
        title={t("schedule.result")}
        right={
          snapshot && isActiveStatus(snapshot.status) ? (
            <ActionIcon
              icon={Square}
              label={t("schedule.stop")}
              disabled={stopping || snapshot.status === "cancelling"}
              onPress={() => void stop()}
            />
          ) : undefined
        }
      />
      <ErrorStrip error={error} retry={refresh} />
      {loading ? (
        <SkelRows count={4} variant="doc" style={contentStyle} />
      ) : (
        <ScrollView
          ref={transcript}
          contentContainerStyle={contentStyle}
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          onLayout={(event) => {
            const measuredHeight = event.nativeEvent.layout.height;
            setViewportHeight((previous) => previous === measuredHeight ? previous : measuredHeight);
          }}
          onScrollBeginDrag={() => setReadingTranscript(true)}
          onMomentumScrollBegin={() => setReadingTranscript(true)}
          onScroll={(event) => updateReadingPosition(event.nativeEvent)}
          onScrollEndDrag={(event) => updateReadingPosition(event.nativeEvent)}
          onMomentumScrollEnd={(event) => updateReadingPosition(event.nativeEvent)}
          scrollEventThrottle={64}
        >
          {execution?.session_id && (
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push(`/c/${execution.session_id}`)}
              style={[styles.executionTop, { gap: theme.space["2"], minHeight: 44 }]}
            >
              <AppText muted size={theme.scaledType.sm} style={{ fontFamily: uiFont(theme) }}>
                {t("chat.open")}</AppText>
              <ArrowUpRight size={15} color={c.muted} />
            </Pressable>
          )}
          {snapshot ? (
            <>
              <View onLayout={(event) => { answerOffset.current = event.nativeEvent.layout.y; }}>
                <Activity snapshot={snapshot} readingTranscript={readingTranscript} onViewAnswer={viewAnswer}
                  availableHeight={viewportHeight || undefined} />
              </View>
              <ArtifactCards files={snapshot.artifacts} />
              {snapshot.waiting_input && snapshot.status === "waiting_user" && (
                <WaitingCard
                  waiting={snapshot.waiting_input}
                  onResume={async (answer) => {
                    stream.follow(await api.resumeRun(snapshot.run_id, answer));
                  }}
                />
              )}
            </>
          ) : (
            <>
              <AppText muted size={theme.scaledType.sm} style={{ fontFamily: uiFont(theme), fontVariant: tabular }}>
                {statusText(execution?.status)} ·{" "}
                {taskDate(execution?.started_at)}
              </AppText>
              {execution?.output && (
                <ArtifactMarkdown content={execution.output} files={execution.artifacts} />
              )}
              <ArtifactCards files={execution?.artifacts} />
            </>
          )}
          {execution?.error ? (
            <ErrorBanner message={userFacingRunError(execution.error, Boolean(execution.artifacts?.length), execution.error_code)} />
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  filters: { flexDirection: "row" },
  filter: { minHeight: 40, flexDirection: "row", alignItems: "center" },
  taskRow: { borderBottomWidth: StyleSheet.hairlineWidth },
  taskTop: { flexDirection: "row", alignItems: "center" },
  taskBottom: { flexDirection: "row", alignItems: "center" },
  result: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: 44 },
  rowAction: { width: 44, height: 44 },
  rowChevron: { width: 24, height: 44, alignItems: "center", justifyContent: "center" },
  pending: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  detailHeading: { flexDirection: "row", alignItems: "center" },
  badges: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  badge: { minHeight: 24, alignItems: "center", justifyContent: "center" },
  promptCard: {},
  detailActions: { flexDirection: "row", alignItems: "center", paddingTop: 4 },
  runBusy: { flexDirection: "row", alignItems: "center", gap: 8 },
  execution: { borderBottomWidth: StyleSheet.hairlineWidth },
  executionTop: { flexDirection: "row", alignItems: "center" },
});
