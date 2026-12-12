import {
  Animated,
  AnimatedValue,
  Easing,
  Scroll,
  Text,
  View,
  cleanup,
  effect,
  openUrl,
  reduceMotion,
  signal,
  token,
  untracked,
  windowSize,
  type ScrollRef,
} from "nsh";
import { Button as BaseButton, Collapsible } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { isNativeMobile } from "../lib/displayPreferences";
import { lookMetrics } from "../lib/state";
import { toolTileTokens } from "../theme/looks";
import { Icon, type IconName } from "./Icon";
import { Badge, Button, Card, InputField, SkeletonRow } from "./primitives";

// ── Shared View-Model Types (mirroring crates/ochi-client-core/src/view_model.rs) ──

export type StepMotion =
  | "caret"
  | "sweep"
  | "lines"
  | "ripple"
  | "twinkle"
  | "nudge"
  | "glow"
  | "stack"
  | "pulse";

export type StepVisualState = "running" | "done" | "error" | "waiting" | "cancelled";

export type ToolFamily =
  | "terminal"
  | "files"
  | "search"
  | "browser"
  | "computer"
  | "image"
  | "tool"
  | "ask";

export interface HeaderModel {
  id: string;
  state: "running" | "waiting" | "done" | "failed" | "stopped" | "expired";
  label: string;
  sub: string;
  mono: boolean;
  counted_tools: number;
  families: ToolFamily[];
  duration: string;
}

export type ProcessItemView =
  | { kind: "progress"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string; done: boolean; motion: StepMotion }
  | {
      kind: "tool";
      id: string;
      name: string;
      label: string;
      running_label: string;
      subject: string;
      family: ToolFamily;
      hue: number;
      motion: StepMotion;
      state: StepVisualState;
      queue?: ComputerQueueProgress;
      duration_label?: string;
      screenshot_artifact_id?: string;
      arguments?: unknown;
      output?: string;
      outcome?: "success" | "failure" | "needs_user" | "not_executed";
    };

export type ProcessRowView =
  | { kind: "entry"; id: string; item: ProcessItemView }
  | { kind: "tool_group"; id: string; count: number; motion: StepMotion; items: ProcessItemView[] };

interface ResourceQueueSample {
  active_wait_ms: number;
  waiting_ahead: number;
  observed_at?: string;
}

type ComputerQueueProgress = { resource: "desktop" | "project" } & (
  | { status: "acquired" }
  | ({ status: "waiting" | "paused" } & ResourceQueueSample)
);

export interface ApprovalFieldView {
  key: string;
  label: string;
  value: string;
  kind: "text" | "json" | "empty";
  long: boolean;
}

export interface ApprovalRequestView {
  tool: string;
  action: string;
  fields: ApprovalFieldView[];
  raw: string;
}

export interface WaitingCardView {
  checkpoint_id: string;
  kind: "approval" | "question" | "uncertain" | "computer_permission";
  question: string;
  options?: string[];
  renewed: boolean;
  expires_at?: string;
  approval?: ApprovalRequestView;
}

export interface DecisionReceiptView {
  checkpoint_id: string;
  kind: string;
  outcome: string;
  receipt_text: string;
  at: string;
}

export interface SearchSourceItem {
  url: string;
  title?: string;
  host?: string;
  monogram?: string;
  count?: number;
}

export interface InstructionReceiptItem {
  dto: {
    id: string;
    content: string;
    canonical_seq?: number | null;
    queued_run_id?: string | null;
  };
  status: string;
}

// ── Duration Helper ──────────────────────────────────────────────────────────

function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) {
    return t("chat.message.seconds", { n: totalSec });
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return t("chat.message.minutes", { m, s });
}

export function ResourceQueueCard(props: {
  progress: ComputerQueueProgress;
  manual?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
}) {
  const now = signal(Date.now());
  const active = () => props.progress.status === "waiting";
  const paused = () => props.progress.status === "paused";
  const project = () => props.progress.resource === "project";
  const title = () => {
    if (props.manual) return t("computer.queuedTitle");
    if (paused()) return t(project() ? "computer.workspace.paused" : "computer.paused");
    if (active()) return t(project() ? "computer.workspace.waiting" : "computer.waiting");
    return t(project() ? "computer.workspace.acquired" : "computer.acquired");
  };
  const ahead = () => props.progress.status === "acquired" ? 0 : props.progress.waiting_ahead;
  const position = () => ahead() === 0 ? t("computer.queueNext") : t(
    ahead() === 1 ? "computer.ahead.one" : "computer.ahead.other", { count: ahead() },
  );
  const elapsed = () => {
    const sample = props.progress;
    if (sample.status === "acquired") return "";
    const observed = sample.observed_at ? Date.parse(sample.observed_at) : NaN;
    const extra = active() && Number.isFinite(observed) ? Math.max(0, now() - observed) : 0;
    return formatElapsedDuration(sample.active_wait_ms + extra);
  };
  effect(() => {
    if (!active()) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 500);
    return () => clearInterval(timer);
  });

  return (
    <View class="gap-2 rounded-(--radius-md) border border-border bg-raised px-3 py-2.5">
      <View class="flex-row items-center gap-2">
        <View class="w-8 h-8 shrink-0 rounded-(--radius-sm) bg-sunken items-center justify-center">
          <Icon name={paused() ? "pause" : active() ? "clock" : "check"} size={16} tone={active() ? "warning" : "muted"} />
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{title()}</Text>
          <Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">
            {paused() ? t("computer.queuePausedHint") : active() ? position() : t("computer.queueReady")}
          </Text>
        </View>
        <If when={elapsed()}>
          <View class="shrink-0 items-end gap-0.5">
            <Text class="text-[11px] text-muted-foreground">{t("computer.queueWaited")}</Text>
            <Text class="text-xs font-mono text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{elapsed()}</Text>
          </View>
        </If>
      </View>
      <View class="flex-row items-center gap-2 rounded-(--radius-sm) bg-sunken px-2 py-1.5">
        <If when={active() && ahead() > 0}>
          <View class="flex-row items-center gap-1 shrink-0" accessibilityElementsHidden>
            {Array.from({ length: Math.min(ahead(), 3) }, () => <View class="h-2 w-2 rounded-(--radius-pill) bg-muted-foreground/40" />)}
            <If when={ahead() > 3}>
              <Text class="text-[11px] text-muted-foreground">{`+${ahead() - 3}`}</Text>
            </If>
          </View>
        </If>
        <Text class="text-xs font-medium text-primary">{t("computer.queueYou")}</Text>
        <Icon name="arrow-right" size={13} tone="muted" />
        <Icon name={project() ? "folder" : "monitor"} size={14} tone="muted" />
        <Text class="text-xs text-muted-foreground">{t(project() ? "computer.resProject" : "computer.resDesktop")}</Text>
      </View>
      <If when={active()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="flex-1 min-w-[120px] text-xs text-muted-foreground">
            {t(project() ? "computer.queueProjectFooter" : "computer.queueFooter")}
          </Text>
          <If when={props.onCancel}>
            <Button size="sm" variant="ghost" label={t("computer.cancelWait")} loading={props.cancelling} onPress={() => props.onCancel?.()} />
          </If>
        </View>
      </If>
    </View>
  );
}

