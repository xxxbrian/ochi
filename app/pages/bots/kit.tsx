import {
  Scroll,
  Text,
  View,
  cleanup,
  effect,
  platform,
  safeArea,
  signal,
  token,
  untracked,
  windowSize,
  type JSX,
  type Signal,
  type Tokens,
} from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { activeLocale } from "../../lib/state";
import { NativeIconButton, nativeTextStyle } from "../../shell/NativeSidebarChrome";
import { Button, Card, Icon, OchiDialog, OchiSheet, sectionDividerClass, toast, type BadgeTone, type IconName } from "../../ui";
import { errorText, isAbort } from "./api";

export { errorText, isAbort };

const nativePlatform = platform.os === "ios" || platform.os === "android";

// ── Layout ───────────────────────────────────────────────────────────────────

export type PanelLayout = "column" | "overlay" | "page";

export const PANEL_WIDTH = 360;

export function overlayPanelWidth(): number {
  return Math.min(380, Math.max(280, windowSize().width - 48));
}

export function hapticLight(): void {
  if (!nativePlatform) return;
  Haptics.impact("light");
}

export function hapticNotify(kind: "success" | "warning" | "error"): void {
  if (!nativePlatform) return;
  Haptics.notification(kind);
}

export async function confirmNativeBotAction(title: string, description: string, label: string): Promise<boolean> {
  const result = await AlertDialog.show({
    title,
    description,
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "confirm", label, role: "destructive" },
    ],
  });
  return result.action === "confirm";
}

export function waitingText(kind?: string | null): string {
  if (kind === "approval") return t("bots.needsApproval");
  if (kind === "question") return t("bots.waitingAnswer");
  if (kind === "computer_permission") return t("bots.needsComputer");
  if (kind === "uncertain") return t("bots.checkAction");
  return t("bots.needsAttention");
}

/** Web uses a middle overlay band. Native switches directly from a page to a side pane. */
export function panelLayout(): PanelLayout {
  const width = windowSize().width;
  if (width >= 1100 || (width >= 720 && (platform.os === "ios" || platform.os === "android"))) return "column";
  if (width >= 720) return "overlay";
  return "page";
}

export const isCompactWidth = () => windowSize().width < 720;

// ── Time ─────────────────────────────────────────────────────────────────────

