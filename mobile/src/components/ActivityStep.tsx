import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View, type NativeScrollEvent, type ScrollViewInstance } from "react-native";
import type { ProcessEntry, Step } from "../lib/types";
import { computerQueueProgress } from "../../../shared/conversation/computerQueue";
import { formatReasoningText, isToolFailure, toolNeedsUser } from "../../../shared/conversation/projection";
import type { EntryClock, EntryTime } from "../../../shared/conversation/entryClock";
import { formatStepDuration, lastMatching, stepFamilies, stepState, toolInfo, toolSubject, type ToolFamily } from "../../../shared/conversation/tools";
import { computerQueueLabel, formatProcessElapsed, processT } from "../../../shared/i18n/process";
import { t, useI18n } from "../lib/i18n";
import { haptics } from "../lib/haptics";
import { EdgeFade, uiFont, useTokens } from "../ui/Primitives";
import { AppText } from "./ScreenChrome";
import { Markdown } from "./Markdown";
import { ComputerQueueDetails } from "./ComputerQueueDetails";
import { Appear, Disclosure, RollingLabel } from "./ProcessBars";
import { FamilyChip, ProcessToolTile, RowWash } from "./ProcessToolTile";
import { ToolBody } from "./ProcessToolBodies";
import { botIdentity, useBotChat } from "../bots/chat/context";
import { BotAvatar } from "../bots/BotAvatar";

/* One owner for process rows: a tool step, a group of executed steps, a thinking row and an interim reply inside a
   folded rail. Rows read shared presentation (tools.ts, processRows.ts) and keep their own disclosure in the caller's
   store, so a recycled or regrouped row reopens exactly as the reader left it. */

export type StepExpansion = { open: boolean; technical: boolean };
const collapsedStep: StepExpansion = { open: false, technical: false };

export type RowDisclosure = {
  /** Steps' body/technical state, keyed by step id. */
  stepExpansion: Record<string, StepExpansion>;
  onStepExpansionChange: (id: string, expansion: StepExpansion) => void;
  /** Group/reasoning open state, keyed by row id; undefined means "follow the automatic policy". */
  rowOpen: Record<string, boolean | undefined>;
  onRowOpenChange: (id: string, open: boolean) => void;
};

/** Shared props of every bounded scroller in the process area (they must never take the composer's keyboard). */
export const nestedScrollProps = {
  nestedScrollEnabled: true,
  directionalLockEnabled: true,
  keyboardShouldPersistTaps: "always",
  keyboardDismissMode: "none",
} as const;

// ---- durations -------------------------------------------------------------------------------------------------------