// ── 4 Breathing ProcessBars ──────────────────────────────────────────────────

/**
 * Ochi's signature 4 breathing ProcessBars indicator.
 * Used exclusively in the process header while a run is active; static under reduced motion.
 */
export function ProcessBars(props: { active?: boolean; tone?: "primary" | "warning"; class?: string }) {
  const b0 = new AnimatedValue(0.45);
  const b1 = new AnimatedValue(0.85);
  const b2 = new AnimatedValue(0.6);
  const b3 = new AnimatedValue(0.35);

  effect(() => {
    if (!props.active || reduceMotion()) {
      b0.set(0.5);
      b1.set(0.85);
      b2.set(0.65);
      b3.set(0.45);
      return;
    }
    const breathe = (v: AnimatedValue, low: number, high: number, dur: number, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(v, { toValue: high, duration: dur, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(v, { toValue: low, duration: dur, easing: Easing.inOut(Easing.sin) }),
        ]),
      );

    const anims = [
      breathe(b0, 0.3, 0.95, 520, 0),
      breathe(b1, 0.4, 1.0, 480, 110),
      breathe(b2, 0.3, 0.92, 540, 220),
      breathe(b3, 0.28, 0.88, 500, 330),
    ];
    for (const a of anims) a.start();
    return () => {
      for (const a of anims) a.stop();
    };
  });

  const barColor = () => (props.tone === "warning" ? token("warning") : token("primary"));

  return (
    <View class={`flex-row items-center gap-[2px] h-3.5 ${props.class ?? ""}`}>
      {[b0, b1, b2, b3].map((val) => (
        <View
          style={{
            width: 2,
            height: 12,
            borderRadius: 999,
            backgroundColor: barColor(),
            transform: [{ scaleY: val }],
          }}
        />
      ))}
    </View>
  );
}

// ── Per-Family ToolTile with Family Motion (never rotates the tile box!) ─────

function familyIcon(family: ToolFamily | "reasoning" | "group"): IconName {
  switch (family) {
    case "terminal":
      return "terminal";
    case "files":
      return "file-text";
    case "search":
      return "search";
    case "browser":
      return "globe";
    case "computer":
      return "monitor";
    case "image":
      return "image";
    case "ask":
      return "help-circle";
    case "reasoning":
      return "brain";
    case "group":
      return "layers";
    default:
      return "wrench";
  }
}

export interface ToolTileProps {
  family: ToolFamily | "reasoning" | "group";
  motion?: StepMotion;
  state?: StepVisualState;
  size?: number;
  showDoneBadge?: boolean;
}

/**
 * Tool family icon tile. Keeps its family icon when running and plays that
 * family's purposeful micro-motion (caret blink, search sweep, browser ripple,
 * file lines, image twinkle, computer nudge, thinking glow, stack bob, soft pulse).
 * Never rotates the box. Static under reduced motion.
 */