function parseDate(iso?: string | null): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function timeOnly(date: Date): string {
  try {
    return new Intl.DateTimeFormat(activeLocale(), { timeStyle: "short" }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

export function formatDateTime(iso?: string | null, timeZone?: string): string {
  const date = parseDate(iso);
  if (!date) return iso ?? "";
  try {
    return new Intl.DateTimeFormat(activeLocale(), { dateStyle: "medium", timeStyle: "short", timeZone }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** "Today 14:05", "Yesterday 09:30" or a short date for list rows. */
export function friendlyTime(iso?: string | null): string {
  const date = parseDate(iso);
  if (!date) return "";
  const now = new Date();
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (diffDays === 0) return t("bots.dateToday", { time: timeOnly(date) });
  if (diffDays === 1) return t("bots.dateYesterday", { time: timeOnly(date) });
  try {
    return new Intl.DateTimeFormat(activeLocale(), { dateStyle: "medium" }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// ── Run status ───────────────────────────────────────────────────────────────

/** Human label of a run status. A cancelled run reads "Expired" only when its wait expired. */
export function runStatusLabel(status: string, expired?: boolean): string {
  switch (status) {
    case "completed":
      return t("process.status.completed");
    case "cancelled":
      return expired ? t("process.status.expired") : t("process.status.stopped");
    case "expired":
      return t("process.status.expired");
    case "failed":
      return t("process.status.failed");
    case "interrupted":
      return t("process.status.interrupted");
    case "running":
      return t("process.status.running");
    case "queued":
      return t("process.status.queued");
    case "waiting_user":
      return t("process.status.awaitingReply");
    case "waiting_resource":
      return t("process.status.waitingResource");
    case "cancelling":
      return t("process.status.stopping");
    default:
      return t("bots.peerStatusUnknown");
  }
}

export function runStatusTone(status: string, expired?: boolean): BadgeTone {
  if (status === "failed" || status === "interrupted") return "danger";
  if (status === "expired" || (status === "cancelled" && expired)) return "warning";
  if (status === "waiting_user" || status === "waiting_resource") return "warning";
  if (status === "running" || status === "queued" || status === "cancelling") return "accent";
  if (status === "completed") return "success";
  return "neutral";
}

// ── Bot colors (semantic tokens only) ────────────────────────────────────────

export function botBodyColor(color: string): string {
  return token(`bot-${color}` as keyof Tokens) as string;
}

export function botEyeColor(color: string): string {
  return token(`bot-${color}-eye` as keyof Tokens) as string;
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
 * A reloadable resource owned by the calling component. The latest request wins, older ones are
 * aborted, and everything is cancelled when the component goes away.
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
  return {
    data: () => data(),
    loading: () => loading(),
    error: () => error(),
    reload,
    set: (value) => data.set(value),
  };
}

/**
 * Runs `task` whenever `source()` changes, aborting the previous run first. The task starts untracked:
 * the transport reads the server origin and language while building a request, and an effect that
 * called it directly would re-fetch (and abort itself) whenever either changes.
 */
export function watchRequest<T>(
  source: () => T,
  task: (value: T, signal: AbortSignal) => void | Promise<void>,
): void {
  effect(() => {
    const value = source();
    const controller = new AbortController();
    untracked(() => {
      void task(value, controller.signal);
    });
    return () => controller.abort();
  });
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

// ── Building blocks ──────────────────────────────────────────────────────────

export function ErrorLine(props: { text: string | null | undefined; class?: string }) {
  return (
    <If when={props.text}>
      {(text) => (
        <View
          class={`flex-row items-center gap-2 rounded-(--radius-field) border border-danger-line bg-danger-soft px-3 py-2 ${props.class ?? ""}`}
        >
          <Icon name="alert-circle" size={14} tone="destructive" />
          <Text class="flex-1 text-xs text-destructive">{text()}</Text>
        </View>
      )}
    </If>
  );
}

export interface SectionProps {
  title?: string;
  description?: string;
  trailing?: JSX.Element;
  class?: string;
  children?: JSX.Element;
}

/** A titled, inset group with an outer border and separators between rows. */
export function Section(props: SectionProps) {
  return (
    <View class={`gap-2 ${props.class ?? ""}`}>
      <If when={props.title || props.trailing}>
        <View class="flex-row items-center justify-between gap-2 px-1">
          <View class="flex-1 gap-0.5 min-w-0">
            <If when={props.title}>
              {(title) => <Text class="text-xs font-semibold text-ink-2">{title()}</Text>}
            </If>
            <If when={props.description}>
              {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
            </If>
          </View>
          {props.trailing}
        </View>
      </If>
      <Card variant="raised" padding="none" class="overflow-hidden">
        {props.children}
      </Card>
    </View>
  );
}

/** Padded free-form block (forms, notes) inside a `Section`. */
export function Pad(props: { class?: string; children?: JSX.Element }) {
  return <View class={`p-3.5 gap-3 ${sectionDividerClass} ${props.class ?? ""}`}>{props.children}</View>;
}

export interface RowProps {
  title: string;
  hint?: string;
  icon?: IconName;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  onPress?: () => void;
  showChevron?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  class?: string;
}

/** One list row: optional icon or leading element, title + hint and a trailing control. */
export function Row(props: RowProps) {
  const body = (
    <>
      <If when={props.leading}>{props.leading}</If>
      <If when={!props.leading && props.icon}>
        {() => <Icon name={props.icon as IconName} size={16} tone={props.destructive ? "destructive" : "muted"} />}
      </If>
      <View class="flex-1 gap-0.5 min-w-0">
        <Text class={`text-[13px] ${props.destructive ? "text-destructive" : "text-foreground"}`}>{props.title}</Text>
        <If when={props.hint}>
          {(hint) => <Text class="text-xs text-muted-foreground">{hint()}</Text>}
        </If>
      </View>
      {props.trailing}
      <If when={props.onPress && !props.trailing && props.showChevron !== false}>
        <Icon name="chevron-right" size={14} tone="subtle" />
      </If>
    </>
  );
  return (
    <If
      when={props.onPress}
      else={
        <View class={`flex-row items-center gap-3 px-3.5 py-3 ${sectionDividerClass} ${props.class ?? ""}`}>
          {body}
        </View>
      }
    >
      <BaseButton
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel ?? props.title}
        onPress={() => props.onPress?.()}
        class={`flex-row items-center gap-3 px-3.5 py-3 ${sectionDividerClass} hover:bg-hover active:bg-active disabled:opacity-50 ${props.class ?? ""}`}
      >
        {body}
      </BaseButton>
    </If>
  );
}

export interface FormDialogProps {
  open: boolean;
  title: string;
  description?: string;
  saving?: boolean;
  saveDisabled?: boolean;
  saveLabel?: string;
  error?: string | null;
  maxWidth?: number;
  nativeSheet?: boolean;
  /** Omit for an informational dialog that only closes. */
  onSave?: () => void;
  onClose: () => void;
  children?: JSX.Element;
}

/** Dialog with a scrolling form body, a localized error line and Cancel / Save footer. */
export function FormDialog(props: FormDialogProps) {
  const footer = () => <>
    <Button variant="ghost" label={props.onSave ? t("common.cancel") : t("common.close")} disabled={props.saving} onPress={props.onClose} />
    <If when={props.onSave}>
      <Button variant="primary" label={props.saveLabel ?? t("common.save")} loadingLabel={t("common.saving")} loading={props.saving}
        disabled={props.saveDisabled} onPress={() => props.onSave?.()} />
    </If>
  </>;
  if (props.nativeSheet && nativePlatform) {
    return <OchiSheet
      open={props.open}
      title={props.title}
      onClose={props.onClose}
      popupStyle={{
        height: Math.max(0, windowSize().height - safeArea().top - 8),
        backgroundColor: token("sunken"),
        borderTopWidth: 0,
      }}
      header={
        <View class="min-h-[52px] flex-row items-center gap-3 px-4">
          <View class="w-10" />
          <Text class="flex-1 text-foreground text-center" style={{ ...nativeTextStyle(17, "semibold"), numberOfLines: 1 }}>
            {props.title}
          </Text>
          <NativeIconButton icon="x" label={t("common.close")} variant="glass" size={40} iconSize={20} onPress={props.onClose} />
        </View>
      }
    >
      <Scroll class="flex-1" contentClass="w-full max-w-[640px] self-center gap-3" style={{ paddingBottom: safeArea().bottom + 24 }}>
        {props.children}
        <ErrorLine text={props.error} />
        <View class="flex-row items-center justify-end gap-2">{footer()}</View>
      </Scroll>
    </OchiSheet>;
  }
  return <OchiDialog open={props.open} title={props.title} description={props.description} maxWidth={props.maxWidth ?? 480}
    onClose={props.onClose} footer={footer()}>
    {/* The footer stays outside the scroll, so the body takes what the window leaves after the dialog's padding, title and footer. */}
    <Scroll style={{ maxHeight: Math.max(200, windowSize().height - 32 - 150) }} contentClass="gap-3 py-1">
      {props.children}
      <ErrorLine text={props.error} />
    </Scroll>
  </OchiDialog>;
}
