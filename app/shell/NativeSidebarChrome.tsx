import {
  AnimatedValue,
  Canvas,
  Path2D,
  View,
  colorScheme,
  createMotion,
  effect,
  pixelRatio,
  platform,
  reduceMotion,
  token,
  type JSX,
  type TextStyle,
  type ViewStyle,
} from "nsh";
import { Button as Pressable } from "nsh/base";
import { t } from "nsh/i18n";
import { DAY_MS } from "../lib/chatTime";
import { activeLook, lookMetrics, preferences } from "../lib/state";
import type { SidebarThreadSummary } from "../pages/routeTypes";
import { legacyPalette, uiFont } from "../theme/looks";
import { Icon, type IconName } from "../ui";

// ── Typography, Scale, Hairline & Color Helpers ──────────────────────────────

/** Matches Expo `resolveTheme`: clamps user text size to 85..125% (default 100%). */
export function nativeFontScale(): number {
  const pct = preferences().ui.font_scale_pct;
  return Number.isFinite(pct) ? Math.max(0.85, Math.min(1.25, pct / 100)) : 1;
}

/** Matches Expo `resolveTheme`: density factor (`compact` 0.88, default/cozy 1). */
export function nativeDensityFactor(): number {
  return preferences().ui.density === "compact" ? 0.88 : 1;
}

const NATIVE_FONT_WEIGHTS = {
  regular: "400",
  medium: "500",
  semibold: "600",
} as const;

/** Matches Expo `AppText`: scaled fontSize, 1.45 line-height, and look-owned font family + weight. */
export function nativeTextStyle(
  size: number,
  weight: "regular" | "medium" | "semibold" = "regular",
) {
  const scaled = Math.round(size * nativeFontScale() * 10) / 10;
  return {
    fontFamily: uiFont(activeLook(), weight),
    fontWeight: NATIVE_FONT_WEIGHTS[weight],
    fontSize: scaled,
    lineHeight: Math.round(scaled * 1.45 * 10) / 10,
  } satisfies TextStyle;
}

export function nativeReducedMotion(): boolean {
  return reduceMotion() || preferences().ui.reduced_motion;
}

export function nativeHairline(): number {
  const ratio = pixelRatio();
  return ratio > 0 ? 1 / ratio : 0.5;
}

/** Re-expresses `#rrggbb[aa]` or `rgb[a](...)` with a new alpha (matches Expo `withAlpha`). */
export function withAlpha(color: string, alpha: number): string {
  const value = color.trim();
  let channels: number[] | null = null;
  let base = 1;
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    const full =
      hex.length === 3 || hex.length === 4
        ? [...hex].map((part) => part + part).join("")
        : hex;
    if (full.length === 6 || full.length === 8) {
      channels = [0, 2, 4].map((index) => parseInt(full.slice(index, index + 2), 16));
      if (full.length === 8) base = parseInt(full.slice(6, 8), 16) / 255;
    }
  } else {
    const match = /^rgba?\(([^)]+)\)$/i.exec(value);
    if (match) {
      const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
      channels = parts.slice(0, 3);
      if (parts.length > 3 && Number.isFinite(parts[3])) base = parts[3]!;
    }
  }
  if (!channels || channels.some((part) => !Number.isFinite(part))) return value;
  const a = Math.max(0, Math.min(1, base * alpha));
  return `rgba(${channels.map((part) => Math.round(part)).join(", ")}, ${Number(a.toFixed(3))})`;
}

// ── Exact Expo Lucide Glyphs Not Present in Shared `Icon` ────────────────────

const NATIVE_GLYPHS = {
  bot: [
    "M12 8V4H8",
    "M4 10a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z",
    "M2 14h2",
    "M20 14h2",
    "M9 13v2",
    "M15 13v2",
  ],
  calendarClock: [
    "M16 14v2.2l1.6 1",
    "M16 2v4",
    "M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5",
    "M3 10h5",
    "M8 2v4",
    "M22 16a6 6 0 1 1-12 0 6 6 0 0 1 12 0z",
  ],
  panelLeftClose: [
    "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z",
    "M9 3v18",
    "m16 15-3-3 3-3",
  ],
  panelLeftOpen: [
    "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z",
    "M9 3v18",
    "m14 9 3 3-3 3",
  ],
  squarePen: [
    "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
    "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z",
  ],
  pinOff: [
    "M12 17v5",
    "M15 9.34V7h1a2 2 0 0 0 0-4H7.89",
    "m2 2 20 20",
    "M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11",
  ],
} as const;

