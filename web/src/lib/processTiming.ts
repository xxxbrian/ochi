import { formatProcessElapsed as sharedFormatProcessElapsed } from "../../../shared/conversation/timing";
import { t } from "./i18n";

export { processElapsedMilliseconds } from "../../../shared/conversation/timing";

export function formatProcessElapsed(milliseconds: number): string {
  return sharedFormatProcessElapsed(milliseconds, t);
}