export function ToolTile(props: ToolTileProps) {
  const size = () => props.size ?? 22;
  const isRunning = () => props.state === "running";
  const motion = () => props.motion ?? "pulse";

  const animOpacity = new AnimatedValue(1);
  const animShiftX = new AnimatedValue(0);
  const animShiftY = new AnimatedValue(0);
  const animScale = new AnimatedValue(1);

  effect(() => {
    if (!isRunning() || reduceMotion()) {
      animOpacity.set(1);
      animShiftX.set(0);
      animShiftY.set(0);
      animScale.set(1);
      return;
    }

    const m = motion();
    let anim: ReturnType<typeof Animated.loop>;

    if (m === "caret") {
      anim = Animated.loop(
        Animated.sequence([
          Animated.timing(animOpacity, { toValue: 0.25, duration: 420, easing: Easing.inOut(Easing.quad) }),
          Animated.timing(animOpacity, { toValue: 1, duration: 420, easing: Easing.inOut(Easing.quad) }),
        ]),
      );
    } else if (m === "sweep") {
      anim = Animated.loop(
        Animated.sequence([
          Animated.timing(animShiftX, { toValue: 2, duration: 450, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(animShiftX, { toValue: -2, duration: 600, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(animShiftX, { toValue: 0, duration: 350, easing: Easing.inOut(Easing.sin) }),
        ]),
      );
    } else if (m === "ripple" || m === "twinkle") {
      anim = Animated.loop(
        Animated.sequence([
          Animated.timing(animScale, { toValue: 1.14, duration: 550, easing: Easing.out(Easing.quad) }),
          Animated.timing(animScale, { toValue: 0.92, duration: 550, easing: Easing.in(Easing.quad) }),
        ]),
      );
    } else if (m === "nudge" || m === "stack") {
      anim = Animated.loop(
        Animated.sequence([
          Animated.timing(animShiftY, { toValue: -1.5, duration: 460, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(animShiftY, { toValue: 1.5, duration: 460, easing: Easing.inOut(Easing.sin) }),
        ]),
      );
    } else {
      anim = Animated.loop(
        Animated.sequence([
          Animated.timing(animOpacity, { toValue: 0.55, duration: 600, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(animOpacity, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.sin) }),
        ]),
      );
    }

    anim.start();
    return () => anim.stop();
  });

  const colors = () =>
    toolTileTokens(
      props.family === "reasoning" ? "ask" : props.family === "group" ? "tool" : props.family,
      props.state,
    );

  return (
    <View
      class="relative items-center justify-center rounded-(--radius-sm) shrink-0"
      style={{
        width: size(),
        height: size(),
        backgroundColor: colors().bg,
        borderWidth: isRunning() ? 1 : 0,
        borderColor: isRunning() ? token("accent-line") : undefined,
      }}
    >
      <View
        style={{
          opacity: animOpacity,
          transform: [
            { translateX: animShiftX },
            { translateY: animShiftY },
            { scale: animScale },
          ],
        }}
      >
        <Icon name={familyIcon(props.family)} size={Math.round(size() * 0.55)} color={colors().fg} />
      </View>
      <If when={props.showDoneBadge && props.state === "done"}>
        <View
          class="absolute -right-[3px] -bottom-[3px] w-2.5 h-2.5 rounded-(--radius-pill) items-center justify-center bg-canvas"
        >
          <Icon name="check" size={8} tone="success" />
        </View>
      </If>
    </View>
  );
}

// ── Collapsible ProcessTimeline ──────────────────────────────────────────────

export interface ProcessTimelineProps {
  header: HeaderModel;
  rows: readonly ProcessRowView[];
  createdAt?: string | null;
  updatedAt?: string | null;
  defaultExpanded?: boolean;
  expanded?: boolean;
  deferredRows?: boolean;
  detailFailed?: boolean;
  onExpandChange?: (expanded: boolean) => void;
  onInspectArtifact?: (artifactId: string) => void;
  class?: string;
}

function RollingHeaderLabel(props: { header: HeaderModel; isActive: boolean }) {
  const prevId = signal(props.header.id);
  const slideY = new AnimatedValue(0);
  const fade = new AnimatedValue(1);

  effect(() => {
    const nextId = props.header.id;
    const oldId = untracked(prevId);
    if (nextId !== oldId) {
      prevId.set(nextId);
      if (!reduceMotion()) {
        slideY.set(6);
        fade.set(0.15);
        Animated.parallel([
          Animated.timing(slideY, { toValue: 0, duration: 220, easing: Easing.out(Easing.cubic) }),
          Animated.timing(fade, { toValue: 1, duration: 200, easing: Easing.out(Easing.cubic) }),
        ]).start();
      }
    }
  });

  return (
    <View
      class={`flex-row items-center min-w-0 overflow-hidden ${isNativeMobile ? "flex-1 gap-1.5" : "shrink gap-2"}`}
      style={{
        opacity: fade,
        transform: [{ translateY: slideY }],
      }}
    >
      <Text
        class={`text-[12.5px] font-medium shrink-0 ${props.isActive ? "text-foreground" : "text-ink-2"}`}
        style={{ numberOfLines: 1, ...(isNativeMobile ? {} : {
          fontSize: lookMetrics().fontSize.ui,
          lineHeight: lookMetrics().fontSize.ui * 1.5,
          letterSpacing: lookMetrics().fontSize.ui * -0.003,
        }) }}
      >
        {props.header.label}
      </Text>
      <If when={props.header.sub.length > 0}>
        <Text
          class={`${isNativeMobile ? "flex-1" : "shrink max-w-[248px]"} min-w-0 text-[12px] text-muted-foreground truncate ${props.header.mono ? "font-mono" : ""}`}
          style={{ numberOfLines: 1 }}
        >
          {props.header.sub}
        </Text>
      </If>
    </View>
  );
}

function HeaderClock(props: {
  active: boolean;
  duration: string;
  createdAt?: string | null;
}) {
  const startMs = (() => {
    if (props.createdAt) {
      const parsed = Date.parse(props.createdAt);
      if (Number.isFinite(parsed)) return parsed;
    }
    return Date.now();
  })();

  const liveLabel = signal(props.duration || (props.active ? formatElapsedDuration(Date.now() - startMs) : ""));

  effect(() => {
    if (!props.active) {
      liveLabel.set(props.duration);
      return;
    }
    const update = () => {
      liveLabel.set(formatElapsedDuration(Date.now() - startMs));
    };
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  });

  const shown = () => (props.active ? liveLabel() : props.duration);

  return (
    <If when={shown().length > 0}>
      <Text
        class="text-[11px] font-mono text-subtle shrink-0"
        style={{ fontVariant: ["tabular-nums"], ...(isNativeMobile ? {} : {
          fontSize: lookMetrics().fontSize.sm,
          lineHeight: lookMetrics().fontSize.sm * 1.5,
        }) }}
      >
        {shown()}
      </Text>
    </If>
  );
}

function ProcessRowItem(props: {
  row: ProcessRowView;
  isLast: boolean;
  onInspectArtifact?: (artifactId: string) => void;
}) {
  const groupOpen = signal(false);

  if (props.row.kind === "tool_group") {
    const items = props.row.items;
    const anyRunning = items.some((it) => it.kind === "tool" && it.state === "running");
    const firstFamily =
      items[0]?.kind === "tool" ? items[0].family : ("group" as const);
    return (
      <View class="relative pl-0">
        <Collapsible
          open={groupOpen()}
          reveal
          content={
            <View class="ml-[11px] pl-3.5 pt-1 pb-0.5 gap-1 border-l border-border">
              {items.map((sub, idx) => (
                <ProcessLeafItem
                  item={sub}
                  isLast={idx === items.length - 1}
                  inGroup
                  onInspectArtifact={props.onInspectArtifact}
                />
              ))}
            </View>
          }
        >
          <BaseButton
            onPress={() => groupOpen.update((v) => !v)}
            class="flex-row items-center gap-2 py-1 px-1.5 rounded-(--radius-md) hover:bg-hover transition-colors"
          >
            <ToolTile
              family={firstFamily}
              motion="stack"
              state={anyRunning ? "running" : "done"}
              size={22}
              showDoneBadge={!anyRunning}
            />
            <Text class="flex-1 text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
              {anyRunning
                ? t("process.group.running", { count: items.length })
                : items.length === 1
                  ? t("process.group.done.one", { count: 1 })
                  : t("process.group.done.other", { count: items.length })}
            </Text>
            <Icon name={groupOpen() ? "chevron-up" : "chevron-down"} size={13} tone="subtle" />
          </BaseButton>
        </Collapsible>
      </View>
    );
  }

  return (
    <ProcessLeafItem
      item={props.row.item}
      isLast={props.isLast}
      onInspectArtifact={props.onInspectArtifact}
    />
  );
}

type ToolProcessItem = Extract<ProcessItemView, { kind: "tool" }>;

const TOOL_FACT_LABEL_KEYS: Record<string, Parameters<typeof t>[0]> = {
  type: "common.type",
  tab_id: "computer.browser.tabs",
  exit_code: "process.exitStatus",
  truncated: "process.partialOutput",
  duration_ms: "process.duration.label",
  stdout_path: "process.fullOutput",
  stderr_path: "process.stderr",
};
const TOOL_LIST_KEYS = [
  "files", "entries", "tabs", "results", "sources", "links",
  "skills", "memories", "tools", "apps", "windows", "elements",
] as const;
const TOOL_TEXT_KEYS = [
  "content", "text", "message", "error", "description", "instructions",
] as const;
const TOOL_HIDDEN_FACT_KEYS = new Set<string>([
  ...TOOL_LIST_KEYS,
  ...TOOL_TEXT_KEYS,
  "file", "tab", "automation", "needs_user", "blocked",
  "url", "title", "name", "image", "interactive",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseToolOutput(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { results: parsed };
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function toolTextArg(obj: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!obj) return "";
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function ToolStepDetail(props: {
  item: ToolProcessItem;
  onInspectArtifact?: (artifactId: string) => void;
}) {
  const item = props.item;
  const technicalOpen = signal(false);
  const argsObj = asRecord(item.arguments);
  const output = item.output?.trim() ?? "";
  const result = parseToolOutput(output);
  const failed = item.state === "error" || item.outcome === "failure";
  const isTerminal = item.family === "terminal";

  const command = isTerminal ? toolTextArg(argsObj, ["command", "cmd"]) : "";
  const stdout = isTerminal ? (result ? toolTextArg(result, ["stdout", "output", "content"]) : output) : "";
  const stderr = isTerminal && result ? toolTextArg(result, ["stderr", "error"]) : "";
  const rawExit = result?.exit_code ?? argsObj?.exit_code;
  const exitCode = typeof rawExit === "number" ? rawExit : undefined;

  const errorText = failed && !isTerminal
    ? (result ? toolTextArg(result, ["error", "message"]) : output)
    : "";

  const list = !isTerminal && !failed && result
    ? (TOOL_LIST_KEYS.map((key) => result[key]).find(
        (value): value is unknown[] => Array.isArray(value) && value.length > 0,
      ) ?? null)
    : null;

  const facts: Array<[string, string]> = !isTerminal && !failed && result
    ? Object.entries(result)
        .filter(([key, value]) =>
          !TOOL_HIDDEN_FACT_KEYS.has(key)
          && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
        .map(([key, value]) => [
          TOOL_FACT_LABEL_KEYS[key] ? t(TOOL_FACT_LABEL_KEYS[key]) : key,
          String(value),
        ])
    : [];

  const structuredBody = !isTerminal && !failed && result
    ? toolTextArg(result, TOOL_TEXT_KEYS)
      || (Array.isArray(result.content)
        ? result.content
            .filter((part): part is { type: string; text: string } =>
              Boolean(part) && typeof part === "object"
              && (part as { type?: unknown }).type === "text"
              && typeof (part as { text?: unknown }).text === "string")
            .map((part) => part.text)
            .join("\n")
        : "")
    : "";

  const tabObj = !isTerminal && !failed && result ? (asRecord(result.tab) ?? result) : null;
  const resultUrl = tabObj ? toolTextArg(tabObj, ["url"]) : "";
  const resultTitle = tabObj ? toolTextArg(tabObj, ["title", "name"]) : "";

  const plainOutput = !isTerminal && !failed && !result && output.length > 0 ? output : "";
  const needsVerification = item.state === "waiting" && !item.queue;
  const hasTechnical = item.arguments !== undefined || result !== null || output.length > 0;
  const hasRichSummary = Boolean(
    (isTerminal && (command || stdout || stderr || exitCode !== undefined))
    || failed
    || resultUrl
    || resultTitle
    || list
    || facts.length > 0
    || structuredBody
    || plainOutput
    || needsVerification,
  );

  return (
    <View class="ml-[30px] mb-1 gap-1.5">
      <If when={isTerminal && (command || stdout || stderr || exitCode !== undefined)}>
        <View selectable class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2 gap-1.5">
          <If when={command.length > 0}>
            <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">{`$ ${command}`}</Text>
          </If>
          <If when={stdout.length > 0 || stderr.length > 0}>
            <Scroll style={{ maxHeight: 200 }}>
              <View class="gap-1">
                <If when={stdout.length > 0}>
                  <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">
                    {stdout.slice(0, 32000)}
                  </Text>
                </If>
                <If when={stderr.length > 0}>
                  <Text class="text-[11.5px] font-mono text-destructive leading-[17px]">
                    {stderr.slice(0, 16000)}
                  </Text>
                </If>
              </View>
            </Scroll>
          </If>
          <If when={exitCode !== undefined}>
            <View class="flex-row items-center gap-2">
              <Badge
                tone={exitCode === 0 ? "success" : "danger"}
                label={`${t("process.exit")} ${exitCode}`}
              />
            </View>
          </If>
        </View>
      </If>

      <If when={failed && !isTerminal}>
        <View selectable class="flex-row items-start gap-2 rounded-(--radius-sm) bg-destructive/10 border border-destructive/30 px-2.5 py-2">
          <Icon name="alert-circle" size={13} tone="destructive" />
          <Text class="flex-1 text-[11.5px] font-mono text-destructive leading-[17px]">
            {(errorText || t("common.failed")).slice(0, 600)}
          </Text>
        </View>
      </If>

      <If when={resultUrl.length > 0 || resultTitle.length > 0}>
        <View selectable class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2 gap-0.5">
          <Text class="text-[12px] font-medium text-ink-2">{resultTitle || resultUrl}</Text>
          <If when={resultUrl.length > 0}>
            <Text class="text-[11px] font-mono text-muted-foreground">{resultUrl}</Text>
          </If>
        </View>
      </If>

      <If when={list !== null}>
        <View selectable class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2 gap-1">
          {(list ?? []).slice(0, 40).map((entry, idx) => {
            const row = asRecord(entry);
            const name = row
              ? toolTextArg(row, ["title", "name", "path", "url", "text", "content"]) || `#${idx + 1}`
              : String(entry);
            return (
              <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">{name}</Text>
            );
          })}
        </View>
      </If>

      <If when={facts.length > 0}>
        <View selectable class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2 gap-1">
          {facts.map(([key, value]) => (
            <View class="flex-row items-start gap-3">
              <Text class="w-[116px] shrink-0 text-[11.5px] font-mono text-subtle leading-[17px]">
                {key}
              </Text>
              <Text class="flex-1 min-w-0 text-[11.5px] font-mono text-ink-2 leading-[17px]">
                {value}
              </Text>
            </View>
          ))}
        </View>
      </If>

      <If when={structuredBody.length > 0}>
        <Scroll
          class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2"
          style={{ maxHeight: 200 }}
        >
          <View selectable>
            <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">
              {structuredBody.slice(0, 18000)}
            </Text>
          </View>
        </Scroll>
      </If>

      <If when={plainOutput.length > 0}>
        <Scroll
          class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2"
          style={{ maxHeight: 200 }}
        >
          <View selectable>
            <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">
              {plainOutput.slice(0, 32000)}
            </Text>
          </View>
        </Scroll>
      </If>

      <If when={needsVerification}>
        <View class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2">
          <Text class="text-[11.5px] text-ink-2 leading-[17px]">{t("process.verification")}</Text>
        </View>
      </If>

      <If when={!hasRichSummary && item.subject.length > 0}>
        <View selectable class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-1.5">
          <Text class="text-[11.5px] font-mono text-ink-2 leading-[17px]">
            {item.subject}
          </Text>
        </View>
      </If>

      <If when={item.screenshot_artifact_id}>
        {(aid) => (
          <View class="self-start">
            <Button
              size="sm"
              variant="secondary"
              icon="image"
              label={t("process.viewScreenshot")}
              onPress={() => props.onInspectArtifact?.(aid())}
            />
          </View>
        )}
      </If>

      <If when={hasTechnical}>
        <View class="gap-1">
          <BaseButton
            accessibilityLabel={t("process.technicalDetails")}
            expanded={technicalOpen()}
            onPress={() => technicalOpen.update((v) => !v)}
            class="self-start flex-row items-center gap-1 py-0.5 px-1 -ml-1 rounded-(--radius-xs) hover:bg-hover"
          >
            <Icon
              name={technicalOpen() ? "chevron-down" : "chevron-right"}
              size={12}
              tone="subtle"
            />
            <Text class="text-[11.5px] text-muted-foreground">{t("process.technicalDetails")}</Text>
          </BaseButton>
          <If when={technicalOpen()}>
            <Scroll
              class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-2"
              style={{ maxHeight: 240 }}
            >
              <View selectable>
                <Text class="text-[11px] font-mono text-ink-2 leading-[16px]">
                  {JSON.stringify(
                    { arguments: item.arguments, result: result ?? (output || undefined) },
                    null,
                    2,
                  ).slice(0, 64000)}
                </Text>
              </View>
            </Scroll>
          </If>
        </View>
      </If>
    </View>
  );
}

function ProcessLeafItem(props: {
  item: ProcessItemView;
  isLast: boolean;
  inGroup?: boolean;
  onInspectArtifact?: (artifactId: string) => void;
}) {
  const item = props.item;
  const detailOpen = signal(false);

  if (item.kind === "reasoning") {
    const isThinking = !item.done;
    return (
      <View class="flex-row items-start gap-2 py-1 px-1.5">
        <View class="items-center">
          <ToolTile
            family="reasoning"
            motion="glow"
            state={item.done ? "done" : "running"}
            size={22}
          />
        </View>
        <View class="flex-1 min-w-0 gap-1">
          <BaseButton
            onPress={() => detailOpen.update((v) => !v)}
            class="flex-row items-center justify-between gap-2 py-0.5 rounded-(--radius-xs) hover:bg-hover"
          >
            <Text class="text-[12px] font-medium text-ink-2">
              {isThinking ? t("process.thinking") : t("process.thought")}
            </Text>
            <Icon
              name={detailOpen() ? "chevron-up" : "chevron-down"}
              size={12}
              tone="subtle"
            />
          </BaseButton>
          <If when={isThinking || detailOpen()}>
            <Scroll
              class="rounded-(--radius-sm) bg-sunken/70 border border-border/80 px-2.5 py-1.5"
              style={{ maxHeight: detailOpen() ? 220 : 88 }}
            >
              <Text class="text-[12px] leading-[18px] text-muted-foreground">{item.text}</Text>
            </Scroll>
          </If>
        </View>
      </View>
    );
  }

  if (item.kind === "progress") {
    return (
      <View class="flex-row items-start gap-2 py-1 px-2">
        <View class="w-[22px] items-center pt-1.5 shrink-0">
          <View class="w-1.5 h-1.5 rounded-(--radius-pill) bg-subtle" />
        </View>
        <Text class="flex-1 text-[12px] leading-[18px] text-ink-2">{item.text}</Text>
      </View>
    );
  }

  if (item.queue && item.queue.status !== "waiting") {
    return <ResourceQueueCard progress={item.queue} />;
  }

  const label = item.state === "running" ? item.running_label : item.label;
  const hasOutput = Boolean(item.output?.trim());
  const hasArgs = item.arguments !== undefined && item.arguments !== null;
  const hasDetail =
    hasArgs
    || hasOutput
    || item.subject.length > 48
    || Boolean(item.screenshot_artifact_id)
    || item.state === "error"
    || item.state === "waiting";

  return (
    <View class="gap-1">
      <BaseButton
        disabled={!hasDetail}
        expanded={hasDetail ? detailOpen() : undefined}
        onPress={() => {
          if (hasDetail) detailOpen.update((v) => !v);
        }}
        class="flex-row items-center gap-2 py-1 px-1.5 rounded-(--radius-md) hover:bg-hover transition-colors"
      >
        <ToolTile
          family={item.family}
          motion={item.motion}
          state={item.state}
          size={22}
          showDoneBadge={!props.inGroup && item.state === "done"}
        />
        <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
          <Text
            class={`text-[12px] font-medium shrink-0 ${item.state === "error" ? "text-destructive" : "text-ink-2"}`}
            style={{ numberOfLines: 1 }}
          >
            {label}
          </Text>
          <If when={item.subject.length > 0}>
            <Text
              class="flex-1 min-w-0 text-[12px] font-mono text-muted-foreground truncate"
              style={{ numberOfLines: 1 }}
            >
              {item.subject}
            </Text>
          </If>
        </View>
        <If when={item.screenshot_artifact_id}>
          {(aid) => (
            <BaseButton
              accessibilityLabel={t("process.viewScreenshot")}
              onPress={() => props.onInspectArtifact?.(aid())}
              class="px-1.5 py-0.5 rounded-(--radius-xs) bg-sunken border border-border hover:bg-hover"
            >
              <Icon name="image" size={11} tone="muted" />
            </BaseButton>
          )}
        </If>
        <If when={item.duration_label}>
          {(dur) => (
            <Text
              class="text-[11px] font-mono text-subtle shrink-0"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {dur()}
            </Text>
          )}
        </If>
        <If when={hasDetail}>
          <Icon
            name={detailOpen() ? "chevron-up" : "chevron-down"}
            size={12}
            tone="subtle"
          />
        </If>
      </BaseButton>

      <If when={detailOpen() && hasDetail}>
        <ToolStepDetail item={item} onInspectArtifact={props.onInspectArtifact} />
      </If>
    </View>
  );
}

/**
 * In-flow collapsible ProcessTimeline:
 * - Compact hairline-less header row (`30px` height) matching Design Lab `.proc-head`,
 *   with animated rolling label, live ticking `HeaderClock` while active, and
 *   per-family icon strip + duration when settled.
 * - Auto-opens when active with rows and auto-collapses `700ms` after finishing
 *   (unless failed/stopped or manually expanded by the user).
 */
export function ProcessTimeline(props: ProcessTimelineProps) {
  const isActive = () => props.header.state === "running" || props.header.state === "waiting";
  const hasRows = () => props.rows.length > 0;
  const activeQueueRow = () => props.header.state === "waiting"
    ? props.rows.find((row) => row.kind === "entry" && row.item.kind === "tool"
        && row.item.state === "waiting" && row.item.queue?.status === "waiting")
    : undefined;
  const activeQueue = () => {
    const row = activeQueueRow();
    return row?.kind === "entry" && row.item.kind === "tool" ? row.item.queue : undefined;
  };
  const otherRows = () => props.rows.filter((row) => row.id !== activeQueueRow()?.id);

  const userToggled = signal(false);
  const manualOpen = signal(Boolean(props.defaultExpanded));
  const autoOpen = signal(isActive() && hasRows());
  const scrolledUp = signal(false);
  let bodyScrollRef: ScrollRef | null = null;
  let collapseTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (collapseTimer) clearTimeout(collapseTimer);
  });

  // Track active -> settled auto-open & 700ms delayed auto-collapse (unless failed/stopped)
  effect(() => {
    const active = isActive();
    const rowCount = props.rows.length;
    const state = props.header.state;
    const isUserPinned = untracked(userToggled);

    if (collapseTimer) {
      clearTimeout(collapseTimer);
      collapseTimer = null;
    }

    if (active && rowCount > 0) {
      autoOpen.set(true);
      return;
    }

    if (!active && state !== "failed" && state !== "stopped" && !isUserPinned) {
      collapseTimer = setTimeout(() => {
        autoOpen.set(false);
      }, 700);
    }
  });

  const expanded = () => props.expanded ?? (userToggled() ? manualOpen() : autoOpen());
  const maxChips = () => (windowSize().width <= 480 ? 2 : 4);
  const shownFamilies = () => props.header.families.slice(0, maxChips());
  const extraFamilies = () => Math.max(0, props.header.families.length - maxChips());

  const toggle = () => {
    const next = !expanded();
    userToggled.set(true);
    manualOpen.set(next);
    props.onExpandChange?.(next);
  };

  const renderIndicator = () => {
    if (isActive()) {
      return (
        <ProcessBars
          active
          tone={props.header.state === "waiting" ? "warning" : "primary"}
        />
      );
    }
    switch (props.header.state) {
      case "failed":
        return <Icon name="alert-circle" size={13} tone="destructive" />;
      case "expired":
        return <Icon name="clock" size={13} tone="warning" />;
      case "stopped":
        return <Icon name="square" size={11} tone="muted" />;
      default:
        return <Icon name="check" size={isNativeMobile ? 13 : 14} tone={isNativeMobile ? "success" : "muted"} />;
    }
  };

  const showSkeleton = () => expanded() && props.deferredRows && !props.detailFailed;
  const canToggle = () => hasRows() || props.deferredRows || expanded() || props.defaultExpanded;

  return (
    <View class={`${isNativeMobile ? "mb-3.5" : ""} ${props.class ?? ""}`}>
      <BaseButton
        disabled={!canToggle()}
        expanded={expanded()}
        onPress={toggle}
        class={`flex-row items-center rounded-(--radius-md) transition-colors ${isNativeMobile ? "gap-2 min-h-[30px] px-2 -ml-2" : "self-start max-w-full gap-[9px] pl-[5px] pr-2 -ml-[5px]"} ${canToggle() ? "hover:bg-hover active:bg-active" : ""}`}
        style={isNativeMobile ? undefined : { height: 30 * lookMetrics().density }}
      >
        <View class="w-[18px] items-center justify-center shrink-0">
          {renderIndicator()}
        </View>

        <RollingHeaderLabel header={props.header} isActive={isActive()} />

        <If when={!isActive() && shownFamilies().length > 0}>
          <View class="flex-row items-center gap-1 shrink-0">
            {shownFamilies().map((fam) => (
              <ToolTile family={fam} state="done" size={17} />
            ))}
            <If when={extraFamilies() > 0}>
              <Text
                class="text-[11px] font-medium text-subtle pl-0.5"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`+${extraFamilies()}`}
              </Text>
            </If>
          </View>
        </If>

        <HeaderClock
          active={isActive()}
          duration={props.header.duration}
          createdAt={props.createdAt}
        />

        <If when={canToggle()}>
          <View class={isNativeMobile ? "" : "-ml-0.5 shrink-0"}>
            <Icon
              name={isNativeMobile ? (expanded() ? "chevron-up" : "chevron-down") : (expanded() ? "chevron-down" : "chevron-right")}
              size={isNativeMobile ? 13 : 14}
              tone="subtle"
            />
          </View>
        </If>
      </BaseButton>

      <Collapsible
        open={expanded() && (hasRows() || showSkeleton() || props.detailFailed)}
        reveal
        content={
          <View class="relative mt-1 ml-[7px] pl-3 border-l border-border">
            <If when={showSkeleton()}>
              <View class="gap-2.5 py-2">
                <SkeletonRow class="h-5 w-3/4" />
                <SkeletonRow class="h-5 w-2/3" />
                <SkeletonRow class="h-5 w-1/2" />
              </View>
            </If>
            <If when={props.detailFailed}>
              <Text class="py-2 text-xs text-destructive">{t("error.loadTemporary")}</Text>
            </If>

            <If when={activeQueue()}>
              {(queue) => <ResourceQueueCard progress={queue()} />}
            </If>

            <If when={otherRows().length > 0}>
              <Scroll
                ref={(r) => {
                  bodyScrollRef = r;
                }}
                style={{ maxHeight: userToggled() ? 320 : 220 }}
                onScroll={(e) => {
                  scrolledUp.set(e.offset.y > 24);
                }}
                contentClass="gap-0.5 py-0.5"
              >
                {otherRows().map((row, idx) => (
                  <ProcessRowItem
                    row={row}
                    isLast={idx === otherRows().length - 1}
                    onInspectArtifact={props.onInspectArtifact}
                  />
                ))}
              </Scroll>

              <If when={isActive() && scrolledUp()}>
                <BaseButton
                  onPress={() => bodyScrollRef?.scrollTo({ y: 999999, animated: true })}
                  class="self-end mt-1 px-2.5 py-1 rounded-(--radius-pill) bg-raised border border-border flex-row items-center gap-1 hover:bg-hover"
                >
                  <Icon name="arrow-down" size={11} tone="primary" />
                  <Text class="text-[11px] font-medium text-foreground">
                    {t("process.latestProgress")}
                  </Text>
                </BaseButton>
              </If>
            </If>
          </View>
        }
      >
        <View />
      </Collapsible>
    </View>
  );
}

// ── SearchSources Strip ──────────────────────────────────────────────────────

export interface SearchSourcesProps {
  sources: readonly SearchSourceItem[];
  class?: string;
}

export function SearchSources(props: SearchSourcesProps) {
  return (
    <If when={props.sources.length > 0}>
      <Scroll horizontal scrollbar={false} class={props.class} contentClass="flex-row items-center gap-1.5 py-1">
        {props.sources.map((src) => {
          const safeUrl = OchiInfo.publicWebUrl(src.url);
          return (
            <BaseButton
              disabled={!safeUrl}
              onPress={() => {
                if (safeUrl) void openUrl(safeUrl);
              }}
              class="flex-row items-center gap-1.5 rounded-(--radius-pill) bg-sunken border border-border px-2.5 py-1 hover:bg-hover"
            >
              <View class="w-4 h-4 rounded-(--radius-pill) bg-accent-soft items-center justify-center">
                <Text class="text-[9px] font-mono font-semibold text-primary">
                  {(src.monogram ?? src.host?.charAt(0) ?? "?").toUpperCase()}
                </Text>
              </View>
              <Text class="text-[11px] text-ink-2 max-w-[140px] truncate" style={{ numberOfLines: 1 }}>
                {src.title ?? src.host ?? src.url}
              </Text>
              <If when={(src.count ?? 0) > 1}>
                <Text class="text-[10px] font-mono text-subtle">{`×${src.count}`}</Text>
              </If>
            </BaseButton>
          );
        })}
      </Scroll>
    </If>
  );
}

// ── WaitingCard & Settled DecisionReceipt ────────────────────────────────────

export interface WaitingCardProps {
  card: WaitingCardView;
  submitting?: boolean;
  onRespond: (answer: string) => void;
  class?: string;
}

function waitingOptionLabel(option: string): string {
  switch (option) {
    case "approve":
      return t("bots.approve");
    case "deny":
      return t("bots.deny");
    case "verified":
      return t("bots.checkedContinue");
    case "stop":
      return t("common.stop");
    case "allow_once":
      return t("bots.allowOnce");
    case "allow_thread":
      return t("bots.alwaysAllowChat");
    default:
      return option;
  }
}

function ApprovalFieldRow(props: { field: ApprovalFieldView }) {
  const expanded = signal(false);
  return (
    <View class="gap-0.5">
      <If when={props.field.label.length > 0}>
        <Text class="text-[11px] font-medium text-muted-foreground">{props.field.label}</Text>
      </If>
      <Text
        class={`text-xs text-foreground ${props.field.kind === "json" ? "font-mono" : ""}`}
        style={{ numberOfLines: props.field.long && !expanded() ? 3 : undefined }}
      >
        {props.field.kind === "empty" ? "—" : props.field.value}
      </Text>
      <If when={props.field.long}>
        <BaseButton
          onPress={() => expanded.update((value) => !value)}
          class="flex-row items-center gap-1 self-start"
        >
          <Icon name={expanded() ? "chevron-up" : "chevron-down"} size={12} tone="muted" />
          <Text class="text-[11px] text-muted-foreground">
            {t(expanded() ? "bots.showLess" : "bots.showAll")}
          </Text>
        </BaseButton>
      </If>
    </View>
  );
}

/**
 * Humanized WaitingCard for approval / question / uncertain-outcome / computer permission.
 * Keeps raw JSON arguments behind a disclosure.
 */
export function WaitingCard(props: WaitingCardProps) {
  const showRaw = signal(false);
  const reply = signal("");
  effect(() => {
    const checkpoint = props.card.checkpoint_id;
    if (!checkpoint) return;
    reply.set("");
    showRaw.set(false);
  });
  const approval = () => props.card.approval;
  const badge = () => {
    switch (props.card.kind) {
      case "approval": return t("bots.needsApproval");
      case "uncertain": return t("bots.checkAction");
      case "computer_permission": return t("bots.needsComputer");
      case "question": return t("bots.waitingAnswer");
    }
  };

  return (
    <Card
      variant="raised"
      padding="md"
      class={`border-warning-line gap-3 ${props.class ?? ""}`}
    >
      <View class="flex-row items-center gap-2">
        <ToolTile family="ask" state="waiting" size={24} />
        <View class="flex-1 min-w-0">
          <Text class="text-[13px] font-medium text-foreground">
            {approval()?.action ?? props.card.question}
          </Text>
        </View>
        <Badge label={badge()} tone="warning" />
      </View>

      <If when={props.card.kind === "uncertain"}>
        <Text class="text-xs text-muted-foreground">{t("bots.unknown")}</Text>
      </If>

      <If when={(approval()?.fields?.length ?? 0) > 0}>
        <View class="rounded-(--radius-sm) bg-sunken border border-border p-2.5 gap-1.5">
          {(approval()?.fields ?? []).map((f) => (
            <ApprovalFieldRow field={f} />
          ))}
        </View>
      </If>

      <If when={(approval()?.raw?.length ?? 0) > 0}>
        <Collapsible
          open={showRaw()}
          content={
            <Scroll class="mt-1.5 rounded-(--radius-sm) bg-code-bg border border-border p-2 max-h-40">
              <Text class="text-[11px] font-mono text-ink-2">{approval()?.raw ?? ""}</Text>
            </Scroll>
          }
        >
          <BaseButton
            onPress={() => showRaw.update((v) => !v)}
            class="flex-row items-center gap-1 self-start"
          >
            <Icon name={showRaw() ? "chevron-up" : "chevron-down"} size={12} tone="muted" />
            <Text class="text-[11px] text-muted-foreground">{t("bots.showRaw")}</Text>
          </BaseButton>
        </Collapsible>
      </If>

      <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
        {(props.card.options ?? []).map((opt, idx) => (
          <Button
            size="sm"
            variant={idx === 0 ? "primary" : "secondary"}
            label={props.card.kind === "question" ? opt : waitingOptionLabel(opt)}
            loading={props.submitting && idx === 0}
            disabled={props.submitting}
            onPress={() => props.onRespond(opt)}
          />
        ))}
        <If when={props.card.kind === "question" && !props.card.options?.length}>
          <View class="flex-row items-center flex-1 gap-2">
            <InputField
              class="flex-1"
              accessibilityLabel={t("chat.waiting.placeholder")}
              placeholder={t("chat.waiting.placeholder")}
              value={reply()}
              onChange={({ value }) => reply.set(value)}
            />
            <Button
              size="sm"
              variant="primary"
              label={t("chat.waiting.reply")}
              loading={props.submitting}
              disabled={!reply().trim() || props.submitting}
              onPress={() => props.onRespond(reply().trim())}
            />
          </View>
        </If>
      </View>
    </Card>
  );
}

/** One-line settled decision receipt derived from the server's authoritative decision. */
export function DecisionReceipt(props: { receipt: DecisionReceiptView; class?: string }) {
  const tone = () => {
    const out = props.receipt.outcome;
    if (out === "denied" || out === "stopped") return "danger";
    if (out === "expired") return "warning";
    return "neutral";
  };

  return (
    <View class={`flex-row items-center gap-1.5 py-0.5 ${props.class ?? ""}`}>
      <Icon
        name={tone() === "danger" ? "x" : tone() === "warning" ? "clock" : "check"}
        size={12}
        tone={tone() === "danger" ? "destructive" : tone() === "warning" ? "warning" : "muted"}
      />
      <Text class="text-xs text-muted-foreground">{props.receipt.receipt_text}</Text>
    </View>
  );
}

// ── RunInstructionStatus ─────────────────────────────────────────────────────

export interface RunInstructionStatusProps {
  items: readonly InstructionReceiptItem[];
  retryAvailable?: boolean;
  onRetry?: () => void;
  class?: string;
}

export function RunInstructionStatus(props: RunInstructionStatusProps) {
  return (
    <If when={props.items.length > 0 || props.retryAvailable}>
      <View class={`gap-1.5 ${props.class ?? ""}`}>
        {props.items.map((item) => (
          <View class="flex-row items-center gap-2 rounded-(--radius-sm) bg-sunken border border-border px-2.5 py-1.5">
            <Icon name="reply" size={12} tone="muted" />
            <Text class="flex-1 text-xs text-ink-2 line-clamp-2">
              {item.dto.content}
            </Text>
            <Badge label={item.status} tone="neutral" />
          </View>
        ))}
        <If when={props.retryAvailable && props.onRetry}>
          <View class="flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-warning-soft border border-warning-line px-2.5 py-1.5">
            <Text class="text-xs text-warning-ink">{t("chat.retryInstructions")}</Text>
            <Button size="sm" variant="secondary" label={t("common.retry")} onPress={props.onRetry} />
          </View>
        </If>
      </View>
    </If>
  );
}
