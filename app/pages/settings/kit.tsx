import {
  Scroll,
  Text,
  View,
  cleanup,
  context,
  platform,
  reduceMotion,
  safeArea,
  signal,
  token,
  type JSX,
  type Signal,
  type ViewStyle,
} from "nsh";
import { Button as BaseButton, Switch as BaseSwitch } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLocale, activeLook, lookMetrics, preferences, reloadAccountPreferences, updateAccountPreferences, type UserPreferencesDto } from "../../lib/state";
import { nativeHairline, nativeTextStyle } from "../../shell/NativeSidebarChrome";
import { legacyPalette, type OchiLookMetrics } from "../../theme/looks";
import {
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  OchiDialog,
  SkeletonRow,
  SwitchControl,
  sectionDividerClass,
  toast,
  type IconName,
} from "../../ui";
import { NativeComputerSwitch, resolveSwitchPalette } from "../../ui/NativeComputerSwitch";
import { errorText, isAbort } from "./api";

export { errorText, isAbort, sectionDividerClass };

// ── Layout helpers ───────────────────────────────────────────────────────────

export const nativeSettings = platform.os === "ios" || platform.os === "android";
export const settingsMotionReduced = () => reduceMotion() || preferences().ui.reduced_motion;
export function nativeSettingsText(size: number, weight?: Parameters<typeof nativeTextStyle>[1]) {
  const style = nativeTextStyle(size, weight);
  return { ...style, lineHeight: Math.round(style.fontSize * 1.4) };
}

function densityFactor() {
  const density = preferences().ui.density;
  return density === "compact" ? 0.88 : density === "comfortable" ? 1.12 : 1;
}

export function settingsDensity() {
  return densityFactor() * (activeLook() === "mono" ? 0.92 : 1);
}

export function settingsFontSize(size: keyof OchiLookMetrics["fontSize"]) {
  return lookMetrics().fontSize[size] * preferences().ui.font_scale_pct / 100;
}

export function settingsOutline(color: "border" | "line-strong"): ViewStyle {
  return {
    borderWidth: 0,
    boxShadow: `0 0 0 1px ${token(color)}, ${legacyPalette(activeLook()).shadow.hair}`,
  };
}

export function nativeSettingsSpace(key: keyof ReturnType<typeof legacyPalette>["space"]) {
  return Math.round(legacyPalette(activeLook()).space[key] * densityFactor());
}
export const SettingsPresentation = context<{
  mode: "desktop" | "native";
  saved?: (row?: string) => void;
  flashed?: () => string | null;
} | null>(null);

export function createSavedFeedback() {
  const saved = signal(false);
  const flashed = signal<string | null>(null);
  let timeout: number | undefined;
  cleanup(() => clearTimeout(timeout));
  return {
    saved,
    flashed,
    report(row?: string) {
      saved.set(true);
      flashed.set(row ?? null);
      clearTimeout(timeout);
      timeout = setTimeout(() => { saved.set(false); flashed.set(null); }, 1500);
    },
  };
}

export function SettingsSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  onChange: (value: boolean) => void;
}) {
  if (platform.os === "ios") {
    return <View class="w-[52px] items-center"><NativeComputerSwitch {...props} scale={1} /></View>;
  }
  if (platform.os !== "android") return <SwitchControl {...props} />;
  // BaseSwitch draws a solid-opacity track that clips its thumb to the track pill on Android;
  // keep the 20px thumb inset inside a 42x24 pill and use solid-track thumb contrast.
  const palette = () => resolveSwitchPalette(props.checked, false);
  return (
    <BaseSwitch checked={props.checked} disabled={props.disabled} accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint} onChange={({ checked }) => props.onChange(checked)}
      class="w-11 h-11 items-center justify-center disabled:opacity-45"
      trackClass="w-[42px] h-6 p-0.5 justify-center rounded-(--radius-pill) transition-colors"
      thumbClass="size-5 translate-x-0 checked:translate-x-[18px] rounded-(--radius-pill) transition-transform"
      trackStyle={{ backgroundColor: props.checked ? palette().onTintColor : palette().offTintColor }}
      thumbStyle={{ backgroundColor: palette().thumbTintColor }} />
  );
}

export function PreferencesError() {
  return <Banner text={preferences().error} action={<Button variant="ghost" size="sm" label={t("common.retry")} loading={preferences().loading} onPress={() => void reloadAccountPreferences()} />} />;
}