export type NativeGlyphName = keyof typeof NATIVE_GLYPHS;
const glyphPathCache = new Map<NativeGlyphName, Path2D[]>();

export function NativeGlyph(props: {
  name: NativeGlyphName;
  size?: number;
  color?: string;
  strokeWidth?: number;
}) {
  const size = () => props.size ?? 20;
  return (
    <Canvas
      style={{ width: size(), height: size(), flexShrink: 0 }}
      draw={(cx, bounds) => {
        let paths = glyphPathCache.get(props.name);
        if (!paths) {
          paths = NATIVE_GLYPHS[props.name].map((d) => new Path2D(d));
          glyphPathCache.set(props.name, paths);
        }
        const scale = Math.min(bounds.width || size(), bounds.height || size()) / 24;
        cx.save();
        cx.scale(scale, scale);
        cx.strokeStyle = props.color ?? (token("muted-foreground") as string);
        cx.lineWidth = props.strokeWidth ?? 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        for (const path of paths) cx.stroke(path);
        cx.restore();
      }}
    />
  );
}

export function NativeIcon(props: {
  icon?: IconName;
  glyph?: NativeGlyphName;
  size: number;
  color?: string;
  strokeWidth?: number;
}) {
  return (
    <If
      when={props.glyph}
      else={
        <Icon
          name={props.icon ?? "settings"}
          size={props.size}
          color={props.color}
          strokeWidth={props.strokeWidth ?? 1.8}
        />
      }
    >
      {(glyph) => (
        <NativeGlyph
          name={glyph()}
          size={props.size}
          color={props.color}
          strokeWidth={props.strokeWidth ?? 1.8}
        />
      )}
    </If>
  );
}

// ── 3-Bar Session Wave (Matches Expo `SessionWave`) ──────────────────────────

function SessionWaveBar(props: { index: number; size: number; color?: string }) {
  const motion = createMotion({ initial: { scaleY: 0.35, opacity: 0.55 } });
  const barWidth = () => Math.max(2, props.size / 6);

  effect(() => {
    if (nativeReducedMotion()) {
      motion.stop();
      motion.scaleY.set(props.index === 1 ? 0.8 : 0.5);
      motion.opacity.set(0.7);
      return;
    }
    void motion.play({
      duration: 1100,
      delay: props.index * 242,
      iterations: "infinite",
      easing: "easeInOut",
      keyframes: [
        { scaleY: 0.35, opacity: 0.55, offset: 0 },
        { scaleY: 1, opacity: 1, offset: 0.5 },
        { scaleY: 0.35, opacity: 0.55, offset: 1 },
      ],
    });
    return () => {
      motion.stop();
      motion.scaleY.set(0.35);
      motion.opacity.set(0.55);
    };
  });

  return (
    <View
      style={{
        width: barWidth(),
        height: props.size,
        borderRadius: props.size,
        backgroundColor: props.color ?? (token("muted-foreground") as string),
        ...motion.style,
      }}
    />
  );
}

/** Compact three-bar wave for running session & Bot rows (matches Expo `SessionWave`). */
export function NativeSessionWave(props: { color?: string; size?: number }) {
  const size = () => props.size ?? 12;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        height: size(),
        gap: Math.max(1.5, size() / 8),
        flexShrink: 0,
      }}
    >
      <SessionWaveBar index={0} size={size()} color={props.color} />
      <SessionWaveBar index={1} size={size()} color={props.color} />
      <SessionWaveBar index={2} size={size()} color={props.color} />
    </View>
  );
}

// ── Liquid Glass / Opaque Fallback Surface (Matches Expo `GlassSurface`) ─────

/**
 * Matches Expo `GlassSurface` inside `SessionDrawer`:
 * - iOS 26+: native `UIGlassEffect(.regular)` (`glassEffect: "regular"`), which inherits
 *   `overrideUserInterfaceStyle` for light/dark and UIKit's native Reduce Transparency fallback.
 * - Pre-iOS 26: native `UIBlurEffect(.systemMaterialLight / .systemMaterialDark)` via
 *   `backdropFilter: "blur(30px)"` (`fractionComplete = 1.0` in NSH `visual.rs` so normal blur
 *   and UIKit Reduce Transparency both run at full material opacity) + `ios.backdropMaterial: "regular"`.
 *   NSH `visual.rs` derives the blur's dark variant from `backgroundColor` luminance (`a > 0`),
 *   so dark mode supplies a 1/255-alpha black hint (`rgba(0, 0, 0, 0.005)`) that selects
 *   `SystemMaterialDark` on pre-iOS 26 without visibly tinting iOS 26 Liquid Glass.
 * - Android: accessible opaque `colors.raised` surface with hairline `colors.glass.border` and
 *   `colors.glass.shadow` (SessionDrawer has no live BlurTargetView on Android).
 */
