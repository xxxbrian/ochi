import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Play, SlidersHorizontal, Trash2 } from "lucide-react";
import type { BotRoutine, Schedule, Snapshot } from "../../../../shared/contracts";
import { scheduleInstant, scheduleWallTime } from "../../../../shared/conversation/scheduling";
import { api, botsApi } from "../../lib/api";
import { getLocale, t, useI18n } from "../../lib/i18n";
import { statusLabel } from "../../lib/router";
import { runEnd } from "../../../../shared/botDecisions";
import { clockTime, runTime } from "../../lib/botTime";
import { SelectField } from "../ui/Select";
import { Segmented } from "../ui/Segmented";
import { Toggle } from "../settings/ui";
import { Modal } from "../Modal";
import { HistoryProcess } from "../HistoryProcess";
import { MarkdownMessage } from "../MarkdownMessage";
import { FileCards } from "../FileCards";
import { PanelSection } from "./BotPanel";

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const weekdayName = (day: number, style: "short" | "long" = "short") =>
  new Intl.DateTimeFormat(getLocale(), { weekday: style, timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, day)));
const wallClock = (value = "09:00") => {
  const [hour, minute] = value.split(":").map(Number);
  return clockTime(new Date(2024, 0, 1, hour || 0, minute || 0));
};

/** One line for a routine row: "Every day at 9:00 AM", "Every Mon, Wed at 9:00 AM", "Every 60 minutes". */
export function routineSummary(routine: Pick<BotRoutine, "schedule">) {
  const schedule = routine.schedule;
  const time = wallClock(schedule.time_of_day);
  switch (schedule.recurrence) {
    case "weekly": {
      const days = schedule.weekdays ?? [];
      const weekdays = days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day));
      return weekdays ? t("bot.weekdaysAt", { time }) : t("schedule.weeklyAt", {
        days: new Intl.ListFormat(getLocale(), { style: "short", type: "conjunction" }).format(days.map((day) => weekdayName(day))), time,
      });
    }
    case "interval": return t("schedule.everyMinutes", { count: schedule.interval_minutes ?? 0 });
    case "once": return schedule.once_at ? t("bot.onceAt", { time: runTime(schedule.once_at) }) : t("schedule.once");
    default: return t("schedule.dailyAt", { time });
  }
}

/** Select-chip wrapper: the control is real, the chip is its visible face. */
function Chip({ children, label }: { children: ReactNode; label?: string }) {
  return <label className="rt-chip" aria-label={label}>{children}<ChevronDown className="ic" aria-hidden="true" /></label>;
}

