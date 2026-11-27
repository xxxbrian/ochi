import { effortLabel as sharedEffortLabel } from "../../../shared/conversation/reasoningLabels";
import { t } from "./i18n";

export function effortLabel(effort: string): string {
  return sharedEffortLabel(effort, t);
}
