import { t, useI18n } from "../lib/i18n";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, Clock, Hourglass, Square } from "lucide-react";
import type { ProcessEntry, RunStatus, WaitingInput } from "../lib/types";
import { userFacingRunError } from "../lib/api";
import { isLiveRunStatus } from "../../../shared/conversation/events";
import {
  planTranscript,
  stabiliseTranscript,
  type BlockRole,
  type TranscriptItem,
} from "../../../shared/conversation/transcriptPlan";
import { blockTimeRange, useEntryClock } from "../lib/entryClock";
import { ProcessTimeline } from "./ProcessTimeline";
import { RunningBars } from "./ProcessSteps";
import { describeWorkStatus } from "../lib/processHeader";
import "./process.css";

type Props = {
  timeline: ProcessEntry[];
  output: string;
  status?: RunStatus;
  waitingKind?: WaitingInput["kind"];
  resource?: string;
  /** A cancelled run whose wait expired (recorded decision) reads as expired, not stopped. */
  expired?: boolean;
  error?: string;
  errorCode?: string;
  hasArtifacts?: boolean;
  createdAt?: string;
  updatedAt?: string;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  renderBody: (text: string, id: string, streaming: boolean) => ReactNode;
  /** Bot policy: answers, a status line and errors only; no steps, tool calls or reasoning. */
  hideProcess?: boolean;
};

const reducedMotion = () => typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
const FOLD_MS = 360;

function scrollParent(node: HTMLElement) {
  return node.closest<HTMLElement>(".scroller, .messages-scroll, .workspace-page-scroll");
}

