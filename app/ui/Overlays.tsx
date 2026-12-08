import { Text, View, type JSX, type ViewStyle } from "nsh";
import {
  Command as BaseCommand,
  ContextMenu as BaseContextMenu,
  Dialog as BaseDialog,
  Menu as BaseMenu,
  MenuItem as BaseMenuItem,
  MenuSeparator as BaseMenuSeparator,
  Popover as BasePopover,
  Sheet as BaseSheet,
  type CommandEntry,
  type CommandItem,
  type MenuButtonItem,
  type Placement,
  type Align,
} from "nsh/base";
import { Button, IconButton } from "./primitives";
import { Icon, type IconName } from "./Icon";

// ── OchiDialog ───────────────────────────────────────────────────────────────

export interface OchiDialogProps {
  open: boolean;
  title?: string;
  description?: string;
  role?: "dialog" | "alertdialog";
  maxWidth?: number;
  footer?: JSX.Element;
  onClose: () => void;
  children?: JSX.Element;
  class?: string;
}

export function OchiDialog(props: OchiDialogProps) {
  return (
    <BaseDialog
      open={props.open}
      role={props.role ?? "dialog"}
      animation="fade"
      accessibilityLabel={props.title}
      accessibilityDescription={props.description}
      backdropClass="bg-scrim"
      class="flex-1 items-center justify-center p-4"
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <View
        class={`w-full rounded-(--radius-dialog) bg-raised border border-border overflow-hidden ${props.class ?? ""}`}
        style={{ maxWidth: props.maxWidth ?? 460 }}
      >
        <If when={props.title}>
          <View class="flex-row items-center justify-between gap-3 px-4 pt-4 pb-2">
            <View class="flex-1 gap-0.5">
              <Text class="text-[15px] font-semibold text-foreground">{props.title}</Text>
              <If when={props.description}>
                {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
              </If>
            </View>
            <IconButton
              icon="x"
              size="sm"
              accessibilityLabel="Close"
              onPress={props.onClose}
            />
          </View>
        </If>
        <View class="px-4 py-2">{props.children}</View>
        <If when={props.footer}>
          <View class="flex-row items-center justify-end gap-2 px-4 py-3 border-t border-border bg-sunken/40">
            {props.footer}
          </View>
        </If>
      </View>
    </BaseDialog>
  );
}

// ── ConfirmDialog ────────────────────────────────────────────────────────────

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  return (
    <OchiDialog
      open={props.open}
      role="alertdialog"
      title={props.title}
      description={props.description}
      maxWidth={400}
      onClose={props.onClose}
      footer={
        <>
          <Button
            variant="ghost"
            label={props.cancelLabel ?? "Cancel"}
            disabled={props.loading}
            onPress={props.onClose}
          />
          <Button
            variant={props.destructive ? "danger" : "primary"}
            label={props.confirmLabel}
            loading={props.loading}
            onPress={props.onConfirm}
          />
        </>
      }
    />
  );
}

// ── OchiSheet ────────────────────────────────────────────────────────────────

export interface OchiSheetProps {
  open: boolean;
  title?: string;
  header?: JSX.Element;
  side?: Placement;
  grabber?: boolean;
  footer?: JSX.Element;
  onClose: () => void;
  children?: JSX.Element;
  class?: string;
  popupStyle?: ViewStyle;
}

export function OchiSheet(props: OchiSheetProps) {
  const side = () => props.side ?? "bottom";
  const isBottom = () => side() === "bottom";

  return (
    <BaseSheet
      open={props.open}
      side={side()}
      closeOnSwipe={isBottom()}
      grabber={props.grabber ?? isBottom()}
      grabberClass="w-9 h-1 rounded-(--radius-pill) bg-line-strong self-center my-2"
      backdropClass="bg-scrim"
      popupClass={`bg-raised border-border ${isBottom() ? "rounded-t-(--radius-dialog) border-t" : "border-l"} ${props.class ?? ""}`}
      popupStyle={props.popupStyle}
      accessibilityLabel={props.title}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      footer={props.footer}
      footerClass="px-4 py-3 border-t border-border"
    >
      <View class="flex-1">
        {props.header ?? (
          <If when={props.title}>
            <View class="flex-row items-center justify-between gap-2 px-4 py-3 border-b border-border">
              <Text class="text-[14px] font-semibold text-foreground">{props.title}</Text>
              <IconButton icon="x" size="sm" accessibilityLabel="Close" onPress={props.onClose} />
            </View>
          </If>
        )}
        <View class="flex-1 p-4">{props.children}</View>
      </View>
    </BaseSheet>
  );
}

// ── OchiMenu & OchiContextMenu ───────────────────────────────────────────────

export interface OchiMenuEntry {
  kind?: "item" | "separator";
  id?: string;
  label?: string;
  icon?: IconName;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
}

