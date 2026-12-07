export const locales = ["en", "zh-CN", "zh-TW"] as const;
export type Locale = (typeof locales)[number];
export type LanguagePreference = Locale | "system";
export type MessageValue = string | { one: string; other: string };
export type Message = Record<Locale, MessageValue>;
export type Messages = Record<string, Message>;
export type MessageParams = Readonly<Record<string, string | number>>;

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "system" || locales.includes(value as Locale);
}

export function normalizeLocale(value: string): Locale | undefined {
  const tag = value.trim().replace(/_/g, "-").toLowerCase();
  if (tag === "en" || tag.startsWith("en-")) return "en";
  if (tag !== "zh" && !tag.startsWith("zh-")) return undefined;
  const parts = tag.split("-");
  if (parts.includes("hant")) return "zh-TW";
  if (parts.includes("hans")) return "zh-CN";
  return parts.some((part) => ["tw", "hk", "mo"].includes(part)) ? "zh-TW" : "zh-CN";
}

export function resolveLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const locale = normalizeLocale(language);
    if (locale) return locale;
  }
  return "en";
}

function initialLanguages(): readonly string[] {
  const { navigator } = globalThis as { navigator?: { languages?: readonly string[] } };
  if (navigator?.languages?.length) return navigator.languages;
  const DateTimeFormat = globalThis.Intl?.DateTimeFormat;
  return [DateTimeFormat ? new DateTimeFormat().resolvedOptions().locale : "en"];
}

let preference: LanguagePreference = "system";
let systemLanguages = initialLanguages();
let locale = resolveLocale(systemLanguages);
let revision = 0;
const listeners = new Set<() => void>();

export function getLocale(): Locale { return locale; }
export function getLanguage(): LanguagePreference { return preference; }
export function getLocaleRevision(): number { return revision; }
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function updateLocale(nextPreference: LanguagePreference): void {
  const nextLocale = nextPreference === "system" ? resolveLocale(systemLanguages) : nextPreference;
  if (preference === nextPreference && locale === nextLocale) return;
  preference = nextPreference;
  locale = nextLocale;
  revision += 1;
  for (const listener of listeners) listener();
}

export function setLanguage(value: LanguagePreference): void {
  if (!isLanguagePreference(value)) throw new RangeError("Unsupported language preference");
  updateLocale(value);
}

export function setSystemLanguages(languages: readonly string[]): void {
  systemLanguages = [...languages];
  updateLocale(preference);
}

export function formatMessage(message: Message, params: MessageParams = {}, language = getLocale()): string {
  const value = message[language];
  const text = typeof value === "string" ? value :
    value[new Intl.PluralRules(language).select(Number(params.count ?? 0)) === "one" ? "one" : "other"];
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (placeholder, name: string) => {
    const value = params[name];
    if (value === undefined) return placeholder;
    return typeof value === "number" ? formatNumber(value, undefined, language) : value;
  });
}

export function createTranslator<const C extends Messages>(messages: C) {
  return (key: keyof C & string, params?: MessageParams): string => {
    const message = messages[key];
    if (!message) throw new RangeError(`Unknown translation key: ${key}`);
    return formatMessage(message, params);
  };
}

export function formatDate(
  value: Date | string | number,
  options?: Intl.DateTimeFormatOptions,
  language = getLocale(),
): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "\u2014" : new Intl.DateTimeFormat(language, options).format(date);
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  language = getLocale(),
): string {
  return new Intl.NumberFormat(language, options).format(value);
}

const RELATIVE_UNITS = {
  "zh-CN": { second: "秒钟", minute: "分钟", hour: "小时", day: "天", week: "周", month: "个月", quarter: "个季度", year: "年" },
  "zh-TW": { second: "秒", minute: "分鐘", hour: "小時", day: "天", week: "週", month: "個月", quarter: "季", year: "年" },
} as const;

const AUTO_RELATIVE: Record<Locale, Partial<Record<string, Record<number, string>>>> = {
  en: {
    second: { 0: "now" },
    minute: { 0: "this minute" },
    hour: { 0: "this hour" },
    day: { [-1]: "yesterday", 0: "today", 1: "tomorrow" },
    week: { [-1]: "last week", 0: "this week", 1: "next week" },
    month: { [-1]: "last month", 0: "this month", 1: "next month" },
    quarter: { [-1]: "last quarter", 0: "this quarter", 1: "next quarter" },
    year: { [-1]: "last year", 0: "this year", 1: "next year" },
  },
  "zh-CN": {
    second: { 0: "现在" },
    minute: { 0: "此刻" },
    day: { [-1]: "昨天", 0: "今天", 1: "明天" },
    week: { [-1]: "上周", 0: "本周", 1: "下周" },
    month: { [-1]: "上个月", 0: "本月", 1: "下个月" },
    quarter: { [-1]: "上季度", 0: "本季度", 1: "下季度" },
    year: { [-1]: "去年", 0: "今年", 1: "明年" },
  },
  "zh-TW": {
    second: { 0: "現在" },
    minute: { 0: "這一分鐘" },
    day: { [-1]: "昨天", 0: "今天", 1: "明天" },
    week: { [-1]: "上週", 0: "本週", 1: "下週" },
    month: { [-1]: "上個月", 0: "本月", 1: "下個月" },
    quarter: { [-1]: "上一季", 0: "本季", 1: "下一季" },
    year: { [-1]: "去年", 0: "今年", 1: "明年" },
  },
};

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options: Intl.RelativeTimeFormatOptions = { numeric: "auto" },
  language = getLocale(),
): string {
  if (typeof Intl.RelativeTimeFormat === "function") {
    return new Intl.RelativeTimeFormat(language, options).format(value, unit);
  }
  const normalized = unit.replace(/s$/, "");
  if ((options.numeric ?? "auto") === "auto") {
    const auto = AUTO_RELATIVE[language]?.[normalized]?.[value];
    if (auto) return auto;
  }
  const abs = Math.abs(value);
  const amount = formatNumber(abs, undefined, language);
  if (language === "en") {
    const label = abs === 1 ? normalized : `${normalized}s`;
    return value < 0 ? `${amount} ${label} ago` : `in ${amount} ${label}`;
  }
  const unitWord = RELATIVE_UNITS[language][normalized as keyof (typeof RELATIVE_UNITS)["zh-CN"]] ?? normalized;
  const separator = language === "zh-TW" ? " " : "";
  return `${amount}${separator}${unitWord}${value < 0 ? "前" : language === "zh-TW" ? "後" : "后"}`;
}
