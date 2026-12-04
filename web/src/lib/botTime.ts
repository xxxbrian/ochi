import { getLocale, t } from "./i18n";

const DAY = 86_400_000;

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function clockTime(date: Date) {
  return new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit" }).format(date);
}

/** Chat-list time: "9:07 PM" today, a weekday this week, "Dec 3" before that. */
export function listTime(iso: string | undefined, now = new Date()) {
  const time = Date.parse(iso ?? "");
  // Go encodes "never" as year 1.
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1)) return "";
  const date = new Date(time);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY);
  if (days <= 0) return clockTime(date);
  if (days < 7) return new Intl.DateTimeFormat(getLocale(), { weekday: "short" }).format(date);
  return new Intl.DateTimeFormat(getLocale(), date.getFullYear() === now.getFullYear()
    ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }).format(date);
}

/** Transcript separator: "Today 9:06 PM", "Yesterday 9:06 PM", "Tue 9:06 PM", "Dec 3, 9:06 PM". */
export function separatorTime(iso: string, now = new Date()) {
  const date = new Date(Date.parse(iso));
  const time = clockTime(date);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY);
  if (days <= 0) return t("bot.dateToday", { time });
  if (days === 1) return t("bot.dateYesterday", { time });
  const day = new Intl.DateTimeFormat(getLocale(), days < 7 ? { weekday: "long" }
    : date.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }).format(date);
  return t("bot.dayTime", { day, time });
}

/** Routine run history: "Dec 5, 9:19 PM". */
export function runTime(iso: string) {
  return new Intl.DateTimeFormat(getLocale(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}
