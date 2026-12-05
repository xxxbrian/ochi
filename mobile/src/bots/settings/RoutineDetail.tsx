/*
 * Routine detail: Active + Run now, name, instruction, when to run, delivery, save, run history and delete.
 *
 * Layout adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0):
 * apps/mobile/app/routine.tsx and components/routines/routine-schedule-editor.tsx. See THIRD_PARTY_NOTICES.md.
 * Changes: Ochi schedule model (daily/weekly/interval/once), Ochi time wheel and date grid, run result sheet.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { Play, SlidersHorizontal, Trash2 } from "lucide-react-native";
import type { BotRoutine, Schedule, Snapshot } from "../../../../shared/contracts";
import { scheduleInstant, scheduleWallTime } from "../../../../shared/conversation/scheduling";
import { publicReply } from "../../../../shared/conversation/projection";
import { isLiveRunStatus } from "../../../../shared/conversation/events";
import { api, botsApi, userFacingRunError } from "../../lib/api";
import { getLocale, t, useI18n, weekdayNames } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { errorForDisplay, errorText, type DisplayError } from "../../lib/errors";
import { SkelRows, toast, useTokens } from "../../ui/Primitives";
import { IconButton } from "../../ui/IconButton";
import { Sheet } from "../../ui/Sheet";
import type { MenuItem } from "../../ui/AnchoredMenu";
import { AppText, Button, ErrorNotice } from "../../components/ScreenChrome";
import { ScheduleTimePicker } from "../../components/ScheduleTimePicker";
import { DateGrid } from "../../components/TaskEditor";
import { Activity, runLabel } from "../../components/Activity";
import { Markdown } from "../../components/Markdown";
import { ArtifactCards } from "../../components/Artifacts";
import { isWeekdays, wallClock } from "../format";
import { useBotDirectory } from "../data";
import { useApp } from "../../providers/AppProvider";
import { InsetCard, InsetRow, InsetSection, InsetSwitch, PillButton, Segmented, SelectChip, ToggleChip } from "./Inset";
import { PanelFrame, type PanelNav } from "./PanelFrame";

const LIVE_POLL_MS = 2500;

type Frequency = "daily" | "weekdays" | "days" | "interval" | "once";
const INTERVALS = [30, 60, 120, 180, 240, 360, 480, 720];
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function frequencyOf(schedule: Schedule): Frequency {
  if (schedule.recurrence === "weekly") return isWeekdays(schedule.weekdays) ? "weekdays" : "days";
  if (schedule.recurrence === "interval" || schedule.recurrence === "once") return schedule.recurrence;
  return "daily";
}

function intervalLabel(minutes: number) {
  return minutes % 60 === 0 ? t("bot.everyHours", { count: minutes / 60 }) : t("schedule.everyMinutes", { count: minutes });
}

function validZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function runTime(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(getLocale(), {
    ...(sameYear ? {} : { year: "numeric" }), month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

/** Save responses carry no run history; keep the one already shown until the next load. */
const withHistory = (value: BotRoutine) => (current?: BotRoutine) => ({ ...value, results: value.results ?? current?.results });

function blank(): Schedule {
  return {
    id: "", name: "", prompt: "", enabled: true, recurrence: "daily", timezone: localZone(),
    time_of_day: "09:00", interval_minutes: 60, weekdays: [1, 2, 3, 4, 5],
  };
}

