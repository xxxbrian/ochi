import { t } from "nsh/i18n";
import { activeLocale } from "./state";

export const DAY_MS = 86_400_000;

function startOfLocalDay(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

const EN_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
const ZH_WEEKDAYS = [
  "星期日",
  "星期一",
  "星期二",
  "星期三",
  "星期四",
  "星期五",
  "星期六",
] as const;
const EN_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatClockFallback(date: Date, locale: string): string {
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const lower = locale.toLowerCase();
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hant")) {
    return `${hours < 12 ? "上午" : "下午"}${hours % 12 || 12}:${minutes}`;
  }
  if (lower.startsWith("zh")) {
    return `${String(hours).padStart(2, "0")}:${minutes}`;
  }
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
}

function formatDayFallback(
  date: Date,
  days: number,
  now: number,
  locale: string,
  weekday: "short" | "long",
): string {
  const lower = locale.toLowerCase();
  const isZh = lower.startsWith("zh");
  if (days < 7) {
    const name = (isZh ? ZH_WEEKDAYS : EN_WEEKDAYS)[date.getDay()] ?? "";
    if (weekday === "long") return name;
    if (!isZh) return name.slice(0, 3);
    const prefix = lower.startsWith("zh-tw") || lower.startsWith("zh-hant") ? "週" : "周";
    return `${prefix}${name.slice(-1)}`;
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  if (isZh) {
    const md = `${date.getMonth() + 1}月${date.getDate()}日`;
    return sameYear ? md : `${date.getFullYear()}年${md}`;
  }
  const md = `${EN_MONTHS[date.getMonth()] ?? ""} ${date.getDate()}`;
  return sameYear ? md : `${md}, ${date.getFullYear()}`;
}

function localFormat(date: Date, locale: string, options: Intl.DateTimeFormatOptions): string | undefined {
  if (typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function") {
    try {
      return new Intl.DateTimeFormat(locale, options).format(date);
    } catch {
      // Some QuickJS builds ship without full date formatting.
    }
  }
}

function clockTime(date: Date, locale: string): string {
  const formatted = localFormat(date, locale, { hour: "numeric", minute: "2-digit" });
  return formatted?.includes(":") ? formatted : formatClockFallback(date, locale);
}

/** Bot activity time, with the legacy weekday length for each presentation. */
export function formatListTime(iso: string | null | undefined, weekday: "short" | "long", now = Date.now()): string {
  const time = Date.parse(iso ?? "");
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1)) return "";
  const date = new Date(time);
  const today = startOfLocalDay(now);
  const days = Math.round((today - startOfLocalDay(time)) / DAY_MS);
  const locale = activeLocale();
  if (days <= 0) return clockTime(date, locale);
  return dayLabel(date, days, now, locale, weekday);
}

function dayLabel(date: Date, days: number, now: number, locale: string, weekday: "short" | "long" = "long"): string {
  const options: Intl.DateTimeFormatOptions = days < 7
    ? { weekday }
    : date.getFullYear() === new Date(now).getFullYear()
      ? { month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" };
  return localFormat(date, locale, options)
    ?? formatDayFallback(date, days, now, locale, weekday);
}

/** Transcript timestamps used by the legacy Web chat and native Bot chats. */
export function formatTranscriptTime(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const today = startOfLocalDay(now);
  const days = Math.round((today - startOfLocalDay(time)) / DAY_MS);
  const locale = activeLocale();
  const clock = clockTime(date, locale);
  if (days <= 0) return t("bots.dateToday", { time: clock });
  if (days === 1) return t("bots.dateYesterday", { time: clock });
  return t("bots.dayTime", { day: dayLabel(date, days, now, locale), time: clock });
}
