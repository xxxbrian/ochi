import { Text, View, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Icon, type IconName } from "../../ui";
import { transport } from "../../lib/state";
import { Banner, createLoader, sectionDividerClass, type Loader } from "../settings/kit";
import type { AdminModelDto, AdminSettingsDto, ProviderDto } from "./api";

export const ADMIN_PREFIX = "/api/v1/admin";

export interface AdminLayout {
  heading: (actions?: JSX.Element, toolbar?: JSX.Element) => JSX.Element;
  body: (children: JSX.Element) => JSX.Element;
}

export function confirmMatches(value: string, name: string): boolean {
  return name.trim() !== "" && value.trim() === name.trim();
}

/** Parses a numeric text field; empty or invalid text yields `fallback`. */
export function intFrom(text: string, fallback: number): number {
  const parsed = Number.parseInt(text.trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function adminList<T>(path: string): Loader<T[]> {
  return createLoader((signal) => transport.getList<T>(`${ADMIN_PREFIX}${path}`, signal));
}

/** Skills and MCP servers are proxied from the control workspace, which lists them as a bare array. */
export function adminComponents<T>(kind: "skills" | "mcp"): Loader<T[]> {
  return createLoader((signal) => transport.get<T[]>(`${ADMIN_PREFIX}/${kind}`, signal));
}

export function adminProviders(): Loader<ProviderDto[]> {
  return adminList<ProviderDto>("/providers");
}

export function adminModels(): Loader<AdminModelDto[]> {
  return adminList<AdminModelDto>("/models");
}

export interface AdminSettings {
  loader: Loader<AdminSettingsDto>;
  /** Saves the supplied fields and resolves the authoritative settings. */
  save: (patch: Partial<AdminSettingsDto>, signal?: AbortSignal) => Promise<AdminSettingsDto>;
}

/** Site settings are merged and validated on the server. */
export function adminSettings(): AdminSettings {
  const loader = createLoader((signal) => transport.get<AdminSettingsDto>(`${ADMIN_PREFIX}/settings`, signal));
  const save = async (patch: Partial<AdminSettingsDto>, signal?: AbortSignal): Promise<AdminSettingsDto> => {
    if (!loader.data()) throw new Error(t("admin.loadFailed"));
    const saved = await transport.patch<AdminSettingsDto>(`${ADMIN_PREFIX}/settings`, patch, signal);
    if (!signal?.aborted) loader.set(saved);
    return saved;
  };
  return { loader, save };
}

export function providerName(providers: readonly ProviderDto[] | null | undefined, id?: string | null): string {
  return providers?.find((provider) => provider.id === id)?.name ?? "";
}

export interface AdminItemProps {
  icon?: IconName;
  title: string;
  subtitle?: string;
  /** Badges shown under the title. */
  badges?: JSX.Element;
  /** Icon buttons / controls on the right. */
  actions?: JSX.Element;
  /** Result of the last action (test, sync…). */
  note?: { ok: boolean; text: string } | null;
  onPress?: () => void;
}

/** Admin list row: title, subtitle, badge strip, trailing actions and an optional outcome line. */
export function AdminItem(props: AdminItemProps) {
  const content = (
    <>
      <If when={props.icon}>{(icon) => <Icon name={icon()} size={16} tone="muted" />}</If>
      <View class="flex-1 gap-1 min-w-0">
        <Text class="text-[13px] font-medium text-foreground truncate">{props.title}</Text>
        <If when={props.subtitle}>
          {(subtitle) => <Text class="text-xs text-muted-foreground truncate">{subtitle()}</Text>}
        </If>
        <If when={props.badges}>
          <View class="flex-row flex-wrap items-center gap-1.5">{props.badges}</View>
        </If>
      </View>
    </>
  );
  return (
    <View class={sectionDividerClass}>
      <View class="flex-row items-center gap-3 px-3.5 py-3">
        <If
          when={props.onPress}
          else={<View class="flex-1 flex-row items-center gap-3 min-w-0">{content}</View>}
        >
          <BaseButton
            accessibilityLabel={props.title}
            onPress={() => props.onPress?.()}
            class="flex-1 flex-row items-center gap-3 min-w-0 rounded-(--radius-item) hover:bg-hover active:bg-active"
          >
            {content}
          </BaseButton>
        </If>
        <If when={props.actions}>
          <View class="flex-row items-center gap-1">{props.actions}</View>
        </If>
      </View>
      <If when={props.note}>
        {(note) => (
          <View class="px-3.5 pb-3">
            <Banner tone={note().ok ? "success" : "danger"} text={note().text} />
          </View>
        )}
      </If>
    </View>
  );
}

/** Two-column grid of label/value tiles for statistics. */
export function StatGrid(props: { children?: JSX.Element }) {
  return <View class="flex-row flex-wrap gap-2">{props.children}</View>;
}

export function StatTile(props: { label: string; value: string | number; hint?: string }) {
  return (
    <View class="flex-1 min-w-[140px] gap-1 rounded-(--radius-panel) border border-border bg-sunken p-3">
      <Text class="text-[11px] text-muted-foreground">{props.label}</Text>
      <Text class="text-[18px] font-semibold text-foreground">{props.value}</Text>
      <If when={props.hint}>{(hint) => <Text class="text-[11px] text-muted-foreground">{hint()}</Text>}</If>
    </View>
  );
}

/** `1234567` → `1.2M`. */
export function compactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}
