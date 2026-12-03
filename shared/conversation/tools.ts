import type { ProcessEntry, Step } from "../contracts";
import { processT, type ProcessMessageKey, type ProcessTranslator } from "../i18n/process";
import { computerQueueProgress, isExecutedStep } from "./computerQueue";
import { isToolFailure, toolNeedsUser } from "./projection";

export type ToolFamily = "terminal" | "files" | "browser" | "computer" | "search" | "image" | "tool" | "ask";

export type ToolInfo = {
  label: string;
  running: string;
  kind: ToolFamily;
  known: boolean;
};

type ToolDef = { kind: ToolFamily; label: ProcessMessageKey; run: ProcessMessageKey };
const tool = (kind: ToolFamily, label: ProcessMessageKey, run: ProcessMessageKey): ToolDef => ({ kind, label, run });

// Every server tool: its family (tile hue and icon), its finished label and its running verb.
const tools: Record<string, ToolDef> = {
  exec: tool("terminal", "tool.exec", "tool.verb.exec"),
  generate_image: tool("image", "tool.image", "tool.verb.generate_image"),
  files_list: tool("files", "tool.filesList", "tool.verb.files_list"),
  files_read: tool("files", "tool.filesRead", "tool.verb.files_read"),
  files_write: tool("files", "tool.filesWrite", "tool.verb.files_write"),
  files_copy: tool("files", "tool.filesCopy", "tool.verb.files_copy"),
  publish_file: tool("files", "tool.publishFile", "tool.verb.publish_file"),
  web_search: tool("search", "tool.search", "tool.verb.web_search"),
  web_fetch: tool("search", "tool.fetch", "tool.verb.web_fetch"),
  isolated_research: tool("search", "tool.isolatedResearch", "tool.verb.isolated_research"),
  browser_goto: tool("browser", "tool.browserGoto", "tool.verb.browser_goto"),
  browser_observe: tool("browser", "tool.browserObserve", "tool.verb.browser_observe"),
  browser_snapshot: tool("browser", "tool.browserSnapshot", "tool.verb.browser_snapshot"),
  browser_click: tool("browser", "tool.browserClick", "tool.verb.browser_click"),
  browser_type: tool("browser", "tool.browserType", "tool.verb.browser_type"),
  browser_scroll: tool("browser", "tool.browserScroll", "tool.verb.browser_scroll"),
  browser_screenshot: tool("browser", "tool.browserScreenshot", "tool.verb.browser_screenshot"),
  browser_tabs: tool("browser", "tool.browserTabs", "tool.verb.browser_tabs"),
  browser_select_tab: tool("browser", "tool.browserSelectTab", "tool.verb.browser_select_tab"),
  browser_upload: tool("browser", "tool.browserUpload", "tool.verb.browser_upload"),
  browser_download: tool("browser", "file.downloadFile", "tool.verb.browser_download"),
  browser_status: tool("browser", "tool.browserStatus", "tool.verb.browser_status"),
  browser_resume: tool("browser", "tool.browserResume", "tool.verb.browser_resume"),
  browser_action: tool("browser", "tool.browserAction", "tool.verb.browser_action"),
  computer_observe: tool("computer", "tool.computerObserve", "tool.verb.computer_observe"),
  computer_screenshot: tool("computer", "tool.computerScreenshot", "tool.verb.computer_screenshot"),
  computer_click: tool("computer", "tool.computerClick", "tool.verb.computer_click"),
  computer_type: tool("computer", "computer.typeText", "tool.verb.computer_type"),
  computer_key: tool("computer", "tool.computerKey", "tool.verb.computer_key"),
  computer_scroll: tool("computer", "tool.computerScroll", "tool.verb.computer_scroll"),
  computer_move: tool("computer", "tool.computerMove", "tool.verb.computer_move"),
  computer_drag: tool("computer", "tool.computerDrag", "tool.verb.computer_drag"),
  computer_windows: tool("computer", "tool.computerWindows", "tool.verb.computer_windows"),
  computer_apps: tool("computer", "tool.computerApps", "tool.verb.computer_apps"),
  computer_queue: tool("computer", "tool.computerQueue", "tool.verb.computer_queue"),
  computer_release: tool("computer", "tool.computerRelease", "tool.verb.computer_release"),
  request_computer_permission: tool("computer", "tool.computerPermission", "tool.verb.request_computer_permission"),
  request_user_input: tool("ask", "status.awaitingReply", "tool.verb.request_user_input"),
  memory_search: tool("tool", "tool.memorySearch", "tool.verb.memory_search"),
  memory_save: tool("tool", "tool.memorySave", "tool.verb.memory_save"),
  memory_delete: tool("tool", "memory.delete", "tool.verb.memory_delete"),
  schedule_list: tool("tool", "tool.scheduleList", "tool.verb.schedule_list"),
  schedule_create: tool("tool", "tool.scheduleCreate", "tool.verb.schedule_create"),
  schedule_update: tool("tool", "tool.scheduleUpdate", "tool.verb.schedule_update"),
  skills_list: tool("tool", "tool.skillsList", "tool.verb.skills_list"),
  skills_read: tool("tool", "tool.skillsRead", "tool.verb.skills_read"),
  skills_promote: tool("tool", "tool.skillsPromote", "tool.verb.skills_promote"),
};