export const RunTranscript = memo(function RunTranscript({ timeline, output, status, waitingKind, resource, expired = false, error, errorCode, hasArtifacts = false, createdAt, updatedAt, expanded, onExpandedChange, renderBody, hideProcess = false }: Props) {
  useI18n();
  const root = useRef<HTMLDivElement>(null);
  const planned = useMemo(() => planTranscript(timeline, status, output), [timeline, status, output]);
  const plan = useMemo(() => hideProcess ? { ...planned, folded: false, items: planned.items.filter((item) => item.kind === "prose") } : planned,
    [planned, hideProcess]);
  const clock = useEntryClock(plan.work);
  const known = useRef(new Map<string, TranscriptItem>());
  const items = useMemo(() => stabiliseTranscript(plan.items, known.current), [plan.items]);
  useEffect(() => { known.current = new Map(items.map((item) => [item.key, item])); }, [items]);
  // Items present at the first render are history; later ones fade in.
  const initial = useRef<Set<string> | null>(null);
  initial.current ??= new Set(items.map((item) => item.key));

  // Folding: the blocks and interim replies that merge into the single block collapse away instead of vanishing.
  const [shown, setShown] = useState(items);
  const [departing, setDeparting] = useState<TranscriptItem[] | null>(null);
  if (shown !== items) {
    setShown(items);
    if (plan.folded && !reducedMotion() && shown.some((item) => item.kind === "process" && item.role !== "folded")) {
      const keys = new Set(items.map((item) => item.key));
      if (shown.some((item) => !keys.has(item.key))) setDeparting(shown);
    }
  }
  useEffect(() => {
    if (!departing) return;
    const timer = setTimeout(() => setDeparting(null), FOLD_MS + 40);
    return () => clearTimeout(timer);
  }, [departing]);
  const rendered = useMemo(() => {
    if (!departing) return items.map((item) => ({ item, leaving: false }));
    const current = new Map(items.map((item) => [item.key, item]));
    const seen = new Set<string>();
    const merged = departing.map((old) => {
      const item = current.get(old.key);
      if (item) seen.add(old.key);
      return { item: item ?? old, leaving: !item };
    });
    const fresh = items.filter((item) => !seen.has(item.key)).map((item) => ({ item, leaving: false }));
    // A block with no earlier position (interim replies folding into a fresh block) leads; a late answer trails.
    return [...fresh.filter(({ item }) => item.kind === "process"), ...merged, ...fresh.filter(({ item }) => item.kind === "prose")];
  }, [items, departing]);

  const active = isLiveRunStatus(status);
  const failed = status === "failed" || status === "interrupted";
  const failureMessage = error || errorCode || failed ? userFacingRunError(error, hasArtifacts, errorCode) : "";
  const primary = [...items].reverse().find((item) => item.kind === "process")?.key;
  const firstBlock = items.find((item) => item.kind === "process")?.key;

  // When a block folds away above text the reader has scrolled to, keep that text where it is.
  const holdReading = useCallback((blockId?: string) => {
    const proc = blockId ? [...(root.current?.querySelectorAll<HTMLElement>(".proc[data-block]") ?? [])].find((node) => node.dataset.block === blockId) : null;
    let node = proc?.closest(".run-item")?.nextElementSibling ?? null;
    while (node && (node as HTMLElement).dataset.leaving === "true") node = node.nextElementSibling;
    const scroll = proc ? scrollParent(proc) : null;
    if (!(node instanceof HTMLElement) || !scroll) return;
    if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 96) return;
    if (node.getBoundingClientRect().top > scroll.getBoundingClientRect().bottom) return;
    const top = node.getBoundingClientRect().top;
    const until = performance.now() + 900;
    scroll.dispatchEvent(new CustomEvent("ochi:transcript-layout", { detail: "begin" }));
    const follow = () => {
      if (!node.isConnected) return;
      const delta = node.getBoundingClientRect().top - top;
      if (delta) scroll.scrollTop += delta;
      if (performance.now() < until) requestAnimationFrame(follow);
      else scroll.dispatchEvent(new CustomEvent("ochi:transcript-layout", { detail: "end" }));
    };
    requestAnimationFrame(follow);
  }, []);

  const block = (item: Extract<TranscriptItem, { kind: "process" }>, leaving: boolean) => {
    const own = item.key === primary && !leaving;
    const live = item.role === "live" || item.role === "tail";
    const wholeRun = item.role === "folded" || item.role === "tail" || (item.role === "live" && item.key === firstBlock);
    // Blocks that an interim reply closed read as finished work; only the block carrying the run's end shows its failure or stop.
    const blockStatus = item.role === "settled" ? "completed" : status;
    return <ProcessTimeline timeline={item.entries} headerEntries={item.role === "tail" ? plan.ordered : undefined} blockId={item.key}
      active={live && active} status={blockStatus} waitingKind={waitingKind} resource={resource} expired={expired}
      {...(wholeRun ? { createdAt, updatedAt } : blockTimeRange(item.entries, clock))}
      clock={clock} expanded={own ? expanded : undefined} onExpandedChange={own ? onExpandedChange : undefined}
      renderBody={renderBody} onAutoCollapse={holdReading} />;
  };

  const work = hideProcess ? describeWorkStatus({ status, waitingKind, resource, expired }) : null;
  return (
    <div className="run-transcript" ref={root}>
      {rendered.map(({ item, leaving }) => (
        <div className="run-item" key={item.key} data-leaving={leaving || undefined}>
          <div className={`run-item-in${initial.current!.has(item.key) ? "" : " run-enter"}`}>
            {item.kind === "prose"
              ? <div className="run-public-block" data-public-entry={item.entry.id}>{renderBody(item.entry.text!, item.entry.id, item.streaming)}</div>
              : block(item, leaving)}
          </div>
        </div>
      ))}
      {plan.fallback ? <div className="run-item"><div className="run-item-in"><div className="run-public-block" data-public-entry="output">{renderBody(plan.fallback, "output", status === "running")}</div></div></div> : null}
      {work ? <div className="run-item"><div className="run-item-in"><div className="proc" data-state={work.state} role="status">
        <div className="proc-head static">
          <span className={`ind${work.state === "waiting" ? " ind-wait" : work.state === "stopped" ? " ind-stop" : ""}`}>
            {work.state === "waiting" ? <Hourglass className="ic" /> : work.state === "stopped" ? expired ? <Clock className="ic" /> : <Square className="ic" /> : <RunningBars count={4} />}</span>
          <span className="proc-label"><span className={`roll${work.state === "running" ? " shimmer" : ""}`}>{work.label}</span></span>
        </div>
      </div></div></div> : null}
      {failureMessage ? <p className="run-error" role="alert"><CircleAlert className="ic" aria-hidden="true" />{failureMessage}</p> : null}
    </div>
  );
});