export interface OchiMenuProps {
  trigger: JSX.Element;
  entries: readonly OchiMenuEntry[];
  placement?: Placement;
  align?: Align;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

function renderMenuEntries(entries: readonly OchiMenuEntry[]) {
  return entries.map((entry) => {
    if (entry.kind === "separator") {
      return <BaseMenuSeparator class="h-px my-1 bg-border" />;
    }
    return (
      <BaseMenuItem
        disabled={entry.disabled}
        destructive={entry.destructive}
        checked={entry.checked}
        onSelect={entry.onSelect}
        class="group flex-row items-center gap-2 rounded-(--radius-item) px-2.5 py-2 hover:bg-hover focus:bg-hover data-destructive:hover:bg-danger-soft disabled:opacity-40"
      >
        <If when={entry.icon}>
          {(ic) => (
            <Icon
              name={ic()}
              size={14}
              tone={entry.destructive ? "destructive" : "ink2"}
            />
          )}
        </If>
        <Text
          class={`flex-1 text-[13px] truncate ${entry.destructive ? "text-destructive" : "text-popover-foreground"}`}
        >
          {entry.label ?? ""}
        </Text>
        <If when={entry.shortcut}>
          {(sc) => <Text class="text-[11px] font-mono text-subtle">{sc()}</Text>}
        </If>
        <If when={entry.checked}>
          <Icon name="check" size={13} tone="primary" />
        </If>
      </BaseMenuItem>
    );
  });
}

/** Desktop popover + mobile sheet menu built on `nsh/base` `Menu`. */
export function OchiMenu(props: OchiMenuProps) {
  return (
    <BaseMenu
      open={props.open}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "start"}
      offset={6}
      trigger={props.trigger}
      popupClass="min-w-[188px] rounded-(--radius-panel) bg-popover border border-border p-1 transition-all"
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      backdropClass="bg-scrim"
      onOpenChange={({ open }) => props.onOpenChange?.(open)}
    >
      {renderMenuEntries(props.entries)}
    </BaseMenu>
  );
}

export interface OchiContextMenuProps {
  trigger: JSX.Element;
  entries: readonly OchiMenuEntry[];
  /** Optional native iOS/Android system menu items. */
  nativeItems?: MenuButtonItem[];
  title?: string;
  onNativeSelect?: (id: string) => void;
}

export function OchiContextMenu(props: OchiContextMenuProps) {
  return (
    <BaseContextMenu
      trigger={props.trigger}
      items={props.nativeItems}
      title={props.title}
      popupClass="min-w-[188px] rounded-(--radius-panel) bg-popover border border-border p-1 transition-all"
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      backdropClass="bg-scrim"
      onSelect={({ id }) => props.onNativeSelect?.(id)}
    >
      {renderMenuEntries(props.entries)}
    </BaseContextMenu>
  );
}

// ── OchiPopover ──────────────────────────────────────────────────────────────

export interface OchiPopoverProps {
  trigger: JSX.Element;
  open?: boolean;
  placement?: Placement;
  align?: Align;
  onOpenChange?: (open: boolean) => void;
  children?: JSX.Element;
  popupClass?: string;
}

export function OchiPopover(props: OchiPopoverProps) {
  return (
    <BasePopover
      open={props.open}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "center"}
      offset={6}
      trigger={props.trigger}
      popupClass={`rounded-(--radius-panel) bg-popover border border-border p-2.5 transition-all ${props.popupClass ?? ""}`}
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      onOpenChange={({ open }) => props.onOpenChange?.(open)}
    >
      {props.children}
    </BasePopover>
  );
}

// ── OchiCommandPalette ───────────────────────────────────────────────────────

export interface OchiCommandPaletteProps {
  open: boolean;
  items: CommandItem[];
  query?: string;
  placeholder?: string;
  emptyLabel?: string;
  loading?: boolean;
  filterable?: boolean;
  renderItem?: (entry: CommandEntry) => JSX.Element;
  onQueryChange?: (query: string) => void;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function OchiCommandPalette(props: OchiCommandPaletteProps) {
  return (
    <BaseDialog
      open={props.open}
      animation="fade"
      accessibilityLabel={props.placeholder ?? "Search"}
      backdropClass="bg-scrim"
      class="flex-1 items-center justify-start pt-16 px-4"
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <View class="w-full max-w-[540px] rounded-(--radius-dialog) bg-popover border border-border overflow-hidden">
        <BaseCommand
          items={props.items}
          query={props.query}
          filterable={props.filterable ?? true}
          renderItem={props.renderItem}
          loading={props.loading}
          autoFocus
          placeholder={props.placeholder ?? "Search conversations, bots, commands..."}
          searchAccessibilityLabel={props.placeholder ?? "Search"}
          searchBarClass="flex-row items-center gap-2 px-3.5 h-11 border-b border-border"
          searchClass="flex-1 text-[14px] text-foreground"
          searchPrefix={<Icon name="search" size={16} tone="muted" />}
          listClass="max-h-[360px] p-1.5"
          itemClass="flex-row items-center justify-between px-2.5 py-2 rounded-(--radius-item) hover:bg-hover focus:bg-hover text-[13px] text-popover-foreground"
          groupClass="px-2.5 pt-2 pb-1 text-[11px] font-medium text-muted-foreground"
          separatorClass="h-px my-1 bg-border"
          empty={
            <View class="py-8 items-center">
              <Text class="text-xs text-muted-foreground">
                {props.emptyLabel ?? "No matching results"}
              </Text>
            </View>
          }
          onQueryChange={({ query }) => props.onQueryChange?.(query)}
          onSelect={({ id }) => {
            props.onSelect(id);
            props.onClose();
          }}
          onCancel={props.onClose}
        />
      </View>
    </BaseDialog>
  );
}