export function NativeGlassSurface(props: {
  interactive?: boolean;
  testID?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}) {
  const isIOS = platform.os === "ios";
  const glass = () => legacyPalette(activeLook()).colors.glass;
  const raised = () => legacyPalette(activeLook()).colors.raised;
  const pill = () => lookMetrics().radius.pill;

  const resolvedStyle = (): ViewStyle => {
    const extra = props.style;
    const backgroundColor =
      extra?.backgroundColor !== undefined
        ? extra.backgroundColor
        : isIOS
          ? colorScheme() === "dark"
            ? "rgba(0, 0, 0, 0.005)"
            : undefined
          : raised();
    const boxShadow =
      extra && "boxShadow" in extra ? extra.boxShadow : isIOS ? undefined : glass().shadow;
    const overflow =
      extra?.overflow !== undefined ? extra.overflow : isIOS ? "hidden" : undefined;

    return {
      borderRadius: pill(),
      borderCurve: isIOS ? "continuous" : undefined,
      ...(isIOS
        ? {
            glassEffect: "regular" as const,
            backdropFilter: "blur(30px)",
          }
        : {
            borderWidth: nativeHairline(),
            borderColor: glass().border,
          }),
      ...extra,
      backgroundColor,
      boxShadow,
      overflow,
    };
  };

  return (
    <View
      testID={props.testID}
      ios={isIOS ? { backdropMaterial: "regular" } : undefined}
      style={resolvedStyle()}
    >
      {props.children}
    </View>
  );
}

