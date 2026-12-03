import type { ProcessEntry, RunStatus, WaitingInput } from "../contracts";
import { computerQueueLabel, formatProcessElapsed, processT, type ProcessTranslator } from "../i18n/process";
import { latestComputerQueue, type ComputerQueueProgress } from "./computerQueue";
import { countedSteps, lastMatching, toolInfo, toolSubject } from "./tools";
import { orderedProcessEntries } from "./transcriptPlan";

export type HeaderState = "running" | "waiting" | "done" | "failed" | "stopped";

export type HeaderModel = {
  // Changes whenever the label should roll (not on every token), so the header animates per phase.
  id: string;
  state: HeaderState;
  label: string;
  // Subject of the running tool call (command, path, URL, query), shown in monospace after the label.
  sub: string;
  mono: boolean;
  // Live resource queue for the computer, when the run is waiting for it.
  queue: ComputerQueueProgress | null;
  counted: ReturnType<typeof countedSteps>;
  // Settled duration, shown at the far right of a finished header (failed/stopped keep it in the sentence).
  duration: string;
};

export type DescribeHeaderInput = {
  status?: RunStatus;
  active: boolean;
  entries: ProcessEntry[];
  waitingKind?: WaitingInput["kind"];
  resource?: string;
  durationMs: number | null;
  /** A cancelled run whose parked wait expired (recorded decision); it reads as expired, not stopped. */
  expired?: boolean;
};

const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length)}…` : value);

export function describeHeader(
  { status, active, entries, waitingKind, resource, durationMs, expired = false }: DescribeHeaderInput,
  translate: ProcessTranslator = processT,
): HeaderModel {
  const ordered = orderedProcessEntries(entries);
  const steps = ordered.flatMap((entry) => (entry.step ? [entry.step] : []));
  const counted = countedSteps(ordered);
  const queue = status === "waiting_resource" ? latestComputerQueue(ordered) : null;
  const latest = lastMatching(ordered, (entry) => Boolean(entry.step || entry.reasoning?.text.trim() || entry.text?.trim()));
  const tool = lastMatching(steps, (step) => step.status === "running");
  const working = active && status === "running";
  const failed = status === "failed" || status === "interrupted";
  const stopped = status === "cancelled";
  const waiting = status === "waiting_user" || status === "waiting_resource";
  const thinking = working && latest?.kind === "reasoning" && !latest.reasoning?.done;
  const duration = durationMs === null ? "" : formatProcessElapsed(durationMs, translate);
  const state: HeaderState = failed ? "failed" : stopped ? "stopped" : waiting ? "waiting" : active ? "running" : "done";
  const model = (id: string, label: string, sub = "", mono = false, settled = ""): HeaderModel => ({
    id,
    state,
    label,
    sub,
    mono,
    queue,
    counted,
    duration: settled,
  });

  if (failed) return model("failed", duration ? translate("process.failedAfter", { duration }) : translate("status.failed"));
  if (stopped && expired) return model("expired", duration ? translate("process.expiredAfter", { duration }) : translate("status.expired"));
  if (stopped) return model("stopped", duration ? translate("process.stoppedAfter", { duration }) : translate("status.stopped"));
  if (status === "cancelling") return model("stopping", translate("status.stopping"));
  if (status === "queued") return model("queued", translate("status.queued"));
  if (status === "waiting_resource") {
    const label = queue
      ? computerQueueLabel(queue, translate)
      : resource?.includes("desktop") || resource?.includes("computer")
        ? translate("process.waitComputer")
        : translate("process.waitProject");
    return model(`wait:${label}`, label);
  }
  if (status === "waiting_user") {
    const label = waitingKind === "computer_permission" ? translate("status.awaitingPermission") : translate("status.awaitingReply");
    return model(`wait:${label}`, label);
  }
  if (working && tool) return model(`tool:${tool.id}`, toolInfo(tool.name, translate).running, clip(toolSubject(tool), 80), true);
  if (thinking) return model("think", translate("process.thinking"));
  if (active) {
    if (!ordered.length) return model("work", translate("status.processing"));
    return model("write", latest?.kind === "progress" ? translate("process.replying") : translate("process.writing"));
  }
  if (status === "completed" && ordered.length) {
    if (counted.length) {
      return model(
        "done",
        duration ? translate("process.processed") : translate("status.completed"),
        translate("process.toolCalls", { count: counted.length }),
        false,
        duration,
      );
    }
    const reasoned = ordered.some((entry) => entry.kind === "reasoning");
    return model(
      "done",
      reasoned ? translate("process.thought") : duration ? translate("process.processed") : translate("status.completed"),
      "",
      false,
      duration,
    );
  }
  return model("done", status === "completed" ? translate("status.completed") : translate("process.title"));
}

export type WorkStatus = { state: HeaderState; label: string };

export type DescribeWorkStatusInput = {
  status?: RunStatus;
  waitingKind?: WaitingInput["kind"];
  resource?: string;
  /** A cancelled run whose parked wait expired (recorded decision). */
  expired?: boolean;
};

/**
 * Status-only line for chats whose processing steps are hidden (Bot policy): working, waiting and
 * stopped states without any tool, reasoning or step detail. Completed and failed runs return null;
 * their answer and error render on their own.
 */
export function describeWorkStatus(
  { status, waitingKind, resource, expired = false }: DescribeWorkStatusInput,
  translate: ProcessTranslator = processT,
): WorkStatus | null {
  switch (status) {
    case "running":
      return { state: "running", label: translate("status.processing") };
    case "queued":
      return { state: "running", label: translate("status.queued") };
    case "cancelling":
      return { state: "running", label: translate("status.stopping") };
    case "waiting_user":
      return { state: "waiting", label: translate(waitingKind === "computer_permission" ? "status.awaitingPermission" : "status.awaitingReply") };
    case "waiting_resource":
      return { state: "waiting", label: translate(resource?.includes("desktop") || resource?.includes("computer") ? "process.waitComputer" : "process.waitProject") };
    case "cancelled":
      return { state: "stopped", label: translate(expired ? "status.expired" : "status.stopped") };
    default:
      return null;
  }
}
