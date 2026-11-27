import { toolInfo as sharedToolInfo } from "../../../shared/conversation/tools";
import { t } from "./i18n";

export { orderedProcessEntries, isToolFailure, toolNeedsUser as browserNeedsUser } from "../../../shared/conversation/projection";
export {
  countedSteps,
  familyHue,
  formatStepDuration,
  lastMatching,
  stepFamilies,
  stepState,
  subjectKeys,
  textArgument,
  toolFamily,
  toolSubject,
  type StepState,
  type ToolFamily,
  type ToolInfo,
} from "../../../shared/conversation/tools";
export { groupProcessEntries, isGroupableStep, processHasContent, type ProcessRow } from "../../../shared/conversation/processRows";
export {
  parseSearchOutput,
  publicWebUrl,
  siteHue,
  website,
  type SearchOutput,
  type SearchResult,
  type WebsiteInfo,
} from "../../../shared/conversation/searchSources";

/**
 * Localized label (finished), running verb and family of a tool. Unknown ids never reach a sentence:
 * MCP tools carry their humanized name as a parameter, anything else is a generic "tool call".
 */
export function toolInfo(name: string) {
  return sharedToolInfo(name, t);
}