/** Matches Expo `IconButton` (`plain` | `glass` | `filled`) with press spring on `filled` and Android `glass`. */
export function NativeIconButton(props: {
  label: string;
  icon?: IconName;
  glyph?: NativeGlyphName;
  size?: number;
  iconSize?: number;
  variant?: "plain" | "glass" | "filled";
  color?: string;
  selected?: boolean;
  onPress: () => void;
}) {
  const size = () => props.size ?? 44;
  const iconSize = () => props.iconSize ?? 22;
  const variant = () => props.variant ?? "plain";
  const isIOS = platform.os === "ios";
  const pill = () => lookMetrics().radius.pill;
  const scale = new AnimatedValue(1);

  const springsPress = () => variant() === "filled" || (variant() === "glass" && !isIOS);

  const settle = (pressed: boolean) => {
    if (!springsPress() || nativeReducedMotion()) return;
    const target = pressed ? (variant() === "filled" ? 1.06 : 1.035) : 1;
    void scale.spring(target, lookMetrics().motion.pressSpring);
  };

  const iconColor = () =>
    props.color ??
    (variant() === "filled"
      ? (token("primary-foreground") as string)
      : (token("foreground") as string));

  const content = () => (
    <NativeIcon icon={props.icon} glyph={props.glyph} size={iconSize()} color={iconColor()} />
  );

  const activeFeedback = () => {
    if (variant() === "plain") return { backgroundColor: token("hover") };
    if (variant() === "glass" && !isIOS) return { opacity: 0.85 };
    if (variant() === "filled" && nativeReducedMotion()) return { opacity: 0.8 };
    return undefined;
  };

  return (
    <Pressable
      accessibilityLabel={props.label}
      selected={props.selected}
      hitSlop={4}
      onPress={props.onPress}
      onPressDown={() => settle(true)}
      onPressUp={() => settle(false)}
      activeStyle={activeFeedback()}
      style={{
        width: size(),
        height: size(),
        borderRadius: pill(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        backgroundColor: variant() === "filled" ? (token("primary") as string) : undefined,
        transform: springsPress() ? [{ scale }] : undefined,
      }}
    >
      <If when={variant() === "glass"} else={content()}>
        <NativeGlassSurface
          interactive
          style={{
            width: size(),
            height: size(),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {content()}
        </NativeGlassSurface>
      </If>
    </Pressable>
  );
}

// ── Chat-List Formatting, Activity & Calendar Bucketing ──────────────────────

/** Matches Expo `mobile/src/bots/BotRows.tsx` `plainPreview`. */
export function plainPreview(value?: string | null): string {
  return (value ?? "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Matches Expo `mobile/src/bots/format.ts` `firstLine`. */
export function firstLine(value?: string | null): string {
  return (
    (value ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

/** Matches Expo `mobile/src/bots/BotRows.tsx` `waitingPreview`. */
export function waitingPreview(kind?: string | null): string {
  if (kind === "approval") return t("bots.needsApproval");
  if (kind === "question") return t("bots.waitingAnswer");
  if (kind === "computer_permission") return t("bots.needsComputer");
  if (kind === "uncertain") return t("bots.checkAction");
  return t("bots.needsAttention");
}

/** Matches Expo `mobile/src/lib/sessionList.ts` `sessionActivity`. */
export function sessionActivity(
  thread: SidebarThreadSummary,
): { label: string; spinning: boolean } | null {
  switch (thread.latest_run_status) {
    case "running":
      return { label: t("process.status.running"), spinning: true };
    case "cancelling":
      return { label: t("process.status.stopping"), spinning: true };
    case "waiting_user":
      return { label: t("process.status.waitingReply"), spinning: false };
    case "waiting_resource":
      return { label: t("process.status.waitingResource"), spinning: false };
    case "queued":
      return { label: t("process.status.queued"), spinning: false };
    default:
      return thread.queued_count
        ? { label: t("chat.queuedCount", { count: thread.queued_count }), spinning: false }
        : null;
  }
}

export type NativeHistorySection = "pinned" | "today" | "yesterday" | "week" | "older";

export type NativeDrawerRow =
  | { kind: "section"; key: string; section: NativeHistorySection }
  | { kind: "thread"; key: string; thread: SidebarThreadSummary };

export function sectionLabel(section: NativeHistorySection): string {
  switch (section) {
    case "pinned":
      return t("nav.sidebar.pinned");
    case "today":
      return t("nav.sidebar.group.today");
    case "yesterday":
      return t("nav.sidebar.group.yesterday");
    case "week":
      return t("nav.sidebar.group.week");
    case "older":
      return t("nav.sidebar.group.older");
  }
}

function nanosecondTimeKey(value: string): string {
  return value.replace(
    /(?:\.(\d+))?Z$/,
    (_match, fraction: string | undefined) => `.${(fraction ?? "").padEnd(9, "0")}Z`,
  );
}

/** Matches server SQL & Expo `compareSessions`: `(pinned_at IS NOT NULL) DESC, COALESCE(pinned_at, updated_at) DESC, id DESC`. */
export function compareNativeThreads(a: SidebarThreadSummary, b: SidebarThreadSummary): number {
  const aPinned = Boolean(a.pinned_at);
  const bPinned = Boolean(b.pinned_at);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  const aTime = nanosecondTimeKey(a.pinned_at || a.updated_at);
  const bTime = nanosecondTimeKey(b.pinned_at || b.updated_at);
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

/**
 * Matches Expo `SessionDrawer.tsx` `drawerRows` + `shared/sessionGroups.ts`:
 * pinned rows first, then remaining direct conversations bucketed into Today / Yesterday / Last 7 days / Older.
 */
export function buildNativeDrawerRows(
  threads: readonly SidebarThreadSummary[],
  pendingPins: ReadonlyMap<string, string | null>,
  now = new Date(),
): NativeDrawerRow[] {
  const direct = threads
    .filter((thread) => thread.kind === "direct")
    .map((thread) =>
      pendingPins.has(thread.id) ? { ...thread, pinned_at: pendingPins.get(thread.id) } : thread,
    );

  const pinned = direct.filter((item) => Boolean(item.pinned_at)).sort(compareNativeThreads);
  const unpinned = direct.filter((item) => !item.pinned_at).sort(compareNativeThreads);

  const rows: NativeDrawerRow[] = [];
  if (pinned.length > 0) {
    rows.push({ kind: "section", key: "section:pinned", section: "pinned" });
    for (const thread of pinned) rows.push({ kind: "thread", key: thread.id, thread });
  }

  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const buckets: Record<Exclude<NativeHistorySection, "pinned">, SidebarThreadSummary[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };
  for (const thread of unpinned) {
    const at = Date.parse(thread.updated_at);
    const key: Exclude<NativeHistorySection, "pinned"> =
      !Number.isFinite(at) || at < startToday - 6 * DAY_MS
        ? "older"
        : at >= startToday
          ? "today"
          : at >= startToday - DAY_MS
            ? "yesterday"
            : "week";
    buckets[key].push(thread);
  }

  for (const key of ["today", "yesterday", "week", "older"] as const) {
    const items = buckets[key];
    if (items.length === 0) continue;
    rows.push({ kind: "section", key: `section:${key}`, section: key });
    for (const thread of items) rows.push({ kind: "thread", key: thread.id, thread });
  }

  return rows;
}
