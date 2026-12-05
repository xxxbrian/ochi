import type { Schedule } from "../../../shared/contracts";
import { getLocale, t, weekdayNames } from "../lib/i18n";

const DAY = 86_400_000;

function startOfDay(time: number) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function clock(date: Date) {
  return new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit" }).format(date);
}

/** Chat-list time: `9:07 PM` today, a weekday within the week, `Dec 3` earlier, with the year when it differs. */
export function listTime(value: string | undefined, now = Date.now()) {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const today = startOfDay(now);
  if (time >= today) return clock(date);
  if (time >= today - 6 * DAY) return new Intl.DateTimeFormat(getLocale(), { weekday: "long" }).format(date);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(getLocale(), sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" })
    .format(date);
}

/** Transcript separator: `Today 9:06 PM`, `Yesterday 9:06 PM`, weekday this week, else a date with time. */
export function separatorTime(value: string, now = Date.now()) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const today = startOfDay(now);
  const at = clock(date);
  if (time >= today) return t("bot.dateToday", { time: at });
  if (time >= today - DAY) return t("bot.dateYesterday", { time: at });
  if (time >= today - 6 * DAY) return `${new Intl.DateTimeFormat(getLocale(), { weekday: "long" }).format(date)} ${at}`;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(getLocale(), {
    ...(sameYear ? {} : { year: "numeric" }), month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

/** `HH:MM` wall time as the locale writes it ("9:00 AM", "09:00"). */
export function wallClock(value = "09:00") {
  const [hour = "9", minute = "0"] = value.split(":");
  const date = new Date(2024, 0, 1, Number(hour), Number(minute));
  return clock(date);
}

export function isWeekdays(days: readonly number[] | undefined) {
  return Boolean(days && days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day)));
}

/** "Every day at 9:00 AM", "Weekdays at 9:00 AM", "Mon, Wed at 9:00 AM", "Every 2 hours". */
export function routineSummary(schedule: Pick<Schedule, "recurrence" | "time_of_day" | "weekdays" | "interval_minutes" | "once_at">) {
  const time = wallClock(schedule.time_of_day);
  if (schedule.recurrence === "daily") return t("bot.everyDayAt", { time });
  if (schedule.recurrence === "weekly") {
    if (isWeekdays(schedule.weekdays)) return t("bot.weekdaysAt", { time });
    const names = weekdayNames("short");
    const days = [...(schedule.weekdays ?? [])].sort().map((day) => names[day - 1]).filter(Boolean);
    return t("bot.daysAt", { days: days.join(getLocale() === "en" ? ", " : "、"), time });
  }
  if (schedule.recurrence === "once") {
    const at = Date.parse(schedule.once_at ?? "");
    return Number.isFinite(at) ? new Intl.DateTimeFormat(getLocale(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(at)) : t("schedule.once");
  }
  const minutes = schedule.interval_minutes || 60;
  return minutes % 60 === 0 ? t("bot.everyHours", { count: minutes / 60 }) : t("schedule.everyMinutes", { count: minutes });
}

/** First line of a responsibilities text, for previews and suggestion cards. */
export function firstLine(value: string | undefined) {
  return (value ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}
