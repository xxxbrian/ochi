import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, type NativeScrollEvent, type ScrollViewInstance } from "react-native";
import { ArrowDown, Check, CircleAlert, Clock, Hourglass, MonitorPlay, Square } from "lucide-react-native";
import { projectRun } from "../../../shared/conversation/projection";
import { isLiveRunStatus } from "../../../shared/conversation/events";
import { planTranscript, stabiliseTranscript, type TranscriptItem } from "../../../shared/conversation/transcriptPlan";
import { describeHeader, type HeaderModel, type HeaderState } from "../../../shared/conversation/processHeader";
import { runEnd } from "../../../shared/botDecisions";
import { groupProcessEntries, processHasContent } from "../../../shared/conversation/processRows";
import { stepFamilies } from "../../../shared/conversation/tools";
import { blockTimeRange, createEntryClock, updateEntryClock, type EntryClock } from "../../../shared/conversation/entryClock";
import { formatProcessElapsed, processElapsedMilliseconds } from "../../../shared/conversation/timing";
import { t, useI18n } from "../lib/i18n";
import type { Artifact, ProcessEntry, Snapshot } from "../lib/types";
import { userFacingRunError } from "../lib/api";
import { processNearBottom, processPanelLimit } from "../lib/processTimeline";
import { haptics } from "../lib/haptics";
import { announce, ErrorBanner, uiFont, useTokens } from "../ui/Primitives";
import { AppText } from "./ScreenChrome";
import { ArtifactMarkdown } from "./ArtifactMarkdown";
import { ComputerQueueDetails } from "./ComputerQueueDetails";
import { Disclosure, Pop, ProcessBars, RollingLabel } from "./ProcessBars";
import { FamilyChip } from "./ProcessToolTile";
import { nestedScrollProps, ProgressRow, StepRow, ThinkingRow, ToolGroupRow, type RowDisclosure, type StepExpansion } from "./ActivityStep";

export { StepRow } from "./ActivityStep";
export type { StepExpansion } from "./ActivityStep";

/* A run's transcript on native: interim replies as prose, every stretch of thinking and tool calls as its own process
   block, and — once a completed run has its answer — one folded block above that answer (shared transcriptPlan).
   Each block owns a header (bars + rolling phase label while live, "Processed · N tool calls" when settled) and a
   disclosure whose automatic policy opens while working and closes 0.7s after completion, unless the reader chose. */

export function runLabel(snapshot: Pick<Snapshot, "status" | "waiting_input" | "resource"> & Partial<Pick<Snapshot, "items" | "decisions">>) {
  if (snapshot.status === "completed") return t("status.completed");
  if (snapshot.status === "cancelled") return t(runEnd(snapshot.status, snapshot.decisions) === "expired" ? "status.expired" : "status.stopped");
  if (snapshot.status === "failed" || snapshot.status === "interrupted") return t("status.incomplete");
  if (snapshot.status === "cancelling") return t("status.stopping");
  if (snapshot.status === "queued") return t("status.queued");
  if (snapshot.status === "waiting_user")
    return snapshot.waiting_input?.kind === "computer_permission" ? t("status.waitingPermission") : t("status.waitingReply");
  if (snapshot.status === "waiting_resource")
    return snapshot.resource?.includes("desktop") ? t("status.waitingComputer") : t("status.waitingWorkspace");
  if (!snapshot.items?.length) return t("status.working");
  const view = projectRun({ status: snapshot.status, items: snapshot.items });
  const running = view.steps.findLast((step) => step.status === "running");
  if (running) {
    if (/image/.test(running.name)) return t("status.generatingImage");
    if (/^(?:web_search|search)$/.test(running.name)) return t("status.searching");
    if (/^(?:web_fetch|fetch)$/.test(running.name)) return t("status.reading");
    if (running.name === "exec") return t("status.runningCode");
    if (running.name.startsWith("browser_")) return t("status.browsing");
    if (running.name.startsWith("computer_")) return t("status.usingComputer");
    if (running.name.startsWith("files_")) return t("status.handlingFiles");
    return t("status.working");
  }
  const latest = view.entries.at(-1);
  if (latest?.kind === "progress" && latest.text) return t("status.replying");
  if (view.reasoning.some((part) => !part.done)) return t("status.thinking");
  return t("status.working");
}