export function usePreferenceSave() {
  const presentation = SettingsPresentation();
  const writes = signal<ReadonlySet<string>>(new Set());
  let mounted = true;
  cleanup(() => { mounted = false; });

  const save = async (row: string, patch: Partial<UserPreferencesDto>, feedback = true) => {
    if (writes().has(row)) return false;
    writes.set(new Set([...writes(), row]));
    const saved = await updateAccountPreferences(patch);
    if (!mounted) return;
    writes.set(new Set([...writes()].filter((key) => key !== row)));
    if (saved && feedback) presentation?.saved?.(row);
    return saved;
  };

  return { pending: (row: string) => writes().has(row), save };
}

export interface NativeSubpage {
  title: () => string;
  render: (back: () => void) => JSX.Element;
  right?: () => JSX.Element;
}

export interface NativePaneNav {
  back: () => void;
  push: (subpage: NativeSubpage) => void;
}

export interface SettingsChromeProps<Page> {
  page: Page;
  renderPane: (id: import("./sections").SettingsPane, nav?: NativePaneNav) => JSX.Element;
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(activeLocale(), { dateStyle: "medium", timeStyle: "short" }).format(date);
  } catch {
    return date.toISOString();
  }
}

// ── Async state ──────────────────────────────────────────────────────────────

export interface Loader<T> {
  data: () => T | null;
  loading: () => boolean;
  error: () => string | null;
  reload: () => Promise<void>;
  set: (value: T | null) => void;
}

/**
 * A reloadable resource owned by the calling component. The latest request wins, older ones
 * are aborted, and everything is cancelled when the component goes away.
 */
export function createLoader<T>(fetcher: (signal: AbortSignal) => Promise<T>): Loader<T> {
  const data = signal<T | null>(null);
  const loading = signal(true);
  const error = signal<string | null>(null);
  let sequence = 0;
  let controller: AbortController | null = null;

  const reload = async (): Promise<void> => {
    const mine = ++sequence;
    controller?.abort();
    controller = new AbortController();
    loading.set(true);
    error.set(null);
    try {
      const value = await fetcher(controller.signal);
      if (mine === sequence) data.set(value);
    } catch (reason) {
      if (mine === sequence && !isAbort(reason)) error.set(errorText(reason));
    } finally {
      if (mine === sequence) loading.set(false);
    }
  };

  cleanup(() => {
    sequence += 1;
    controller?.abort();
  });
  void reload();
  return { data: () => data(), loading: () => loading(), error: () => error(), reload, set: (value) => data.set(value) };
}

/** Runs `fn` on an interval for as long as the calling component lives. */
export function poll(fn: () => void | Promise<void>, intervalMs: number): void {
  const id = setInterval(() => void fn(), intervalMs);
  cleanup(() => clearInterval(id));
}

/** Debounces `fn`; the pending call is dropped when the component goes away. */
export function debounced(fn: () => void, waitMs: number): () => void {
  let timer: number | undefined;
  cleanup(() => clearTimeout(timer));
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, waitMs);
  };
}

export interface BusyState {
  busy?: Signal<boolean>;
  error?: Signal<string | null>;
}

/** Wraps a mutation: toggles `busy`, records a localized `error`, resolves `undefined` on failure. */
export async function attempt<T>(state: BusyState, fn: () => Promise<T>): Promise<T | undefined> {
  state.busy?.set(true);
  state.error?.set(null);
  try {
    return await fn();
  } catch (reason) {
    if (!isAbort(reason)) state.error?.set(errorText(reason));
    return undefined;
  } finally {
    state.busy?.set(false);
  }
}

export function notify(title: string, tone: "default" | "success" | "warning" | "danger" = "success"): void {
  toast({ title, tone });
}

export function notifyError(reason: unknown): void {
  toast({ title: errorText(reason), tone: "danger", durationMs: 5200 });
}

// ── Page chrome ──────────────────────────────────────────────────────────────

export interface PageFrameProps {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  actions?: JSX.Element;
  wide?: boolean;
  scroll?: boolean;
  class?: string;
  children?: JSX.Element;
}