function StepDuration({ step, time }: { step: Step; time?: EntryTime }) {
  const theme = useTokens();
  const running = step.status === "running";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || !time) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [running, time]);
  const ms = running ? (time ? now - time.t0 : null) : step.duration_ms ?? (time?.t1 !== undefined ? time.t1 - time.t0 : null);
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  return (
    <AppText size={theme.type.xs} style={{ color: theme.colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums"] }}>
      {formatStepDuration(ms)}
    </AppText>
  );
}

// ---- tool step -------------------------------------------------------------------------------------------------------

export const StepRow = memo(function StepRow({ step, expansion, onExpansionChange, time, enter = false, maxHeight }: {
  step: Step;
  expansion?: StepExpansion;
  onExpansionChange?: (id: string, expansion: StepExpansion) => void;
  time?: EntryTime;
  enter?: boolean;
  maxHeight?: number;
}) {
  useI18n();
  const theme = useTokens();
  const [local, setLocal] = useState<StepExpansion>(collapsedStep);
  const current = expansion ?? local;
  const change = (patch: Partial<StepExpansion>) => {
    const next = { ...current, ...patch };
    if (!expansion) setLocal(next);
    onExpansionChange?.(step.id, next);
  };
  const info = toolInfo(step.name);
  const queue = computerQueueProgress(step);
  const state = stepState(step);
  const running = state === "running";
  const needsUser = toolNeedsUser(step);
  const failed = isToolFailure(step);
  // A peer request reads as who it went to, with that Bot's avatar, not as a generic tool tile.
  const chat = useBotChat();
  const peerId = step.name === "bot_message_send" && typeof step.arguments?.bot_id === "string" ? step.arguments.bot_id : "";
  const peer = chat && peerId ? botIdentity(chat, peerId, t("bot.anotherBot")) : null;
  const label = peer ? t("bot.message", { name: peer.name }) : queue ? computerQueueLabel(queue) : running ? info.running : info.label;
  const subject = queue || peer ? "" : toolSubject(step);
  return (
    <Appear animate={enter}>
      <View collapsable={false} style={styles.step}>
        <RowWash active={running} />
        <Pressable
          onPress={() => { void haptics.tap(); change({ open: !current.open }); }}
          accessibilityRole="button"
          accessibilityState={{ expanded: current.open }}
          style={[styles.stepHeader, { gap: theme.space["2"], minHeight: theme.control.touch }]}
        >
          <View style={styles.tileSlot}>{peer
            ? <BotAvatar bot={peer} size={22} busy={running} life={running ? "live" : "static"} />
            : <ProcessToolTile family={info.kind} state={state} name={step.name} />}</View>
          <View style={styles.stepText}>
            <View style={[styles.heading, { gap: theme.space["2"] }]}>
              <AppText size={theme.type.ui} numberOfLines={1} style={{ flexShrink: 1, color: running ? theme.colors.ink : theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
              {needsUser ? <AppText size={theme.type.xs} style={{ color: theme.colors.warnInk }}>{t("process.needsUser")}</AppText> : null}
              {failed ? <AppText size={theme.type.xs} style={{ color: theme.colors.danger }}>{t("common.failed")}</AppText> : null}
            </View>
            {queue ? <ComputerQueueDetails progress={queue} live={step.status === "running"} /> : null}
            {subject ? (
              <AppText size={theme.type.xs} numberOfLines={1} ellipsizeMode="middle" style={{ color: theme.colors.muted, fontFamily: theme.fonts.monoRegular }}>
                {subject}
              </AppText>
            ) : null}
          </View>
          <StepDuration step={step} time={time} />
          <Disclosure open={current.open} size={12} />
        </Pressable>
        {current.open ? (
          <View style={[styles.stepBody, { paddingLeft: 22 + theme.space["2"] }]}>
            <ToolBody step={step} family={info.kind} queue={queue} needsUser={needsUser} failed={failed}
              technical={current.technical} onTechnicalChange={(technical) => change({ technical })} maxHeight={maxHeight} />
          </View>
        ) : null}
      </View>
    </Appear>
  );
});

// ---- group -----------------------------------------------------------------------------------------------------------

export const ToolGroupRow = memo(function ToolGroupRow({ id, entries, live, peek, enter, clock, maxHeight, ...disclosure }: {
  id: string; entries: ProcessEntry[]; live: boolean; peek: boolean; enter: boolean; clock: EntryClock; maxHeight?: number;
} & RowDisclosure) {
  useI18n();
  const theme = useTokens();
  const steps = useMemo(() => entries.flatMap((entry) => entry.step ? [entry.step] : []), [entries]);
  const running = live ? lastMatching(steps, (step) => step.status === "running") : undefined;
  const chosen = disclosure.rowOpen[id];
  // A new step joining the group must not fold the detail the reader already opened inside it.
  const open = chosen ?? (steps.some((step) => disclosure.stepExpansion[step.id]?.open) || (peek && Boolean(running)));
  const newestOnly = chosen === undefined && peek;
  const families: ToolFamily[] = stepFamilies(steps, Infinity);
  const label = running ? processT("process.group.running", { count: steps.length }) : processT("process.group.done", { count: steps.length });
  const visible = newestOnly ? entries.slice(-1) : entries;
  return (
    <Appear animate={enter}>
      <View collapsable={false} style={styles.step}>
        <RowWash active={Boolean(running)} />
        <Pressable
          onPress={() => { void haptics.tap(); disclosure.onRowOpenChange(id, !open); }}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: open }}
          style={[styles.stepHeader, { gap: theme.space["2"], minHeight: theme.control.touch }]}
        >
          <View style={styles.tileSlot}><ProcessToolTile family="group" state={running ? "running" : "done"} /></View>
          <View style={styles.stepText}>
            <AppText size={theme.type.ui} numberOfLines={1} style={{ color: running ? theme.colors.ink : theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
            {running ? (
              <AppText size={theme.type.xs} numberOfLines={1} ellipsizeMode="middle" style={{ color: theme.colors.muted, fontFamily: theme.fonts.monoRegular }}>
                {toolSubject(running) || toolInfo(running.name).running}
              </AppText>
            ) : !open ? (
              <View style={[styles.heading, { gap: 4, paddingTop: 2 }]}>
                {families.slice(0, 4).map((family) => <FamilyChip key={family} family={family} />)}
                {families.length > 4 ? <AppText size={theme.type.xs} style={{ color: theme.colors.subtle, fontVariant: ["tabular-nums"] }}>{`+${families.length - 4}`}</AppText> : null}
              </View>
            ) : null}
          </View>
          <Disclosure open={open} size={12} />
        </Pressable>
        {open ? (
          <View style={[styles.groupBody, { borderLeftColor: theme.colors.line, marginLeft: 10, paddingLeft: theme.space["2"] }]}>
            <ScrollView {...nestedScrollProps} style={{ maxHeight: Math.min(360, maxHeight ?? 360), flexGrow: 0 }}>
              {visible.map((entry) => entry.step ? (
                <StepRow key={entry.id} step={entry.step} time={clock.times.get(entry.id)} enter={!clock.initial.has(entry.id)} maxHeight={maxHeight}
                  expansion={disclosure.stepExpansion[entry.step.id] ?? collapsedStep} onExpansionChange={disclosure.onStepExpansionChange} />
              ) : null)}
            </ScrollView>
          </View>
        ) : null}
      </View>
    </Appear>
  );
});

// ---- thinking --------------------------------------------------------------------------------------------------------

export const ThinkingRow = memo(function ThinkingRow({ entry, active, time, enter, maxHeight }: {
  entry: ProcessEntry; active: boolean; time?: EntryTime; enter: boolean; maxHeight?: number;
}) {
  useI18n();
  const theme = useTokens();
  const reasoning = entry.reasoning;
  const content = reasoning ? formatReasoningText(reasoning.text) : "";
  const streaming = active && Boolean(reasoning && !reasoning.done);
  const lineHeight = Math.round(theme.type.sm * 1.62);
  const liveHeight = lineHeight * 5 + 4;
  const scroll = useRef<ScrollViewInstance>(null);
  const pinned = useRef(true);
  if (!content.trim()) return null;
  const duration = time?.t1 !== undefined ? formatProcessElapsed(time.t1 - time.t0) : "";
  const label = streaming ? processT("process.thinking") : duration ? processT("process.thoughtFor", { duration }) : processT("process.thought");
  const onScroll = (event: NativeScrollEvent) => {
    pinned.current = event.contentSize.height - event.contentOffset.y - event.layoutMeasurement.height <= 12;
  };
  return (
    <Appear animate={enter}>
      <View collapsable={false} style={styles.step}>
        <View style={[styles.stepHeader, { gap: theme.space["2"], minHeight: theme.control.row }]}>
          <View style={styles.tileSlot}><ProcessToolTile family="reasoning" state={streaming ? "running" : "done"} name="" /></View>
          <RollingLabel id={streaming ? "thinking" : "thought"} height={lineHeight}>
            <AppText size={theme.type.ui} style={{ color: streaming ? theme.colors.ink : theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>{label}</AppText>
          </RollingLabel>
        </View>
        <View style={[styles.thinkBox, { marginLeft: 10, paddingLeft: theme.space["3"], borderLeftColor: streaming ? theme.colors.accentLine : theme.colors.lineStrong }]}>
          <ScrollView
            ref={scroll}
            {...nestedScrollProps}
            style={streaming ? { height: liveHeight, maxHeight: Math.min(liveHeight, maxHeight ?? liveHeight), flexGrow: 0 } : { maxHeight: Math.min(340, maxHeight ?? 340), flexGrow: 0 }}
            scrollEventThrottle={32}
            onScroll={(event) => onScroll(event.nativeEvent)}
            onContentSizeChange={() => { if (streaming && pinned.current) scroll.current?.scrollToEnd({ animated: false }); }}
            showsVerticalScrollIndicator={!streaming}
          >
            <Markdown compact content={content} streaming={streaming} />
          </ScrollView>
          {streaming ? <EdgeFade edge="top" height={Math.round(liveHeight * 0.38)} /> : null}
        </View>
      </View>
    </Appear>
  );
});

// ---- interim reply inside a folded rail ------------------------------------------------------------------------------

export const ProgressRow = memo(function ProgressRow({ entry, enter }: { entry: ProcessEntry; enter: boolean }) {
  const theme = useTokens();
  if (!entry.text?.trim()) return null;
  return (
    <Appear animate={enter}>
      <View collapsable={false} style={[styles.progress, { marginLeft: 10, paddingLeft: theme.space["3"], borderLeftColor: theme.colors.line }]}>
        <Markdown compact content={entry.text} />
      </View>
    </Appear>
  );
});

const styles = StyleSheet.create({
  step: { position: "relative" },
  stepHeader: { flexDirection: "row", alignItems: "center", paddingVertical: 4, paddingRight: 4 },
  tileSlot: { width: 26, height: 26, alignItems: "center", justifyContent: "center" },
  stepText: { flex: 1, minWidth: 0, justifyContent: "center" },
  heading: { flexDirection: "row", alignItems: "center" },
  stepBody: { paddingRight: 2 },
  groupBody: { borderLeftWidth: StyleSheet.hairlineWidth },
  thinkBox: { borderLeftWidth: 2, marginBottom: 6, position: "relative" },
  progress: { borderLeftWidth: StyleSheet.hairlineWidth, paddingVertical: 2, marginBottom: 4 },
});