type ReadingChange = (reading: boolean, interaction?: boolean) => void;

const AUTO_COLLAPSE_MS = 700;
const STRIP_LIMIT = 2;
const announced = new Set(["completed", "failed", "interrupted", "cancelled", "waiting_user", "waiting_resource"]);

export const Activity = memo(function Activity({
  snapshot,
  defaultExpanded = false,
  availableHeight,
  onReadingChange,
  readingTranscript = false,
  onViewAnswer,
  onOpenComputer,
  disclosure,
  onDisclosureChange,
  wrapProse,
  expired: expiredWait = false,
}: {
  snapshot: Snapshot;
  defaultExpanded?: boolean;
  availableHeight?: number;
  onReadingChange?: ReadingChange;
  readingTranscript?: boolean;
  onViewAnswer?: (offset: number) => void;
  /** Opens the live Computer view; shown as a pill while a computer step runs. */
  onOpenComputer?: () => void;
  /** Optional external owner of block/group disclosure (survives list recycling); keyed by block or row id. */
  disclosure?: Record<string, boolean | undefined>;
  onDisclosureChange?: (id: string, open: boolean | undefined) => void;
  /** Bot chats: public reply text sits in the Bot's bubble; the process stays outside it. */
  wrapProse?: (content: ReactNode, key: string) => ReactNode;
  /** The run's wait expired (recorded decision); also read from the snapshot's own decisions. */
  expired?: boolean;
}) {
  useI18n();
  const status = snapshot.status;
  const expired = expiredWait || runEnd(status, snapshot.decisions) === "expired";
  const completed = status === "completed";
  const live = isLiveRunStatus(status);
  const view = useMemo(() => projectRun(snapshot), [snapshot]);
  const entries = view.entries;

  // Reading retention: an explicit reading choice made before completion holds the unfolded layout.
  const [manualReading, setManualReading] = useState(defaultExpanded);
  const [heldAtCompletion, setHeldAtCompletion] = useState(false);
  const wasCompleted = useRef(completed);
  const retainHistory = heldAtCompletion || (completed && !wasCompleted.current && (manualReading || readingTranscript));
  useEffect(() => {
    if (completed && !wasCompleted.current) setHeldAtCompletion(manualReading || readingTranscript);
    wasCompleted.current = completed;
  }, [completed, manualReading, readingTranscript]);

  const plan = useMemo(() => planTranscript(entries, status), [entries, status]);
  // Held: keep each block and interim reply where it was (no fold, no live tail) until the reader asks for the answer.
  const layout = useMemo(() => retainHistory ? planTranscript(entries, undefined) : plan, [entries, plan, retainHistory]);
  const known = useRef(new Map<string, TranscriptItem>());
  const items = useMemo(() => stabiliseTranscript(layout.items, known.current), [layout.items]);
  useEffect(() => { known.current = new Map(items.map((item) => [item.key, item])); }, [items]);
  const canFold = plan.canRollUp;

  // One clock per run, so a row keeps its timing when the plan regroups it into another block.
  const clockRef = useRef<EntryClock | null>(null);
  const clock = useMemo(() => {
    clockRef.current ??= createEntryClock(entries);
    return updateEntryClock(clockRef.current, entries);
  }, [entries]);

  // Disclosure store: blocks and groups (external when provided) and step bodies.
  const [ownDisclosure, setOwnDisclosure] = useState<Record<string, boolean | undefined>>({});
  const rowOpen = disclosure ?? ownDisclosure;
  const setRowOpen = useCallback((id: string, open: boolean | undefined) => {
    setOwnDisclosure((previous) => previous[id] === open ? previous : { ...previous, [id]: open });
    onDisclosureChange?.(id, open);
  }, [onDisclosureChange]);
  const [stepExpansion, setStepExpansion] = useState<Record<string, StepExpansion>>({});
  const changeStepExpansion = useCallback((id: string, next: StepExpansion) => {
    setStepExpansion((previous) => previous[id]?.open === next.open && previous[id]?.technical === next.technical ? previous : { ...previous, [id]: next });
  }, []);
  const onRowOpenChange = useCallback((id: string, open: boolean) => {
    setRowOpen(id, open);
    setManualReading(open);
    onReadingChange?.(open, open);
  }, [onReadingChange, setRowOpen]);
  const rowDisclosure: RowDisclosure = useMemo(() => ({ stepExpansion, onStepExpansionChange: changeStepExpansion, rowOpen, onRowOpenChange }),
    [changeStepExpansion, onRowOpenChange, rowOpen, stepExpansion]);

  const onDetailReading = useCallback<ReadingChange>((reading, interaction) => {
    if (interaction) setManualReading(true);
    onReadingChange?.(reading, interaction);
  }, [onReadingChange]);

  // Major status transitions are announced once; history mounts silently.
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === status) return;
    lastStatus.current = status;
    if (announced.has(status)) announce(runLabel(snapshot));
  }, [snapshot, status]);

  const answerOffset = useRef(0);
  const answerRequested = useRef(false);
  const firstAnswer = plan.answers[0]?.id;
  const viewAnswer = useCallback(() => {
    void haptics.tap();
    setHeldAtCompletion(false);
    setManualReading(false);
    for (const [id, open] of Object.entries(rowOpen)) if (open !== undefined) setRowOpen(id, undefined);
    onReadingChange?.(false);
    answerRequested.current = true;
    onViewAnswer?.(answerOffset.current);
  }, [onReadingChange, onViewAnswer, rowOpen, setRowOpen]);

  const primary = [...items].reverse().find((item) => item.kind === "process")?.key;
  const firstBlock = items.find((item) => item.kind === "process")?.key;
  const failureMessage = snapshot.error || snapshot.error_code || status === "failed" || status === "interrupted"
    ? userFacingRunError(snapshot.error, Boolean(snapshot.artifacts?.length), snapshot.error_code) : "";
  const maxHeight = processPanelLimit(availableHeight);

  return (
    <View style={styles.activity}>
      {items.map((item) => {
        if (item.kind === "prose") {
          const text = <PublicText key={item.key} entry={item.entry} active={item.streaming} files={snapshot.artifacts} onReadingChange={onDetailReading}
            onLayout={item.entry.id === firstAnswer ? (offset) => {
              answerOffset.current = offset;
              if (answerRequested.current) { answerRequested.current = false; onViewAnswer?.(offset); }
            } : undefined} />;
          return wrapProse ? <Fragment key={item.key}>{wrapProse(text, item.key)}</Fragment> : text;
        }
        const tail = item.role === "tail";
        const blockLive = (item.role === "live" || tail) && live;
        const wholeRun = item.role === "folded" || tail || (item.role === "live" && item.key === firstBlock);
        const range = wholeRun ? { createdAt: snapshot.created_at, updatedAt: snapshot.updated_at } : blockTimeRange(item.entries, clock);
        return (
          <ProcessBlock
            key={item.key}
            id={item.key}
            entries={item.entries}
            headerEntries={tail ? plan.ordered : undefined}
            status={item.role === "settled" ? "completed" : status}
            expired={expired}
            active={blockLive}
            waitingKind={snapshot.waiting_input?.kind}
            resource={snapshot.resource}
            createdAt={range.createdAt}
            updatedAt={range.updatedAt}
            clock={clock}
            maxHeight={maxHeight}
            chosen={rowOpen[item.key] ?? (defaultExpanded && item.key === primary ? true : undefined)}
            onToggle={(open) => {
              void haptics.tap();
              setRowOpen(item.key, open);
              setManualReading(open);
              onReadingChange?.(open, open);
            }}
            onReadingChange={onDetailReading}
            rows={rowDisclosure}
            onOpenComputer={onOpenComputer}
            accessory={item.key === firstBlock && canFold && retainHistory ? <ViewAnswer onPress={viewAnswer} /> : null}
          />
        );
      })}
      {failureMessage ? <ErrorBanner message={failureMessage} style={styles.error} /> : null}
    </View>
  );
});