const humanize = (name: string): string => name.replace(/^mcp_/, "").replaceAll("_", " ");

const ownTool = (name: string): ToolDef | undefined =>
  Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;

/**
 * Localized label (finished), running verb and family of a tool. Unknown ids never reach a sentence:
 * MCP tools carry their humanized name as a parameter, anything else is a generic "tool call".
 */
export function toolInfo(name: string, translate: ProcessTranslator = processT): ToolInfo {
  const known = ownTool(name);
  if (known) return { label: translate(known.label), running: translate(known.run), kind: known.kind, known: true };
  if (name.startsWith("mcp_")) {
    return {
      label: translate("tool.mcp", { name: humanize(name) }),
      running: translate("tool.mcpRunning", { name: humanize(name) }),
      kind: "tool",
      known: false,
    };
  }
  return { label: translate("tool.generic"), running: translate("tool.genericRunning"), kind: "tool", known: false };
}

/** The finished-label key of one of Ochi's own tools; MCP and unknown tools have none. */
export function toolLabelKey(name: string): ProcessMessageKey | undefined {
  return ownTool(name)?.label;
}

export function toolFamily(name: string): ToolFamily {
  return ownTool(name)?.kind ?? "tool";
}

// Hue (degrees) of each tool family. Tile tint strength is the `tile-tint` token, so a look can mute it.
export const familyHue: Record<ToolFamily, number> = {
  terminal: 155,
  files: 75,
  search: 245,
  browser: 215,
  computer: 300,
  image: 345,
  tool: 262,
  ask: 62,
};

export type StepState = "running" | "done" | "error" | "waiting";

export function stepState(step: Step): StepState {
  if (isToolFailure(step)) return "error";
  if (toolNeedsUser(step)) return "waiting";
  if (step.status === "running") {
    const queue = computerQueueProgress(step);
    return queue && queue.status !== "acquired" ? "waiting" : "running";
  }
  return "done";
}

export function textArgument(args: Record<string, unknown> | null | undefined, keys: readonly string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

export function lastMatching<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as T;
    if (predicate(item)) return item;
  }
  return undefined;
}

export const subjectKeys = [
  "command",
  "cmd",
  "path",
  "url",
  "query",
  "target",
  "text",
  "keys",
  "key",
  "title",
  "question",
  "summary",
  "task",
  "prompt",
  "id",
  "name",
  "ref",
  "selector",
  "reason",
] as const;

/** The one-line subject of a tool call: the command, path, query or URL it acts on. */
export function toolSubject(step: Step): string {
  const args = step.arguments;
  return textArgument(args, subjectKeys) ||
    (typeof args?.x === "number" && typeof args?.y === "number"
      ? `(${args.x}, ${args.y})`
      : Array.isArray(args?.paths)
        ? args.paths.join(", ")
        : "") ||
    (ownTool(step.name) ? "" : humanize(step.name));
}

/**
 * Canonical tool-call counting predicate ("N tool calls").
 * Includes executed tool steps regardless of status, excludes names beginning with `request_`
 * and the exact name `computer_queue`, and treats a step as unexecuted only via `isExecutedStep`.
 */
export function countedSteps(entries: readonly ProcessEntry[]): Step[] {
  return entries.flatMap((entry) =>
    entry.step && isExecutedStep(entry.step) && !/^(?:request_|computer_queue$)/.test(entry.step.name)
      ? [entry.step]
      : [],
  );
}

export function stepFamilies(steps: readonly Step[], limit = 6): ToolFamily[] {
  return [...new Set(steps.map((step) => toolFamily(step.name)))].slice(0, limit);
}

export function formatStepDuration(milliseconds: number): string {
  return milliseconds < 1000 ? `${Math.round(milliseconds)}ms` : `${(milliseconds / 1000).toFixed(1)}s`;
}