/** Header (back, title, actions) over a centered scrolling column. */
export function PageFrame(props: PageFrameProps) {
  return (
    <View class={`flex-1 bg-background ${props.class ?? ""}`}>
      <View class="flex-row items-center gap-2 px-3 h-12 border-b border-border bg-background">
        <If when={props.onBack}>
          <IconButton icon="arrow-left" accessibilityLabel={t("common.back")} onPress={() => props.onBack?.()} />
        </If>
        <View class="flex-1 min-w-0 px-1">
          <Text class="text-[14px] font-semibold text-foreground truncate">{props.title}</Text>
          <If when={props.subtitle}>
            {(sub) => <Text class="text-[11px] text-muted-foreground truncate">{sub()}</Text>}
          </If>
        </View>
        {props.actions}
      </View>
      <If
        when={props.scroll !== false}
        else={<View class="flex-1">{props.children}</View>}
      >
        <Scroll
          class="flex-1"
          contentClass={`p-4 gap-4 w-full self-center ${props.wide ? "max-w-[1100px]" : "max-w-[760px]"}`}
          style={{ paddingBottom: safeArea().bottom + 24 }}
        >
          {props.children}
        </Scroll>
      </If>
    </View>
  );
}

export interface SectionProps {
  title?: string;
  description?: string;
  trailing?: JSX.Element;
  note?: string;
  class?: string;
  grouped?: boolean;
  children?: JSX.Element;
}

