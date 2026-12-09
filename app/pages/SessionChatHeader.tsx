import { Text, View, colorScheme, platform, signal } from "nsh";
import { AlertDialog, Button as BaseButton, MenuButton, type MenuButtonItem } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { activeLook, preferences } from "../lib/state";
import { NativeGlassSurface } from "../shell/NativeSidebarChrome";
import { legacyPalette } from "../theme/looks";
import {
  Button,
  ConfirmDialog,
  Icon,
  IconButton,
  InputField,
  OchiDialog,
  OchiMenu,
  type OchiMenuEntry,
} from "../ui";

// The GTK host does not ellipsize a single-line Text inside the 360px trigger, so the
// shown title is clipped to its width (wide glyphs count double); the full title stays accessible.
const TITLE_UNITS = 38;
function clipTitle(title: string): string {
  let used = 0;
  const out: string[] = [];
  for (const ch of title) {
    const w = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u.test(ch) ? 2 : 1;
    if (used + w > TITLE_UNITS) return `${out.join("").trimEnd()}…`;
    used += w;
    out.push(ch);
  }
  return title;
}

export interface SessionChatHeaderProps {
  isCompact: boolean;
  isNativeMobile: boolean;
  isEmpty?: boolean;
  threadId: string | null;
  projectId: string | null;
  projectName: string | null;
  threadTitle: string;
  isPinned: boolean;
  isRunning: boolean;
  isWaiting: boolean;
  runStatus?: string | null;
  waitingKind?: string;
  runExpired: boolean;
  reconnecting: boolean;
  posting: boolean;
  computerDockOpen: boolean;
  onToggleSidebar: () => void;
  onOpenProject: (projectId: string) => void;
  onToggleComputer: () => void;
  onNewChat: () => void;
  onTogglePin: () => void;
  onExportMarkdown: () => void;
  onRequestRename: (nextTitle: string) => Promise<void>;
  onRequestDelete: () => Promise<void>;
}

function headerBarHeight(): number {
  const density = preferences().ui.density;
  if (density === "compact") return 46;
  if (density === "comfortable") return 58;
  return 52 * legacyPalette(activeLook()).flags.density;
}

function compactWebActionSize(): number {
  return 32 * legacyPalette(activeLook()).flags.density;
}

function headerMenuItems(isPinned: boolean): MenuButtonItem[] {
  return [
    {
      id: "pin",
      label: isPinned ? t("nav.sidebar.unpin") : t("nav.sidebar.pin"),
      icon: isPinned ? "pin.slash" : "pin",
    },
    {
      id: "rename",
      label: t("common.rename"),
      icon: "pencil",
    },
    {
      id: "export",
      label: t("nav.sidebar.export"),
      icon: "square.and.arrow.up",
    },
    {
      id: "danger-group",
      label: "",
      inline: true,
      items: [
        {
          id: "delete",
          label: t("common.delete"),
          icon: "trash",
          destructive: true,
        },
      ],
    },
  ];
}