// ---- view answer -----------------------------------------------------------------------------------------------------

function ViewAnswer({ onPress }: { onPress: () => void }) {
  useI18n();
  const theme = useTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("process.viewAnswer")}
      onPress={onPress}
      hitSlop={{ top: 4, bottom: 4 }}
      style={({ pressed }) => [styles.answerLink, { gap: theme.space["1"], minHeight: theme.control.touch, paddingHorizontal: theme.space["2"], borderRadius: theme.radius.md, backgroundColor: pressed ? theme.colors.hover : undefined }]}
    >
      <AppText size={theme.type.sm} style={{ color: theme.colors.muted, fontFamily: uiFont(theme) }}>{t("process.viewAnswer")}</AppText>
      <ArrowDown size={12} strokeWidth={2} color={theme.colors.muted} />
    </Pressable>
  );
}

// ---- public prose ----------------------------------------------------------------------------------------------------

const PublicText = memo(function PublicText({ entry, active, files, onReadingChange, onLayout }: {
  entry: ProcessEntry; active: boolean; files?: Artifact[]; onReadingChange?: ReadingChange; onLayout?: (offset: number) => void;
}) {
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (hold.current !== null) clearTimeout(hold.current); }, []);
  const release = () => { if (hold.current !== null) clearTimeout(hold.current); hold.current = null; };
  return (
    <View collapsable={false} style={styles.publicText} onLayout={onLayout ? (event) => onLayout(event.nativeEvent.layout.y) : undefined}
      onTouchStart={() => {
        release();
        hold.current = setTimeout(() => { hold.current = null; onReadingChange?.(true, true); }, 350);
      }}
      onTouchEnd={release}
      onTouchCancel={release}>
      <ArtifactMarkdown content={entry.text ?? ""} files={files} streaming={active} />
    </View>
  );
});