/** The card owns its outer ring. Rows and blocks draw separators only between siblings. */
export function Section(props: SectionProps) {
  const mode = SettingsPresentation()?.mode;
  const native = mode === "native";
  const desktop = mode === "desktop";
  const palette = () => legacyPalette(activeLook());
  return (
    <View class={`gap-2 ${props.class ?? ""}`} style={native ? { gap: nativeSettingsSpace("2") } : desktop ? { gap: 6 } : undefined}>
      <If when={props.title || props.description || props.trailing}>
        <View class="flex-row items-center justify-between gap-2 px-1"
          style={native ? { paddingHorizontal: nativeSettingsSpace("4") } : desktop ? { minHeight: 28, paddingHorizontal: 2 } : undefined}>
          <View class="flex-1 gap-0.5 min-w-0">
            <If when={props.title}>
              {(title) => <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-muted-foreground"
                style={native ? nativeSettingsText(palette().type.sm, "medium") : desktop ? { fontSize: settingsFontSize("sm"), lineHeight: settingsFontSize("sm") * 1.5 } : undefined}>{title()}</Text>}
            </If>
            <If when={props.description}>
              {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
            </If>
          </View>
          {props.trailing}
        </View>
      </If>
      {props.grouped === false ? props.children : <Card variant="raised" padding="none" class="overflow-hidden" style={native ? {
        borderWidth: nativeHairline(),
        borderColor: palette().colors.line,
      } : desktop ? {
        backgroundColor: `color-mix(in oklab, ${token("raised")} 97%, ${token("ink")})`,
        ...settingsOutline("border"),
      } : undefined}>
        {props.children}
      </Card>}
      <Hint text={props.note} class={native ? "px-4" : "px-1"} />
    </View>
  );
}

/** Native rows use a physical-pixel separator, with no separator before the first row. */
function NativeSectionDivider() {
  return <View class="first:hidden" accessible={false} style={{ height: nativeHairline(), backgroundColor: legacyPalette(activeLook()).colors.line }} />;
}

/** Padded free-form block (forms, charts, code) inside a `Section`. */
export function Pad(props: { class?: string; children?: JSX.Element }) {
  return <View class={`p-3.5 gap-3 ${sectionDividerClass} ${props.class ?? ""}`}>{props.children}</View>;
}

export interface RowProps {
  title: string;
  hint?: string;
  detail?: string;
  footer?: JSX.Element;
  icon?: IconName;
  trailing?: JSX.Element;
  onPress?: () => void;
  destructive?: boolean;
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  feedbackKey?: string;
  wide?: boolean;
  class?: string;
}

/** One list row: optional icon, title + hint and a trailing control; pressable rows get a chevron. */
export function Row(props: RowProps) {
  const presentation = SettingsPresentation();
  const mode = presentation?.mode;
  const native = mode === "native";
  const desktop = mode === "desktop";
  const palette = () => legacyPalette(activeLook());
  const iconSize = () => Math.round(nativeSettingsText(palette().type.prose).fontSize + 5);
  const flash = () => !settingsMotionReduced() && props.feedbackKey && presentation?.flashed?.() === props.feedbackKey;
  const frame = () => `justify-center ${native ? "" : sectionDividerClass} ${mode ? "px-4" : "px-3.5"} ${props.class ?? ""} ${flash() ? "bg-accent-soft" : ""} ${props.feedbackKey && !settingsMotionReduced() ? "transition-colors duration-500" : ""}`;
  const rowStyle = () => ({
    minHeight: native ? 44 : desktop ? 54 * settingsDensity() : 0,
    paddingHorizontal: native ? nativeSettingsSpace("4") : undefined,
    paddingVertical: native ? nativeSettingsSpace("3") : 12 * (mode ? settingsDensity() : 1),
  });
  const body = (
    <>
      <View class={props.wide ? "gap-2.5" : "flex-row items-center gap-3"} style={native ? { gap: nativeSettingsSpace("3") } : desktop && !props.wide ? { gap: 16 } : undefined}>
        <If when={props.icon}>
          {(icon) => <Icon name={icon()} size={native ? iconSize() : 16} strokeWidth={native ? 1.8 : undefined} tone={props.destructive ? "destructive" : "muted"} />}
        </If>
        <View class={props.wide ? "gap-0.5 min-w-0" : "flex-1 gap-0.5 min-w-0"} style={native ? { gap: nativeSettingsSpace("1") } : desktop ? { gap: 1 } : undefined}>
          <Text class={props.destructive ? "text-destructive" : "text-foreground"} style={native
            ? nativeSettingsText(palette().type.prose)
            : desktop ? { fontSize: settingsFontSize("ui"), lineHeight: settingsFontSize("ui") * 1.5, fontWeight: 500 }
            : { fontSize: lookMetrics().fontSize.ui }}>
            {props.title}
          </Text>
          <If when={props.hint}>
            {(hint) => <Text class="text-muted-foreground" style={native
              ? nativeSettingsText(palette().type.sm)
              : desktop ? { fontSize: settingsFontSize("sm"), lineHeight: settingsFontSize("sm") * 1.45 }
              : { fontSize: lookMetrics().fontSize.sm }}>{hint()}</Text>}
          </If>
        </View>
        <If when={props.detail}>
          {(detail) => <Text class="max-w-[45%] text-[13px] text-muted-foreground truncate"
            style={native ? { ...nativeSettingsText(palette().type.ui), maxWidth: 160 } : undefined}>{detail()}</Text>}
        </If>
        {props.trailing}
        <If when={props.onPress && !props.trailing}>
          <If when={props.selected} else={<If when={props.selected === undefined}><Icon name="chevron-right" size={native ? iconSize() - 3 : 16} tone="subtle" /></If>}>
            <Icon name="check" size={native ? iconSize() - 2 : 17} tone="foreground" />
          </If>
        </If>
      </View>
      <If when={props.footer}><View class="mt-3" style={native ? { marginTop: nativeSettingsSpace("3") } : undefined}>{props.footer}</View></If>
    </>
  );
  return (
    <>
      {native ? <NativeSectionDivider /> : null}
      <If when={props.onPress} else={<View class={frame()} style={rowStyle()}>{body}</View>}>
        <BaseButton
          disabled={props.disabled}
          selected={props.selected}
          role={props.selected === undefined ? "button" : "radio"}
          accessibilityState={props.selected === undefined ? undefined : { checked: props.selected }}
          accessibilityLabel={props.accessibilityLabel ?? props.title}
          accessibilityDescription={props.detail}
          onPress={() => props.onPress?.()}
          class={`${frame()} hover:bg-hover active:bg-active disabled:opacity-50 ${props.selected && !mode ? "bg-active" : ""}`}
          style={rowStyle()}
        >
          {body}
        </BaseButton>
      </If>
    </>
  );
}

/** Determinate hairline progress (0..1) with an optional caption. */
export function ProgressBar(props: { value: number; label?: string }) {
  const percent = () => Math.round(Math.min(1, Math.max(0, props.value)) * 100);
  return (
    <View class="gap-1">
      <View class="h-1.5 rounded-(--radius-pill) bg-sunken border border-border overflow-hidden">
        <View class="h-full bg-primary" style={{ width: `${percent()}%` }} />
      </View>
      <If when={props.label}>
        {(label) => <Text class="text-xs text-muted-foreground">{label()}</Text>}
      </If>
    </View>
  );
}

/** Quiet explanatory line under a control. */
export function Hint(props: { text: string | null | undefined; class?: string }) {
  return (
    <If when={props.text}>
      {(text) => <Text class={`text-xs text-muted-foreground ${props.class ?? ""}`}>{text()}</Text>}
    </If>
  );
}

export type BannerTone = "danger" | "warning" | "success" | "neutral";

const BANNER_CLASS: Record<BannerTone, string> = {
  danger: "bg-danger-soft border-danger-line",
  warning: "bg-warning-soft border-warning-line",
  success: "bg-success-soft border-transparent",
  neutral: "bg-sunken border-border",
};

const BANNER_TEXT: Record<BannerTone, string> = {
  danger: "text-destructive",
  warning: "text-warning-ink",
  success: "text-success",
  neutral: "text-ink-2",
};

/** Inline status line (error, warning, confirmation). Renders nothing for an empty message. */
export function Banner(props: { text: string | null | undefined; tone?: BannerTone; action?: JSX.Element }) {
  const tone = () => props.tone ?? "danger";
  return (
    <If when={props.text}>
      {(text) => (
        <View
          class={`flex-row items-center gap-2 rounded-(--radius-field) border px-3 py-2 ${BANNER_CLASS[tone()]}`}
        >
          <Icon
            name={tone() === "success" ? "check" : "alert-circle"}
            size={14}
            tone={tone() === "danger" ? "destructive" : tone() === "warning" ? "warning" : tone() === "success" ? "success" : "ink2"}
          />
          <Text class={`flex-1 text-xs ${BANNER_TEXT[tone()]}`}>{text()}</Text>
          {props.action}
        </View>
      )}
    </If>
  );
}

/** Label / value pair for diagnostics grids. */
export function KeyValue(props: { label: string; value: string | number | null | undefined; mono?: boolean }) {
  return (
    <View class="flex-row items-start justify-between gap-3 py-1">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        class={`flex-1 text-xs text-foreground text-right ${props.mono ? "font-mono" : ""}`}
      >
        {props.value === null || props.value === undefined || props.value === "" ? "—" : String(props.value)}
      </Text>
    </View>
  );
}

// ── Loading boundary ─────────────────────────────────────────────────────────

export function ListSkeleton(props: { rows?: number }) {
  return (
    <View class="px-3.5 py-1">
      <Each of={Array.from({ length: props.rows ?? 4 }, (_, i) => i)} key={(i) => i}>
        {() => <SkeletonRow lines={2} />}
      </Each>
    </View>
  );
}

/** Shows skeleton rows until the first load lands, a retryable error if it never does, then `children`. */
export function AsyncView<T>(props: {
  loader: Loader<T>;
  rows?: number;
  errorTitle?: string;
  children: (data: () => NonNullable<T>) => JSX.Element;
}) {
  return (
    <If
      when={props.loader.data()}
      else={
        <If when={props.loader.error()} else={<ListSkeleton rows={props.rows} />}>
          {(message) => (
            <EmptyState
              icon="alert-circle"
              title={props.errorTitle ?? t("admin.loadFailed")}
              description={message()}
              action={<Button label={t("common.retry")} icon="refresh" turnIconOnLoad onPress={() => void props.loader.reload()} />}
            />
          )}
        </If>
      }
    >
      {(data) => props.children(data as () => NonNullable<T>)}
    </If>
  );
}

// ── Dialog ───────────────────────────────────────────────────────────────────

export interface FormDialogProps {
  open: boolean;
  title: string;
  description?: string;
  saveLabel?: string;
  saving?: boolean;
  saveDisabled?: boolean;
  /** Styles the confirm button as destructive. */
  destructive?: boolean;
  error?: string | null;
  maxWidth?: number;
  extraFooter?: JSX.Element;
  onSave?: () => void;
  onClose: () => void;
  children?: JSX.Element;
}

/** Scrolling form dialog with Cancel / Save footer and an inline error line. */
export function FormDialog(props: FormDialogProps) {
  return (
    <OchiDialog
      open={props.open}
      title={props.title}
      description={props.description}
      maxWidth={props.maxWidth ?? 520}
      onClose={props.onClose}
      footer={
        <>
          {props.extraFooter}
          <Button variant="ghost" label={props.onSave ? t("common.cancel") : t("common.close")} disabled={props.saving} onPress={props.onClose} />
          <If when={props.onSave}>
            <Button
              variant={props.destructive ? "danger" : "primary"}
              label={props.saveLabel ?? t("common.save")}
              loadingLabel={t("common.saving")}
              loading={props.saving}
              disabled={props.saveDisabled}
              onPress={() => props.onSave?.()}
            />
          </If>
        </>
      }
    >
      <Scroll class="max-h-[460px]" contentClass="gap-3 py-1">
        {props.children}
        <Banner text={props.error} />
      </Scroll>
    </OchiDialog>
  );
}