export function SessionChatHeader(props: SessionChatHeaderProps) {
  const renameOpen = signal(false);
  const renameDraft = signal("");
  const renameSubmitting = signal(false);

  const deleteOpen = signal(false);
  const deleteSubmitting = signal(false);

  const statusText = () => {
    if (props.reconnecting) return t("process.status.reconnecting");
    if (props.isWaiting) {
      return props.waitingKind === "computer_permission"
        ? t("process.status.awaitingPermission")
        : t("process.status.awaitingReply");
    }
    if (props.runStatus === "queued") return t("process.status.queued");
    if (props.runStatus === "waiting_resource") return t("process.status.waitingWorkspace");
    if (props.runStatus === "cancelling") return t("process.status.stopping");
    if (props.posting || props.isRunning) return t("process.status.working");
    switch (props.runStatus) {
      case "completed": return t("process.status.completed");
      case "failed": return t("process.status.failed");
      case "cancelled": return t(props.runExpired ? "process.status.expired" : "process.status.stopped");
      case "interrupted": return t("process.status.interrupted");
      default: return "";
    }
  };

  const triggerRename = () => {
    if (!props.threadId) return;
    if (props.isNativeMobile) {
      void AlertDialog.show({
        title: t("chat.rename"),
        input: {
          defaultValue: props.threadTitle,
          placeholder: t("chat.name"),
          selectTextOnFocus: true,
          required: true,
        },
        actions: [
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
          { id: "save", label: t("common.save"), role: "default" },
        ],
      }).then((res) => {
        if (res.action === "save" && res.value?.trim()) {
          void props.onRequestRename(res.value.trim());
        }
      });
      return;
    }
    renameDraft.set(props.threadTitle);
    renameOpen.set(true);
  };

  const triggerDelete = () => {
    if (!props.threadId) return;
    if (props.isNativeMobile) {
      void AlertDialog.show({
        title: t("chat.deleteConfirm"),
        description: t("nav.sidebar.deleteBody", { title: props.threadTitle }),
        actions: [
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
          { id: "delete", label: t("common.delete"), role: "destructive" },
        ],
      }).then((res) => {
        if (res.action === "delete") {
          void props.onRequestDelete();
        }
      });
      return;
    }
    deleteOpen.set(true);
  };

  const handleMenuAction = (id: string) => {
    if (props.isNativeMobile) Haptics.selection();
    switch (id) {
      case "pin":
        props.onTogglePin();
        break;
      case "rename":
        triggerRename();
        break;
      case "export":
        props.onExportMarkdown();
        break;
      case "delete":
        triggerDelete();
        break;
    }
  };

  const desktopEntries = (): OchiMenuEntry[] => [
    {
      id: "pin",
      label: props.isPinned ? t("nav.sidebar.unpin") : t("nav.sidebar.pin"),
      icon: "pin",
      onSelect: props.onTogglePin,
    },
    {
      id: "rename",
      label: t("common.rename"),
      icon: "edit",
      onSelect: triggerRename,
    },
    {
      id: "export",
      label: t("nav.sidebar.export"),
      icon: "download",
      onSelect: props.onExportMarkdown,
    },
    { kind: "separator" },
    {
      id: "delete",
      label: t("common.delete"),
      icon: "trash",
      destructive: true,
      onSelect: triggerDelete,
    },
  ];

  const renderStatusBadge = (compactLine: boolean) => {
    const label = statusText();
    if (!label || !props.threadId) return null;
    const isDanger = props.runStatus === "failed";
    const isDone = props.runStatus === "completed" && !props.posting && !props.reconnecting;
    return (
      <View class="flex-row items-center gap-1.5 min-w-0">
        <If when={isDone}>
          <Icon name="check" size={compactLine ? 11 : 13} tone="subtle" />
        </If>
        <Text
          class={`${compactLine ? "text-[11px]" : "text-[12px]"} ${isDanger ? "text-destructive" : "text-muted-foreground"} truncate`}
          style={{ numberOfLines: 1 }}
        >
          {label}
        </Text>
      </View>
    );
  };

  const renderDialogs = () => (
    <>
      <OchiDialog
        open={renameOpen()}
        title={t("chat.rename")}
        maxWidth={420}
        onClose={() => {
          if (!renameSubmitting()) renameOpen.set(false);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              label={t("common.cancel")}
              disabled={renameSubmitting()}
              onPress={() => renameOpen.set(false)}
            />
            <Button
              variant="primary"
              label={t("common.save")}
              loading={renameSubmitting()}
              disabled={!renameDraft().trim()}
              onPress={() => {
                const next = renameDraft().trim();
                if (!next) return;
                renameSubmitting.set(true);
                void props
                  .onRequestRename(next)
                  .then(() => {
                    renameOpen.set(false);
                  })
                  .finally(() => renameSubmitting.set(false));
              }}
            />
          </>
        }
      >
        <InputField
          value={renameDraft()}
          placeholder={t("chat.name")}
          autoFocus
          onChange={({ value }) => renameDraft.set(value)}
          onSubmit={() => {
            const next = renameDraft().trim();
            if (!next || renameSubmitting()) return;
            renameSubmitting.set(true);
            void props
              .onRequestRename(next)
              .then(() => {
                renameOpen.set(false);
              })
              .finally(() => renameSubmitting.set(false));
          }}
        />
      </OchiDialog>

      <ConfirmDialog
        open={deleteOpen()}
        title={t("chat.deleteConfirm")}
        description={t("nav.sidebar.deleteBody", { title: props.threadTitle })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleteSubmitting()}
        onConfirm={() => {
          deleteSubmitting.set(true);
          void props
            .onRequestDelete()
            .then(() => {
              deleteOpen.set(false);
            })
            .finally(() => deleteSubmitting.set(false));
        }}
        onClose={() => {
          if (!deleteSubmitting()) deleteOpen.set(false);
        }}
      />
    </>
  );

  // ── Native Expo / iOS / Android Navigation Header ──────────────────────────
  if (props.isNativeMobile) {
    const glassFill = () => platform.os === "android" && colorScheme() === "dark"
      ? legacyPalette(activeLook()).colors.glass.androidDarkVeil
      : undefined;
    return (
      <>
        <View class="flex-row items-center gap-2.5 px-3 pt-[3px] pb-2">
          <If when={props.isCompact}>
            <NativeGlassSurface interactive style={{ backgroundColor: glassFill(), flexShrink: 0 }}>
              <BaseButton
                accessibilityLabel={t("nav.sidebar.open")}
                onPress={props.onToggleSidebar}
                class="w-11 h-11 rounded-(--radius-pill) items-center justify-center active:bg-active"
              >
                <Icon name="menu" size={22} strokeWidth={1.8} tone="foreground" />
              </BaseButton>
            </NativeGlassSurface>
          </If>

          <View class="flex-1 min-w-0 justify-center gap-0.5">
            <If when={props.projectName && props.projectId}>
              <BaseButton
                onPress={() => {
                  if (props.projectId) props.onOpenProject(props.projectId);
                }}
                class="flex-row items-center gap-1 self-start max-w-full"
              >
                <Icon name="folder" size={12} tone="muted" />
                <Text class="text-[12px] font-medium text-muted-foreground truncate" style={{ numberOfLines: 1 }}>
                  {props.projectName ?? ""}
                </Text>
                <Icon name="chevron-right" size={11} tone="subtle" />
              </BaseButton>
            </If>

            <Text
              class={`${props.threadId ? "text-[15px] leading-[20px]" : "text-[17px] leading-[22px]"} font-medium text-foreground truncate`}
              style={{ numberOfLines: 1 }}
            >
              {props.threadId ? props.threadTitle : "Ochi"}
            </Text>

            {renderStatusBadge(true)}
          </View>

          <NativeGlassSurface
            interactive
            style={{ height: 44, flexDirection: "row", alignItems: "center", flexShrink: 0, backgroundColor: glassFill() }}
          >
            <BaseButton
              accessibilityLabel={t("computer.title")}
              selected={props.computerDockOpen}
              onPress={props.onToggleComputer}
              class={`w-11 h-11 rounded-(--radius-pill) items-center justify-center ${props.computerDockOpen ? "bg-accent-soft" : "active:bg-active"}`}
            >
              <Icon
                name="monitor"
                size={20}
                strokeWidth={props.computerDockOpen ? 2.1 : 1.8}
                tone={props.computerDockOpen ? "primary" : "foreground"}
              />
            </BaseButton>

            <BaseButton
              accessibilityLabel={t("chat.new")}
              onPress={props.onNewChat}
              class="w-11 h-11 rounded-(--radius-pill) items-center justify-center active:bg-active"
            >
              <Icon name="edit" size={21} strokeWidth={1.8} tone="foreground" />
            </BaseButton>

            <If when={props.threadId}>
              <MenuButton
                title={props.threadTitle}
                accessibilityLabel={t("chat.options")}
                items={headerMenuItems(props.isPinned)}
                onSelect={({ id }) => handleMenuAction(id)}
                class="w-11 h-11 rounded-(--radius-pill) items-center justify-center active:bg-active"
              >
                <Icon name="more-horizontal" size={21} strokeWidth={1.8} tone="foreground" />
              </MenuButton>
            </If>
          </NativeGlassSurface>
        </View>
        {renderDialogs()}
      </>
    );
  }

  // ── Web / Desktop Topbar ───────────────────────────────────────────────────
  return (
    <>
      <View
        class="flex-row items-center gap-1 px-3 shrink-0"
        style={{ height: headerBarHeight() }}
      >
        <If when={props.isCompact}>
          <IconButton
            icon="sidebar"
            size="md"
            style={{ width: compactWebActionSize(), height: compactWebActionSize() }}
            accessibilityLabel={t("nav.sidebar.open")}
            onPress={props.onToggleSidebar}
          />
        </If>

        <If when={!props.isEmpty && props.projectName && props.projectId}>
          <View class="flex-row items-center gap-0.5 min-w-0 shrink-1">
            <BaseButton
              onPress={() => {
                if (props.projectId) props.onOpenProject(props.projectId);
              }}
              class="flex-row items-center gap-1.5 h-[32px] px-2 rounded-(--radius-md) hover:bg-hover active:bg-active max-w-[180px]"
            >
              <Icon name="folder" size={13} tone="muted" />
              <Text class="text-[13px] font-medium text-muted-foreground truncate" style={{ numberOfLines: 1 }}>
                {props.projectName ?? ""}
              </Text>
            </BaseButton>
            <Icon name="chevron-right" size={13} tone="subtle" />
          </View>
        </If>

        <If when={!props.isEmpty}>
          <If
            when={props.threadId}
            else={
              <View class="px-2 py-1 min-w-0">
                <Text class="text-[14px] font-semibold text-foreground truncate" style={{ numberOfLines: 1 }}>
                  {props.threadTitle}
                </Text>
              </View>
            }
          >
            <OchiMenu
              placement="bottom"
              align="start"
              entries={desktopEntries()}
              trigger={
                <BaseButton
                  accessibilityLabel={t("chat.options")}
                  class="flex-row items-center gap-1 h-[32px] px-2 rounded-(--radius-md) hover:bg-hover active:bg-active max-w-[360px] min-w-0"
                >
                  <If when={props.isPinned}>
                    <Icon name="pin" size={12} tone="muted" class="shrink-0" />
                  </If>
                  <Text accessibilityLabel={props.threadTitle} class="min-w-0 shrink text-[14px] font-semibold text-foreground truncate" style={{ numberOfLines: 1 }}>
                    {clipTitle(props.threadTitle)}
                  </Text>
                  <Icon name="chevron-down" size={13} tone="muted" class="shrink-0" />
                </BaseButton>
              }
            />
          </If>
        </If>

        <View class="flex-1 min-w-2" />

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={!props.isCompact && !props.isEmpty}>
            <View class="px-2">{renderStatusBadge(false)}</View>
          </If>

          <If when={props.isCompact}>
            <IconButton
              icon="edit"
              size="md"
              style={{ width: compactWebActionSize(), height: compactWebActionSize() }}
              accessibilityLabel={t("chat.new")}
              onPress={props.onNewChat}
            />
          </If>
        </View>
      </View>

      {renderDialogs()}
    </>
  );
}
