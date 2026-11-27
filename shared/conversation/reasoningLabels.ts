import { processT, type ProcessTranslator } from "../i18n/process";

const levels = {
  on: "reasoning.level.on",
  off: "reasoning.level.off",
  none: "reasoning.level.none",
  minimal: "reasoning.level.minimal",
  low: "reasoning.level.low",
  medium: "reasoning.level.medium",
  high: "reasoning.level.high",
  xhigh: "reasoning.level.xhigh",
  max: "reasoning.level.max",
} as const;

export function effortLabel(effort: string, translate: ProcessTranslator = processT): string {
  if (!effort) return translate("reasoning.providerDefault");
  if (Object.prototype.hasOwnProperty.call(levels, effort)) return translate(levels[effort as keyof typeof levels]);
  if (/^budget:\d+$/.test(effort)) return translate("reasoning.budgetValue", { count: Number(effort.slice(7)) });
  return effort;
}