// ---- process block ---------------------------------------------------------------------------------------------------

type BlockProps = {
  id: string;
  entries: ProcessEntry[];
  headerEntries?: ProcessEntry[];
  status: Snapshot["status"];
  /** A cancelled run whose wait expired reads as expired, not stopped. */
  expired?: boolean;
  active: boolean;
  waitingKind?: NonNullable<Snapshot["waiting_input"]>["kind"];
  resource?: string;
  createdAt?: string;
  updatedAt?: string;
  clock: EntryClock;
  maxHeight: number;
  /** The reader's own choice for this block; undefined follows the automatic policy. */
  chosen?: boolean;
  onToggle: (open: boolean) => void;
  onReadingChange: ReadingChange;
  rows: RowDisclosure;
  onOpenComputer?: () => void;
  accessory?: ReactNode;
};

const ProcessBlock = memo(function ProcessBlock({
  id, entries, headerEntries, status, expired = false, active, waitingKind, resource, createdAt, updatedAt, clock, maxHeight,
  chosen, onToggle, onReadingChange, rows: disclosure, onOpenComputer, accessory,
}: BlockProps) {
  useI18n();
  const theme = useTokens();
  const rows = useMemo(() => groupProcessEntries(entries.filter((entry) => processHasContent([entry]))), [entries]);
  const hasRows = rows.length > 0;
  const terminal = status === "failed" || status === "interrupted" || status === "cancelled";
  // Failed and stopped headers carry their status sentence only: no duration, no count.
  const durationMs = terminal ? null : processElapsedMilliseconds(createdAt, updatedAt, false, 0);
  const header = useMemo(() => describeHeader({ status, active, entries: headerEntries ?? entries, waitingKind, resource, durationMs, expired }),
    [active, durationMs, entries, expired, headerEntries, resource, status, waitingKind]);

  // Automatic policy: open while working; a completed block closes 0.7s later; terminal blocks never fold away.
  const wantOpen = active && hasRows;
  const [auto, setAuto] = useState(wantOpen);
  useEffect(() => {
    if (wantOpen) { setAuto(true); return; }
    if (!auto || status !== "completed") return;
    const timer = setTimeout(() => setAuto(false), AUTO_COLLAPSE_MS);
    return () => clearTimeout(timer);
  }, [wantOpen, status]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = hasRows && (chosen ?? auto);
  const peek = active && chosen !== true;
  const visibleRows = peek ? rows.slice(-1) : rows;
  const computerRunning = active && Boolean(onOpenComputer) && entries.some((entry) => entry.step?.status === "running" && entry.step.name.startsWith("computer_"));

  return (
    <View style={styles.block}>
      <View style={[styles.headerRow, { gap: theme.space["2"] }]}>
        <BlockHeader header={header} active={active} open={open} hasRows={hasRows} createdAt={createdAt} updatedAt={updatedAt}
          onPress={hasRows ? () => onToggle(!open) : undefined} />
        {accessory}
      </View>
      {computerRunning ? <ComputerPill onPress={onOpenComputer!} /> : null}
      {open ? (
        <ProcessViewport maxHeight={maxHeight} onReadingChange={onReadingChange}>
          {visibleRows.map((row) => {
            const enter = !clock.initial.has(row.id);
            if (row.kind === "tools") {
              return <ToolGroupRow key={row.id} id={row.id} entries={row.entries} live={active} peek={peek} enter={enter} clock={clock} maxHeight={maxHeight} {...disclosure} />;
            }
            const entry = row.entry;
            if (entry.kind === "reasoning") return <ThinkingRow key={row.id} entry={entry} active={active} time={clock.times.get(entry.id)} enter={enter} maxHeight={maxHeight} />;
            if (entry.kind === "tool" && entry.step) {
              return <StepRow key={row.id} step={entry.step} time={clock.times.get(entry.id)} enter={enter} maxHeight={maxHeight}
                expansion={disclosure.stepExpansion[entry.step.id] ?? { open: false, technical: false }} onExpansionChange={disclosure.onStepExpansionChange} />;
            }
            return <ProgressRow key={row.id} entry={entry} enter={enter} />;
          })}
        </ProcessViewport>
      ) : null}
    </View>
  );
});

// ---- header ----------------------------------------------------------------------------------------------------------

function Indicator({ state, expired }: { state: HeaderState; expired: boolean }) {
  const theme = useTokens();
  if (state === "running") return <ProcessBars />;
  const icon = state === "done"
    ? <Check size={14} strokeWidth={2.2} color={theme.colors.muted} />
    : state === "failed"
      ? <CircleAlert size={14} strokeWidth={2} color={theme.colors.danger} />
      : state === "stopped" && expired
        ? <Clock size={13} strokeWidth={2} color={theme.colors.muted} />
      : state === "stopped"
        ? <Square size={11} strokeWidth={2} color={theme.colors.muted} fill={theme.colors.muted} />
        : <Hourglass size={13} strokeWidth={2} color={theme.colors.warn} />;
  return <View style={styles.indicator}><Pop key={state} animate={state === "done"}>{icon}</Pop></View>;
}

/** The running header clock ticks on its own, so the timeline never rerenders for it. */
function HeaderClock({ createdAt, updatedAt }: { createdAt?: string; updatedAt?: string }) {
  const theme = useTokens();
  const [mounted] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const elapsed = processElapsedMilliseconds(createdAt, updatedAt, true, now) ?? now - mounted;
  const label = formatProcessElapsed(elapsed);
  return (
    <AppText size={theme.type.xs} accessibilityLabel={t("process.elapsed", { duration: label })}
      style={{ color: theme.colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums"] }}>{label}</AppText>
  );
}

function BlockHeader({ header, active, open, hasRows, createdAt, updatedAt, onPress }: {
  header: HeaderModel; active: boolean; open: boolean; hasRows: boolean; createdAt?: string; updatedAt?: string; onPress?: () => void;
}) {
  const theme = useTokens();
  const lineHeight = Math.round(theme.type.ui * 1.5);
  const strip = header.state === "done" && !open ? stepFamilies(header.counted, Infinity) : [];
  const emphasis = header.state === "running" || header.state === "waiting";
  const settledSub = header.state === "done" && header.sub && !header.mono;
  const content = (
    <>
      <Indicator state={header.state} expired={header.id === "expired"} />
      <RollingLabel id={header.id} height={lineHeight} style={styles.labelSlot}>
        <AppText size={theme.type.ui} numberOfLines={1} style={{ flexShrink: 0, color: emphasis ? theme.colors.ink : theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{header.label}</AppText>
        {settledSub ? <AppText size={theme.type.ui} style={{ color: theme.colors.subtle, marginHorizontal: theme.space["1"] + 1 }}>·</AppText> : null}
        {header.sub ? (
          <AppText size={header.mono ? theme.type.xs : theme.type.ui} numberOfLines={1} ellipsizeMode="middle"
            style={{ flexShrink: 1, marginLeft: settledSub ? 0 : theme.space["2"], color: settledSub ? theme.colors.ink2 : theme.colors.muted, fontFamily: header.mono ? theme.fonts.monoRegular : uiFont(theme) }}>
            {header.sub}
          </AppText>
        ) : null}
      </RollingLabel>
      {strip.length ? (
        <View style={[styles.strip, { gap: 4 }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {strip.slice(0, STRIP_LIMIT).map((family) => <FamilyChip key={family} family={family} />)}
          {strip.length > STRIP_LIMIT ? <AppText size={theme.type.xs} style={{ color: theme.colors.subtle, fontVariant: ["tabular-nums"], fontFamily: uiFont(theme, "medium") }}>{`+${strip.length - STRIP_LIMIT}`}</AppText> : null}
        </View>
      ) : null}
      <View style={styles.spacer} />
      {header.queue
        ? <ComputerQueueDetails progress={header.queue} live={active} />
        : active
          ? <HeaderClock createdAt={createdAt} updatedAt={updatedAt} />
          : header.duration
            ? <AppText size={theme.type.xs} style={{ color: theme.colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums"] }}>{header.duration}</AppText>
            : null}
      {hasRows ? <Disclosure open={open} size={13} /> : null}
    </>
  );
  const style = [styles.header, { gap: theme.space["2"], minHeight: theme.control.touch, borderRadius: theme.radius.md }];
  if (!onPress) return <View accessibilityRole={active ? "summary" : undefined} style={style}>{content}</View>;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={[header.label, header.sub].filter(Boolean).join(" · ")}
      accessibilityState={{ expanded: open }}
      style={({ pressed }) => [...style, pressed && { backgroundColor: theme.colors.hover }]}
    >
      {content}
    </Pressable>
  );
}

function ComputerPill({ onPress }: { onPress: () => void }) {
  useI18n();
  const theme = useTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("computer.title")}
      onPress={() => { void haptics.tap(); onPress(); }}
      hitSlop={{ top: 6, bottom: 6 }}
      style={({ pressed }) => [styles.computer, {
        gap: theme.space["2"], paddingHorizontal: theme.space["3"], borderRadius: theme.radius.pill,
        borderColor: theme.colors.line, backgroundColor: pressed ? theme.colors.hover : theme.colors.raised, marginLeft: 26,
      }]}
    >
      <MonitorPlay size={13} strokeWidth={2} color={theme.colors.ink2} />
      <AppText size={theme.type.sm} style={{ color: theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{t("computer.title")}</AppText>
    </Pressable>
  );
}

// ---- viewport --------------------------------------------------------------------------------------------------------

function ProcessViewport({ maxHeight, children, onReadingChange }: { maxHeight: number; children: ReactNode; onReadingChange?: ReadingChange }) {
  useI18n();
  const theme = useTokens();
  const scroll = useRef<ScrollViewInstance>(null);
  const follow = useRef(true);
  const interacting = useRef(false);
  const frame = useRef<number | null>(null);
  const settleFrame = useRef<number | null>(null);
  const metrics = useRef({ content: 0, viewport: 0, offset: 0 });
  const reading = useRef(true);
  const readingCallback = useRef(onReadingChange);
  readingCallback.current = onReadingChange;
  const [showTail, setShowTail] = useState(false);
  function notifyReading(next: boolean, interaction = false) {
    if (reading.current === next && !interaction) return;
    reading.current = next;
    readingCallback.current?.(next, interaction);
  }
  useEffect(() => {
    readingCallback.current?.(true);
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
      readingCallback.current?.(false);
    };
  }, []);
  const scheduleFollow = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (follow.current && !interacting.current) {
        scroll.current?.scrollToEnd({ animated: false });
        if (processNearBottom(metrics.current.offset, metrics.current.content, metrics.current.viewport)) notifyReading(false);
      }
    });
  };
  const updatePosition = (event: NativeScrollEvent) => {
    metrics.current = { offset: event.contentOffset.y, content: event.contentSize.height, viewport: event.layoutMeasurement.height };
    const bottom = processNearBottom(metrics.current.offset, metrics.current.content, metrics.current.viewport);
    if (frame.current !== null && follow.current && !interacting.current) return;
    follow.current = bottom;
    notifyReading(interacting.current || !bottom);
    setShowTail((previous) => previous === !bottom ? previous : !bottom);
  };
  const beginInteraction = () => {
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    settleFrame.current = null;
    interacting.current = true;
    follow.current = false;
    notifyReading(true, true);
  };
  const endInteraction = () => {
    interacting.current = false;
    // A tap can expand a tool before native layout reports its new content size.
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    settleFrame.current = requestAnimationFrame(() => {
      settleFrame.current = requestAnimationFrame(() => {
        settleFrame.current = null;
        if (interacting.current) return;
        const bottom = processNearBottom(metrics.current.offset, metrics.current.content, metrics.current.viewport);
        follow.current = bottom;
        notifyReading(!bottom);
        setShowTail(!bottom);
      });
    });
  };
  return (
    <View style={[styles.viewport, { maxHeight }]}>
      <ScrollView
        ref={scroll}
        {...nestedScrollProps}
        style={{ maxHeight, flexGrow: 0 }}
        contentContainerStyle={[styles.viewportBody, { gap: 2 }]}
        showsVerticalScrollIndicator
        scrollEventThrottle={32}
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        onTouchStart={beginInteraction}
        onTouchEnd={endInteraction}
        onTouchCancel={endInteraction}
        onScrollBeginDrag={beginInteraction}
        onScrollEndDrag={(event) => { interacting.current = false; updatePosition(event.nativeEvent); }}
        onMomentumScrollBegin={beginInteraction}
        onMomentumScrollEnd={(event) => { interacting.current = false; updatePosition(event.nativeEvent); }}
        onScroll={(event) => updatePosition(event.nativeEvent)}
        onLayout={(event) => { metrics.current.viewport = event.nativeEvent.layout.height; scheduleFollow(); }}
        onContentSizeChange={(_width, height) => {
          metrics.current.content = height;
          if (follow.current && !interacting.current) scheduleFollow();
          else {
            const bottom = processNearBottom(metrics.current.offset, height, metrics.current.viewport);
            notifyReading(interacting.current || !bottom);
            setShowTail(!bottom);
          }
        }}
      >
        {children}
      </ScrollView>
      {showTail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("process.latestProgress")}
          hitSlop={7}
          onPress={() => {
            void haptics.tap();
            follow.current = true;
            interacting.current = false;
            notifyReading(false);
            setShowTail(false);
            scroll.current?.scrollToEnd({ animated: false });
          }}
          style={[styles.tail, { backgroundColor: theme.colors.raised, borderColor: theme.colors.line, borderRadius: theme.radius.pill, boxShadow: theme.shadow.card }]}
        >
          <ArrowDown size={13} strokeWidth={2} color={theme.colors.ink} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  activity: { marginBottom: 10 },
  publicText: { paddingTop: 4 },
  block: { marginBottom: 6 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  header: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", marginLeft: -5, paddingLeft: 5, paddingRight: 6 },
  indicator: { width: 18, height: 18, alignItems: "center", justifyContent: "center" },
  labelSlot: { flexShrink: 1 },
  strip: { flexDirection: "row", alignItems: "center" },
  spacer: { flex: 1, minWidth: 4 },
  answerLink: { flexDirection: "row", alignItems: "center" },
  computer: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", minHeight: 32, borderWidth: StyleSheet.hairlineWidth, marginBottom: 4 },
  viewport: { position: "relative" },
  viewportBody: { paddingVertical: 4, paddingRight: 4 },
  tail: { position: "absolute", bottom: 7, right: 8, width: 30, height: 30, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  error: { marginTop: 8 },
});