export function RoutineDetail({ botId, routine, processVisible, onDone, onSaved, onRan }: {
  botId: string;
  routine?: BotRoutine;
  processVisible: boolean;
  onDone: () => Promise<void>;
  onSaved: (routine: BotRoutine) => Promise<void>;
  onRan: () => void;
}) {
  useI18n();
  const [schedule, setSchedule] = useState<Schedule>(() => routine?.schedule ?? {
    id: "", name: "", prompt: "", enabled: true, recurrence: "daily", timezone: localZone(),
    time_of_day: "09:00", interval_minutes: 60, weekdays: [1, 2, 3, 4, 5],
  });
  const [once, setOnce] = useState(() => scheduleWallTime(schedule.once_at, schedule.timezone ?? "UTC"));
  const [inChat, setInChat] = useState(routine?.in_chat ?? false);
  const [busy, setBusy] = useState<"" | "save" | "run" | "delete" | "toggle">("");
  const [error, setError] = useState("");
  const [zoneOpen, setZoneOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [result, setResult] = useState<{ id: string; snapshot: Snapshot | null; failed?: boolean } | null>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const dirty = !routine || JSON.stringify(routine.schedule) !== JSON.stringify(schedule) || routine.in_chat !== inChat
    || (schedule.recurrence === "once" && scheduleWallTime(routine.schedule.once_at, schedule.timezone ?? "UTC") !== once);
  const patch = (value: Partial<Schedule>) => setSchedule((current) => ({ ...current, ...value }));
  const zone = schedule.timezone || localZone();
  const zones = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return [zone]; } })();

  async function run<T>(kind: typeof busy, operation: () => Promise<T>) {
    if (busy) return;
    setBusy(kind);
    setError("");
    try { return await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("error.save")); }
    finally { setBusy(""); }
  }
  const payload = (value: Schedule) => ({
    id: routine?.id, version: routine?.version, in_chat: inChat,
    schedule: { ...value, timezone: zone, once_at: value.recurrence === "once" ? scheduleInstant(once, zone) : undefined },
  });
  const save = () => run("save", async () => {
    if (!schedule.name.trim() || !schedule.prompt.trim()) throw new Error(t("bot.routineIncomplete"));
    const saved = await botsApi.saveRoutine(botId, payload(schedule));
    await onSaved(saved);
  });
  useEffect(() => { if (routine) setSchedule(routine.schedule); }, [routine]);

  return <>
    <div className="rt-top">
      <label className="rt-active">
        <Toggle checked={schedule.enabled} label={t("bot.active")} disabled={Boolean(busy)} onChange={(enabled) => {
          patch({ enabled });
          if (routine) void run("toggle", async () => {
            const saved = await botsApi.saveRoutine(botId, { ...payload({ ...routine.schedule, enabled }), in_chat: routine.in_chat });
            await onSaved(saved);
          });
        }} />
        <span>{t("bot.active")}</span>
      </label>
      {routine && <button type="button" className={`btn secondary sm${busy === "run" ? " btn-progress" : ""}`} disabled={Boolean(busy)}
        onClick={() => void run("run", async () => { await botsApi.runRoutine(botId, routine.id); onRan(); await onSaved(routine); })}>
        <Play className="ic" />{busy === "run" ? t("bot.running") : t("tasks.runNow")}
      </button>}
    </div>
    <form className="rt-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className="bot-field"><span>{t("common.name")}</span>
        <input className="input" required maxLength={120} value={schedule.name} placeholder={t("bot.routineNamePlaceholder")} onChange={(event) => patch({ name: event.target.value })} />
      </label>
      <label className="bot-field"><span>{t("bot.instruction")}</span>
        <textarea className="textarea" required rows={4} value={schedule.prompt} placeholder={t("bot.instructionPlaceholder")} onChange={(event) => patch({ prompt: event.target.value })} />
      </label>
      <div className="bot-field">
        <div className="rt-when-h">
          <span>{t("bot.whenToRun")}</span>
          {schedule.recurrence !== "interval" && <small>{zone}</small>}
          <span className="grow" />
          {schedule.recurrence !== "interval" && <button type="button" className="icon-btn sm" aria-expanded={zoneOpen} aria-label={t("schedule.timezone")} title={t("schedule.timezone")}
            onClick={() => setZoneOpen((value) => !value)}><SlidersHorizontal className="ic" /></button>}
        </div>
        <div className="rt-when">
          <div className="rt-line">
            <SelectField compact value={schedule.recurrence ?? "daily"} label={t("schedule.frequency")} triggerClassName="rt-chip"
              options={[
                { value: "daily", label: t("bot.everyDay") },
                { value: "weekly", label: t("bot.someDays") },
                { value: "interval", label: t("bot.repeating") },
                { value: "once", label: t("schedule.once") },
              ]}
              onChange={(value) => patch({ recurrence: value as Schedule["recurrence"] })} />
            {(schedule.recurrence === "daily" || schedule.recurrence === "weekly" || !schedule.recurrence) && <>
              <span className="rt-at">{t("bot.at")}</span>
              <Chip label={t("schedule.time")}>
                <input ref={timeRef} type="time" required value={schedule.time_of_day ?? "09:00"} onChange={(event) => patch({ time_of_day: event.target.value })}
                  onClick={() => { try { timeRef.current?.showPicker?.(); } catch { /* Browser picker is optional. */ } }} />
              </Chip>
            </>}
            {schedule.recurrence === "interval" && <span className="rt-every">
              <input className="rt-chip rt-num" type="number" min={1} max={525600} required value={schedule.interval_minutes}
                aria-label={t("schedule.intervalMinutes")} onChange={(event) => patch({ interval_minutes: Number(event.target.value) })} />
              <span className="rt-at">{t("bot.minutes")}</span>
            </span>}
            {schedule.recurrence === "once" && <Chip label={t("schedule.dateTime")}>
              <input type="datetime-local" required value={once} onChange={(event) => setOnce(event.target.value)} />
            </Chip>}
          </div>
          {schedule.recurrence === "weekly" && <div className="rt-days" role="group" aria-label={t("schedule.weekday")}>
            {[1, 2, 3, 4, 5, 6, 7].map((day) => {
              const on = schedule.weekdays?.includes(day) ?? false;
              return <button key={day} type="button" className="rt-day" aria-pressed={on} aria-label={weekdayName(day, "long")}
                onClick={() => patch({ weekdays: on ? schedule.weekdays?.filter((value) => value !== day) : [...(schedule.weekdays ?? []), day].sort() })}>
                {weekdayName(day)}
              </button>;
            })}
          </div>}
          <div className="bot-collapse" data-open={zoneOpen && schedule.recurrence !== "interval"} inert={!zoneOpen}><div>
            <input className="input rt-zone" list="rt-zones" value={schedule.timezone ?? ""} aria-label={t("schedule.timezone")}
              onChange={(event) => patch({ timezone: event.target.value })} />
            <datalist id="rt-zones">{zones.map((value) => <option key={value} value={value} />)}</datalist>
          </div></div>
        </div>
      </div>
      <div className="bot-field"><span>{t("bot.routineMode")}</span>
        <Segmented className="rt-deliver" label={t("bot.routineMode")} value={inChat ? "queued" : "alongside"} onChange={(value) => setInChat(value === "queued")}
          options={[{ value: "alongside", label: t("bot.routineAlongside") }, { value: "queued", label: t("bot.routineQueued") }]} />
        <small>{t(inChat ? "bot.routineQueuedHint" : "bot.routineAlongsideHint")}</small>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="rt-actions">
        <button type="submit" className={`btn primary${busy === "save" ? " btn-progress" : ""}`} disabled={Boolean(busy) || !dirty}>
          {busy === "save" ? t("common.saving") : t(routine ? "common.save" : "bot.createRoutine")}
        </button>
      </div>
    </form>
    {routine && <PanelSection title={t("bot.runs")}>
      {routine.results?.length ? <div className="bp-card">
        {routine.results.map((item) => <button type="button" className="bp-row bp-row-btn" key={item.run_id}
          onClick={() => {
            setResult({ id: item.run_id, snapshot: null });
            void api.run(item.run_id).then((snapshot) => setResult((current) => current?.id === item.run_id ? { id: item.run_id, snapshot } : current))
              .catch(() => setResult((current) => current?.id === item.run_id ? { ...current, failed: true } : current));
          }}>
          <span className="rt-status" data-status={item.status} aria-hidden="true" />
          <span className="bp-row-text"><b className="tnum">{runTime(item.created_at)}</b></span>
          <span className="bp-value">{statusLabel(item.expired ? "expired" : item.status)}</span><ChevronRight className="ic bp-chev" />
        </button>)}
      </div> : <p className="bp-empty">{t("bot.noRuns")}</p>}
    </PanelSection>}
    {routine && <div className="bp-danger">
      <button type="button" className="btn danger-ghost" onClick={() => setConfirmDelete(true)}><Trash2 className="ic" />{t("bot.deleteRoutine")}</button>
    </div>}
    {confirmDelete && routine && <Modal title={t("tasks.deleteConfirm", { name: schedule.name })} size="small" onClose={() => setConfirmDelete(false)}
      footer={<>
        <button type="button" className="btn secondary" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</button>
        <button type="button" className={`btn danger${busy === "delete" ? " btn-progress" : ""}`} disabled={Boolean(busy)}
          onClick={() => void run("delete", async () => { await botsApi.deleteRoutine(botId, routine.id); setConfirmDelete(false); await onDone(); })}>{t("common.delete")}</button>
      </>}>
      <p className="dialog-body">{t("bot.deleteRoutineBody")}</p>
    </Modal>}
    {result && <Modal title={t("bot.routineResult")} size="large" className="rt-result" onClose={() => setResult(null)}>
      {result.snapshot ? <div className="rt-result-body">
        <p className="rt-result-meta">{schedule.name} · {runTime(result.snapshot.created_at)} · {statusLabel(runEnd(result.snapshot.status, result.snapshot.decisions))}</p>
        <HistoryProcess runId={result.snapshot.run_id} stepCount={0} snapshot={result.snapshot} status={result.snapshot.status}
          createdAt={result.snapshot.created_at} updatedAt={result.snapshot.updated_at} hideProcess={!processVisible}
          renderBody={(content) => <MarkdownMessage message={{ id: result.snapshot!.run_id, role: "assistant", content, created_at: result.snapshot!.created_at }} />} />
        <FileCards files={result.snapshot.artifacts} />
      </div> : result.failed ? <p className="form-error">{t("error.loadTemporary")}</p>
        : <div className="rt-result-skel" role="status" aria-label={t("status.loading")}><span className="skel line" style={{ width: "40%" }} /><span className="skel line" style={{ width: "86%" }} /><span className="skel line" style={{ width: "72%" }} /></div>}
    </Modal>}
  </>;
}