export function RoutineDetail({ nav, routineId: initialId }: { nav: PanelNav; routineId?: string }) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const botId = nav.botId;
  const { user } = useApp();
  const { processVisible } = useBotDirectory(user?.id, false);
  const [routineId, setRoutineId] = useState(initialId && initialId !== "new" ? initialId : undefined);
  const [routine, setRoutine] = useState<BotRoutine>();
  const [loaded, setLoaded] = useState(!routineId);
  const [schedule, setSchedule] = useState<Schedule>(blank);
  // New routines run alongside the chat by default (docs/architecture.md, Routines).
  const [inChat, setInChat] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "run" | "delete" | "toggle">("");
  const [error, setError] = useState<DisplayError>("");
  const [timeOpen, setTimeOpen] = useState(false);
  const [dateOpen, setDateOpen] = useState(false);
  const [zoneOpen, setZoneOpen] = useState(false);
  const [result, setResult] = useState<{ id: string; snapshot?: Snapshot; failed?: boolean }>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const routineRef = useRef(routine);
  routineRef.current = routine;
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const inChatRef = useRef(inChat);
  inChatRef.current = inChat;
  const navRef = useRef(nav);
  navRef.current = nav;

  const adopt = useCallback((value: BotRoutine) => {
    setRoutine(withHistory(value));
    setRoutineId(value.id);
    setSchedule(value.schedule);
    setInChat(value.in_chat);
  }, []);
  const load = useCallback(async () => {
    if (!routineId) return;
    try {
      const found = (await botsApi.routines(botId)).find((item) => item.id === routineId);
      if (!alive.current) return;
      if (!found) { navRef.current.back(); return; }
      // Keep unsaved edits when only the run history changed.
      const current = routineRef.current;
      if (!current || (JSON.stringify(current.schedule) === JSON.stringify(scheduleRef.current) && current.in_chat === inChatRef.current)) {
        setSchedule(found.schedule);
        setInChat(found.in_chat);
      }
      setRoutine(found);
      setLoaded(true);
    } catch (reason) {
      if (alive.current) { setError(errorForDisplay(reason, "error.load")); setLoaded(true); }
    }
  }, [botId, routineId]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  // "Run now" lands while the run is still working; follow live runs until they settle.
  const liveRun = Boolean(routine?.results?.some((item) => isLiveRunStatus(item.status)));
  useEffect(() => {
    if (!liveRun) return;
    const timer = setInterval(() => void load(), LIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [liveRun, load]);

  const zone = schedule.timezone || localZone();
  const frequency = frequencyOf(schedule);
  const wall = scheduleWallTime(schedule.once_at, zone);
  const onceDate = wall.split("T")[0] || scheduleWallTime(new Date(Date.now() + 86_400_000).toISOString(), zone).split("T")[0] || "";
  const time = frequency === "once" ? wall.split("T")[1] || "09:00" : schedule.time_of_day ?? "09:00";
  const dirty = !routine || JSON.stringify(routine.schedule) !== JSON.stringify(schedule) || routine.in_chat !== inChat;
  const patch = (value: Partial<Schedule>) => setSchedule((current) => ({ ...current, ...value }));

  function setFrequency(next: Frequency) {
    setTimeOpen(false);
    setDateOpen(false);
    if (next === "daily") patch({ recurrence: "daily" });
    else if (next === "weekdays") patch({ recurrence: "weekly", weekdays: [1, 2, 3, 4, 5] });
    else if (next === "days") patch({ recurrence: "weekly", weekdays: isWeekdays(schedule.weekdays) || !schedule.weekdays?.length ? [1] : schedule.weekdays });
    else if (next === "interval") patch({ recurrence: "interval", interval_minutes: schedule.interval_minutes || 60 });
    else patch({ recurrence: "once", once_at: schedule.once_at || scheduleInstant(`${onceDate}T${schedule.time_of_day ?? "09:00"}`, zone) });
  }
  function setTime(value: string) {
    if (frequency !== "once") return patch({ time_of_day: value });
    try { patch({ once_at: scheduleInstant(`${onceDate}T${value}`, zone) }); }
    catch (reason) { setError(errorForDisplay(reason, "schedule.invalidTime")); }
  }

  async function operate(kind: typeof busy, operation: () => Promise<void>) {
    if (busy) return;
    setBusy(kind);
    setError("");
    try { await operation(); }
    catch (reason) {
      void haptics.error();
      if (alive.current) setError(errorForDisplay(reason, "error.save"));
    } finally {
      if (alive.current) setBusy("");
    }
  }
  const payload = (value: Schedule, delivery = inChat) => ({
    id: routine?.id, version: routine?.version, in_chat: delivery,
    schedule: { ...value, timezone: zone, once_at: value.recurrence === "once" ? value.once_at : undefined },
  });
  const save = () => operate("save", async () => {
    if (!schedule.name.trim() || !schedule.prompt.trim()) throw new Error(t("bot.routineIncomplete"));
    if (!validZone(zone)) throw new Error(t("bot.invalidTimezone"));
    if (schedule.recurrence === "weekly" && !schedule.weekdays?.length) throw new Error(t("schedule.chooseWeekday"));
    const saved = await botsApi.saveRoutine(botId, payload({ ...schedule, name: schedule.name.trim(), prompt: schedule.prompt.trim() }));
    if (!alive.current) return;
    adopt(saved);
    setTimeOpen(false);
    void haptics.success();
    toast(t("bot.routineSaved"), { icon: "check" });
  });
  function toggleActive(enabled: boolean) {
    patch({ enabled });
    if (!routine) return;
    void operate("toggle", async () => {
      try {
        const saved = await botsApi.saveRoutine(botId, { id: routine.id, version: routine.version, in_chat: routine.in_chat, schedule: { ...routine.schedule, enabled } });
        if (!alive.current) return;
        setRoutine(withHistory(saved));
        setSchedule((current) => ({ ...current, enabled: saved.schedule.enabled }));
      } catch (reason) {
        patch({ enabled: !enabled });
        throw reason;
      }
    });
  }
  const runNow = () => routine && operate("run", async () => {
    await botsApi.runRoutine(botId, routine.id);
    void haptics.success();
    toast(t("bot.runStarted"), { icon: "check" });
    await load();
  });
  function remove() {
    if (!routine) return;
    Alert.alert(t("bot.deleteConfirm", { name: routine.schedule.name }), t("bot.deleteRoutineBody"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("common.delete"), style: "destructive", onPress: () => void operate("delete", async () => {
        await botsApi.deleteRoutine(botId, routine.id);
        void haptics.success();
        nav.back();
      }) },
    ]);
  }
  function openResult(runId: string) {
    setResult({ id: runId });
    void api.run(runId)
      .then((snapshot) => { if (alive.current) setResult((current) => current?.id === runId ? { id: runId, snapshot } : current); })
      .catch(() => { if (alive.current) setResult((current) => current?.id === runId ? { id: runId, failed: true } : current); });
  }

  const frequencies: { value: Frequency; label: string }[] = [
    { value: "daily", label: t("bot.everyDay") },
    { value: "weekdays", label: t("bot.weekdays") },
    { value: "days", label: t("bot.someDays") },
    { value: "interval", label: t("bot.repeating") },
    { value: "once", label: t("schedule.once") },
  ];
  const frequencyItems: MenuItem[] = frequencies.map((item) => ({
    key: item.value, title: item.label, selected: item.value === frequency, onPress: () => setFrequency(item.value),
  }));
  const intervals = useMemo(() => {
    const values = INTERVALS.includes(schedule.interval_minutes) || !schedule.interval_minutes ? INTERVALS : [...INTERVALS, schedule.interval_minutes].sort((a, b) => a - b);
    return values;
  }, [schedule.interval_minutes]);
  const intervalItems: MenuItem[] = intervals.map((minutes) => ({
    key: String(minutes), title: intervalLabel(minutes), selected: minutes === schedule.interval_minutes, onPress: () => patch({ interval_minutes: minutes }),
  }));
  const days = weekdayNames("short");
  const longDays = weekdayNames("long");
  const dateLabel = onceDate ? new Intl.DateTimeFormat(getLocale(), { month: "short", day: "numeric", weekday: "short" })
    .format(new Date(`${onceDate}T12:00:00`)) : t("schedule.date");
  const fieldStyle = {
    color: colors.ink,
    fontFamily: theme.uiFonts.regular,
    fontSize: theme.scaledType.prose,
    paddingHorizontal: theme.space["4"],
    paddingVertical: theme.space["3"],
  };
  const statusColor = (status?: string) => status === "completed" ? colors.success
    : status === "failed" || status === "interrupted" ? colors.danger
      : status === "cancelled" ? colors.subtle
        : status === "waiting_user" ? colors.warn : colors.accent;

  if (!loaded) {
    return <PanelFrame nav={nav} title={t("bot.routine")}><SkelRows count={4} /></PanelFrame>;
  }
  return (
    <>
      <PanelFrame nav={nav} title={routine ? t("bot.routine") : t("bot.newRoutine")}>
        <View style={[styles.top, { gap: theme.space["3"] }]}>
          <View style={[styles.active, { gap: theme.space["3"] }]}>
            <InsetSwitch value={schedule.enabled} label={t("bot.active")} disabled={busy === "toggle"} onChange={toggleActive} />
            <AppText size={theme.type.prose}>{t("bot.active")}</AppText>
          </View>
          {routine ? <PillButton icon={Play} label={t("schedule.runNow")} busy={busy === "run"} disabled={Boolean(busy) && busy !== "run"} onPress={() => void runNow()} /> : null}
        </View>
        <ErrorNotice error={error} />
        <InsetSection label={t("common.name")}>
          <InsetCard>
            <TextInput disableFullscreenUI value={schedule.name} maxLength={120} placeholder={t("bot.routineNamePlaceholder")}
              placeholderTextColor={colors.subtle} selectionColor={colors.ink} accessibilityLabel={t("common.name")}
              onChangeText={(name) => patch({ name })} style={[fieldStyle, { minHeight: Math.max(48, theme.scaledControl.rowLg + 12) }]} />
          </InsetCard>
        </InsetSection>
        <InsetSection label={t("bot.instruction")}>
          <InsetCard>
            <TextInput disableFullscreenUI multiline value={schedule.prompt} maxLength={8000} placeholder={t("bot.instructionPlaceholder")}
              placeholderTextColor={colors.subtle} selectionColor={colors.ink} accessibilityLabel={t("bot.instruction")}
              onChangeText={(prompt) => patch({ prompt })}
              style={[fieldStyle, { minHeight: 112, textAlignVertical: "top", lineHeight: theme.scaledType.prose * 1.4 }]} />
          </InsetCard>
        </InsetSection>
        <InsetSection label={t("bot.whenToRun")}
          right={frequency !== "interval" ? (
            <View style={[styles.zone, { gap: theme.space["1"] }]}>
              <AppText size={theme.type.sm} numberOfLines={1} style={{ color: colors.subtle, flexShrink: 1 }}>{zone}</AppText>
              <View style={{ flex: 1 }} />
              <IconButton icon={SlidersHorizontal} label={t("schedule.timezone")} size={30} iconSize={16} selected={zoneOpen}
                color={zoneOpen ? colors.ink : colors.muted} onPress={() => setZoneOpen((value) => !value)} />
            </View>
          ) : undefined}>
          <InsetCard>
            <View style={{ padding: theme.space["3"], gap: theme.space["3"] }}>
              <View style={[styles.line, { gap: theme.space["2"] }]}>
                <SelectChip label={t("schedule.frequency")} value={frequencies.find((item) => item.value === frequency)?.label} items={frequencyItems} />
                {frequency === "interval" ? (
                  <SelectChip label={t("schedule.intervalMinutes")} value={intervalLabel(schedule.interval_minutes || 60)} items={intervalItems} />
                ) : (
                  <>
                    {frequency === "once" ? (
                      <ToggleChip label={t("schedule.date")} value={dateLabel} open={dateOpen} onPress={() => { setTimeOpen(false); setDateOpen((value) => !value); }} />
                    ) : null}
                    <AppText size={theme.type.ui + 1} style={{ color: colors.muted }}>{t("bot.at")}</AppText>
                    <ToggleChip label={t("schedule.time")} value={wallClock(time)} open={timeOpen} onPress={() => { setDateOpen(false); setTimeOpen((value) => !value); }} />
                  </>
                )}
              </View>
              {frequency === "days" ? (
                <View accessibilityRole="radiogroup" style={[styles.days, { gap: theme.space["1"] + 2 }]}>
                  {[1, 2, 3, 4, 5, 6, 7].map((day) => {
                    const on = schedule.weekdays?.includes(day) ?? false;
                    return (
                      <Pressable key={day} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={longDays[day - 1]}
                        onPress={() => { void haptics.select(); patch({ weekdays: on ? schedule.weekdays?.filter((value) => value !== day) : [...(schedule.weekdays ?? []), day].sort() }); }}
                        style={[styles.day, {
                          minHeight: theme.scaledControl.normal,
                          borderRadius: theme.flags.monoUi ? theme.radius.sm : theme.radius.pill,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: on ? colors.ink : colors.lineStrong,
                          backgroundColor: on ? colors.ink : "transparent",
                        }]}>
                        <AppText size={theme.type.sm} weight={on ? "medium" : "regular"} numberOfLines={1}
                          style={{ color: on ? colors.canvas : colors.ink2 }}>{days[day - 1]}</AppText>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {timeOpen && frequency !== "interval" ? <ScheduleTimePicker value={time} onChange={setTime} /> : null}
              {dateOpen && frequency === "once" ? (
                <DateGrid value={onceDate} onChange={(value) => {
                  try { patch({ once_at: scheduleInstant(`${value}T${time}`, zone) }); setDateOpen(false); }
                  catch (reason) { setError(errorForDisplay(reason, "schedule.invalidTime")); }
                }} />
              ) : null}
              {zoneOpen && frequency !== "interval" ? (
                <TextInput disableFullscreenUI autoCapitalize="none" autoCorrect={false} value={schedule.timezone ?? ""}
                  placeholder={localZone()} placeholderTextColor={colors.subtle} selectionColor={colors.ink}
                  accessibilityLabel={t("schedule.timezone")} onChangeText={(timezone) => patch({ timezone })}
                  style={[fieldStyle, {
                    borderRadius: theme.radius.md, borderWidth: StyleSheet.hairlineWidth,
                    borderColor: validZone(zone) ? colors.lineStrong : colors.danger, backgroundColor: colors.field,
                  }]} />
              ) : null}
            </View>
          </InsetCard>
        </InsetSection>
        <InsetSection label={t("bot.routineMode")} footer={t(inChat ? "bot.routineQueuedHint" : "bot.routineAlongsideHint")}>
          <Segmented label={t("bot.routineMode")} value={inChat ? "queued" : "alongside"} onChange={(value) => setInChat(value === "queued")}
            options={[{ value: "alongside", label: t("bot.routineAlongside") }, { value: "queued", label: t("bot.routineQueued") }]} />
        </InsetSection>
        <Button busy={busy === "save"} disabled={Boolean(busy && busy !== "save") || !dirty || !schedule.name.trim() || !schedule.prompt.trim()}
          onPress={() => void save()}>
          {routine ? t("common.save") : t("bot.createRoutine")}
        </Button>
        {routine ? (
          <InsetSection label={t("bot.runs")}>
            {routine.results?.length ? (
              <InsetCard>
                {routine.results.map((item) => (
                  <InsetRow key={item.run_id} titleLines={1} title={runTime(item.created_at)} value={item.expired ? t("status.expired") : runLabel({ status: item.status })} chevron
                    leading={<View style={[styles.dot, { borderRadius: theme.radius.pill, backgroundColor: statusColor(item.status) }]} />}
                    onPress={() => openResult(item.run_id)} />
                ))}
              </InsetCard>
            ) : (
              <AppText size={theme.type.ui} style={{ color: colors.muted, paddingHorizontal: theme.space["4"] }}>{t("bot.noRuns")}</AppText>
            )}
          </InsetSection>
        ) : null}
        {routine ? (
          <InsetCard>
            <InsetRow icon={Trash2} title={t("bot.deleteRoutine")} destructive disabled={Boolean(busy)} onPress={remove} />
          </InsetCard>
        ) : null}
      </PanelFrame>
      <Sheet visible={Boolean(result)} title={t("bot.routineResult")} onClose={() => setResult(undefined)} height="full">
        {result ? (
          <ScrollView contentContainerStyle={{ padding: theme.space["4"], gap: theme.space["3"] }}>
            {result.snapshot ? (
              <>
                <AppText size={theme.type.sm} style={{ color: colors.muted }}>
                  {[schedule.name, runTime(result.snapshot.created_at), runLabel(result.snapshot)].filter(Boolean).join(" · ")}
                </AppText>
                {/* The process view carries the transcript and its answer; plain text only when there are no items or the
                    administrator hides Bot processing steps. */}
                {processVisible && result.snapshot.items?.length ? <Activity snapshot={result.snapshot} /> : <Markdown content={publicReply(result.snapshot)} />}
                {!processVisible && (result.snapshot.status === "failed" || result.snapshot.status === "interrupted") ? (
                  <ErrorNotice error={userFacingRunError(result.snapshot.error, Boolean(result.snapshot.artifacts?.length), result.snapshot.error_code)} />
                ) : null}
                <ArtifactCards files={result.snapshot.artifacts} />
              </>
            ) : result.failed ? <AppText style={{ color: colors.danger }}>{t("error.load")}</AppText> : <SkelRows count={3} />}
          </ScrollView>
        ) : null}
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  top: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  active: { flexDirection: "row", alignItems: "center" },
  zone: { flex: 1, flexDirection: "row", alignItems: "center", minWidth: 0 },
  line: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  days: { flexDirection: "row", flexWrap: "wrap" },
  day: { flexGrow: 1, flexBasis: 40, alignItems: "center", justifyContent: "center", paddingHorizontal: 6 },
  dot: { width: 8, height: 8, marginHorizontal: 5 },
});
