import { Text, View, computed, effect, keymap, signal, token, type ViewRef } from "nsh";
import { Button, ContextMenu, Input, Menu, MenuSeparator } from "nsh/base";
import { t } from "nsh/i18n";
import { exportTranscript } from "../lib/exports";
import { transport } from "../lib/state";
import type { AppRoute, SidebarThreadSummary } from "../pages/routeTypes";
import { ConfirmDialog, Icon, LoadingDots, toast } from "../ui";
import { WebSidebarWave, webSidebarRunning } from "./WebSidebarBots";
import { WebSidebarGlyph, WebSidebarMenuAction, sidebarFocus, sidebarFont, sidebarMotion, sidebarPopupOffset, sidebarPopupStyle, sidebarRowHeight, sidebarTouch } from "./WebSidebarChrome";

const THREAD_MENU = "min-w-[200px] rounded-(--radius-panel) p-[5px] gap-px";

type SessionGroupKey = "pinned" | "today" | "yesterday" | "week" | "older";

function groupLabel(key: SessionGroupKey) {
  switch (key) {
    case "pinned": return t("nav.sidebar.pinned");
    case "today": return t("nav.sidebar.group.today");
    case "yesterday": return t("nav.sidebar.group.yesterday");
    case "week": return t("nav.sidebar.group.week");
    default: return t("nav.sidebar.group.older");
  }
}

async function exportMarkdown(thread: SidebarThreadSummary) {
  try {
    if (await exportTranscript(thread.id, thread.title || t("chat.newConversation"))) {
      toast({ title: t("nav.sidebar.exported"), tone: "success" });
    }
  } catch (error) {
    toast({ title: error instanceof Error ? error.message : t("nav.sidebar.exportFailed"), tone: "danger" });
  }
}

export function WebSidebarHistory(props: {
  route: AppRoute;
  threads: readonly SidebarThreadSummary[];
  hidden: boolean;
  disabled?: boolean;
  moreAvailable?: boolean;
  moreLoading?: boolean;
  onLoadMore?: () => void;
  onRefreshThreads: () => void | Promise<void>;
  onNavigate: (route: AppRoute) => void;
  onNewChat: () => void;
}) {
  const renameId = signal<string | null>(null);
  const deleteTarget = signal<SidebarThreadSummary | null>(null);
  const deleting = signal(false);
  effect(() => { if (props.hidden) renameId.set(null); });
  const pendingPins = signal(new Map<string, string | null>());
  const groups = computed(() => {
    const pending = pendingPins();
    const direct = props.threads.filter((thread) => thread.kind === "direct").map((thread) =>
      pending.has(thread.id) ? { ...thread, pinned_at: pending.get(thread.id) } : thread,
    );
    const fraction = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0");
    const newest = (a: SidebarThreadSummary, b: SidebarThreadSummary) => {
      const first = a.pinned_at ?? a.updated_at;
      const second = b.pinned_at ?? b.updated_at;
      return Date.parse(second) - Date.parse(first) || fraction(second).localeCompare(fraction(first)) || b.id.localeCompare(a.id);
    };
    const pinned = direct.filter((thread) => thread.pinned_at).sort(newest);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const day = 86_400_000;
    const sections: Record<SessionGroupKey, SidebarThreadSummary[]> = { pinned, today: [], yesterday: [], week: [], older: [] };
    for (const thread of direct.filter((entry) => !entry.pinned_at).sort(newest)) {
      const at = Date.parse(thread.updated_at);
      const key = !Number.isFinite(at) || at < today - 6 * day ? "older"
        : at >= today ? "today" : at >= today - day ? "yesterday" : "week";
      sections[key].push(thread);
    }
    return (Object.keys(sections) as SessionGroupKey[]).map((key) => ({ key, items: sections[key] })).filter((group) => group.items.length);
  });
  const selected = () => props.route.page === "chat" ? props.route.threadId : null;

  async function pin(thread: SidebarThreadSummary) {
    if (pendingPins().has(thread.id)) return;
    const pinned = !thread.pinned_at;
    pendingPins.update((current) => new Map(current).set(thread.id, pinned ? new Date().toISOString() : null));
    try {
      await transport.patch(`/api/v1/threads/${encodeURIComponent(thread.id)}`, { pinned });
      await props.onRefreshThreads();
    } catch { toast({ title: t("error.update"), tone: "danger" }); }
    finally {
      pendingPins.update((current) => {
        const next = new Map(current);
        next.delete(thread.id);
        return next;
      });
    }
  }

  async function rename(thread: SidebarThreadSummary, title: string) {
    renameId.set(null);
    if (!title || title === thread.title) return;
    try {
      await transport.patch(`/api/v1/threads/${encodeURIComponent(thread.id)}`, { title });
      props.onRefreshThreads();
    } catch { toast({ title: t("error.update"), tone: "danger" }); }
  }

  async function remove() {
    const thread = deleteTarget();
    if (!thread || deleting()) return;
    deleting.set(true);
    try {
      await transport.delete(`/api/v1/threads/${encodeURIComponent(thread.id)}`);
      deleteTarget.set(null);
      if (selected() === thread.id) props.onNewChat();
      props.onRefreshThreads();
    } catch { toast({ title: t("error.delete"), tone: "danger" }); }
    finally { deleting.set(false); }
  }

  return <>
    <Each of={groups()} key={(group) => group.key}>
      {(group) => <View web={{ element: "section" }} accessibilityLabel={groupLabel(group().key)}>
        <View class="flex-row items-center gap-1.5" style={{ paddingTop: 14, paddingBottom: 5, paddingHorizontal: 10 }}>
          <If when={group().key === "pinned"}><WebSidebarGlyph name="pin" size={11} color={token("subtle")} /></If>
          <Text class="text-subtle" style={{ ...sidebarFont("xs"), fontWeight: "500" }}>{groupLabel(group().key)}</Text>
        </View>
        <Each of={group().items} key={(thread) => thread.id}>
          {(thread) => <WebSidebarHistoryRow thread={thread()} active={selected() === thread().id} renaming={renameId() === thread().id}
            hidden={props.hidden} disabled={Boolean(props.disabled)}
            onOpen={() => props.onNavigate({ page: "chat", threadId: thread().id })} onRename={() => renameId.set(thread().id)}
            onFinishRename={(title) => void rename(thread(), title)} onPin={() => void pin(thread())} onDelete={() => deleteTarget.set(thread())}
            onExport={() => void exportMarkdown(thread())}
          />}
        </Each>
      </View>}
    </Each>
    <If when={props.moreAvailable && props.onLoadMore}>
      <Button focusable={!props.hidden} disabled={props.moreLoading} onPress={props.onLoadMore}
        class="mt-1.5 rounded-(--radius-item) px-3 justify-center hover:bg-hover" focusVisibleStyle={sidebarFocus()} style={{ height: sidebarRowHeight() }}>
        <If when={props.moreLoading} else={<Text class="text-ink-2" style={{ ...sidebarFont() }}>{t("nav.sidebar.earlier")}</Text>}>
          <LoadingDots label={t("process.status.loading")} />
        </If>
      </Button>
    </If>
    <ConfirmDialog open={Boolean(deleteTarget())} title={t("chat.deleteConfirm")}
      description={t("nav.sidebar.deleteBody", { title: deleteTarget()?.title || t("chat.newConversation") })}
      confirmLabel={t("common.delete")} cancelLabel={t("common.cancel")} destructive loading={deleting()}
      onConfirm={() => void remove()} onClose={() => { if (!deleting()) deleteTarget.set(null); }} />
  </>;
}

function WebSidebarHistoryRow(props: {
  thread: SidebarThreadSummary; active: boolean; renaming: boolean; hidden: boolean; disabled: boolean;
  onOpen: () => void; onRename: () => void; onFinishRename: (value: string) => void;
  onPin: () => void; onExport: () => void; onDelete: () => void;
}) {
  const hover = signal(false);
  const focus = signal(false);
  const menuOpen = signal(false);
  const contextOpen = signal(false);
  const titleWidth = signal(0);
  effect(() => {
    if (!props.hidden) return;
    menuOpen.set(false);
    contextOpen.set(false);
  });
  let row: ViewRef | undefined;
  const title = () => props.thread.title || t("chat.newConversation");
  const status = () => props.thread.latest_run_status ?? (props.thread.queued_count ? "queued" : null);
  const touch = sidebarTouch();
  const showMore = () => touch || hover() || focus() || menuOpen();
  const startRename = () => {
    menuOpen.set(false);
    contextOpen.set(false);
    props.onRename();
  };
  const menuItems = () => <>
    <WebSidebarMenuAction glyph="pencil" label={t("common.rename")} onSelect={startRename} />
    <WebSidebarMenuAction glyph={props.thread.pinned_at ? "pinOff" : "pin"} label={t(props.thread.pinned_at ? "nav.sidebar.unpin" : "nav.sidebar.pin")} onSelect={props.onPin} />
    <WebSidebarMenuAction icon="download" label={t("nav.sidebar.export")} onSelect={props.onExport} />
    <MenuSeparator class="h-px m-1 bg-border" />
    <WebSidebarMenuAction icon="trash" label={t("common.delete")} danger onSelect={props.onDelete} />
  </>;
  return (
    <View class={`relative rounded-(--radius-item) ${props.active ? "bg-active" : "hover:bg-hover"}`}
      style={{ height: sidebarRowHeight() }} onMouseEnter={() => hover.set(true)} onMouseLeave={() => hover.set(false)}
      onFocusIn={() => focus.set(true)} onFocusOut={() => focus.set(false)}>
      <If when={props.renaming && !props.hidden} else={
        <ContextMenu open={contextOpen()} onOpenChange={({ open }) => contextOpen.set(open)} disabled={props.hidden}
          offset={4} margin={8} popupClass={THREAD_MENU} popupStyle={sidebarPopupStyle()} popupStartingStyle={sidebarPopupOffset()}
          popupEndingStyle={{ ...sidebarPopupOffset(), transitionDuration: sidebarMotion("fast") }}
          trigger={
            <Button ref={(view) => { row = view; }} selected={props.active} focusable={!props.hidden} disabled={props.disabled} accessibilityLabel={title()}
              onPress={props.onOpen} class="w-full h-full flex-row items-center pl-2.5 pr-1.5 gap-1.5 rounded-(--radius-item)"
              focusVisibleStyle={sidebarFocus()}>
              <If when={props.thread.pinned_at}><WebSidebarGlyph name="pin" size={11} color={token("subtle")} /></If>
              <Text onLayout={({ bounds }) => titleWidth.set(bounds.size.width)} class={`flex-1 min-w-0 truncate ${props.active || hover() ? "text-foreground" : "text-ink-2"}`} style={{
                ...sidebarFont(), maskImage: titleWidth() ? `linear-gradient(to right, black ${Math.max(0, titleWidth() - (hover() || focus() || props.active ? 34 : 14))}px, transparent)` : undefined,
              }}>{title()}</Text>
              <If when={webSidebarRunning(status())}>
                <View class="w-3.5 h-3.5 items-center justify-center shrink-0" role="text" accessibilityLabel={statusLabel(status())} style={{
                  opacity: showMore() && !touch ? 0 : 1, marginRight: touch ? 24 : 0,
                  transitionProperty: "opacity", transitionDuration: sidebarMotion("fast"),
                }}>
                  <If when={status() === "queued" || status() === "waiting_resource" || status() === "waiting_user"} else={<WebSidebarWave />}>
                    <View class={`w-1.5 h-1.5 rounded-full ${status() === "waiting_user" ? "bg-warning-ink" : "bg-primary"}`} />
                  </If>
                </View>
              </If>
            </Button>
          }>{menuItems()}</ContextMenu>
      }>
        <View class="w-full h-full flex-row items-center pl-2.5 pr-1.5 gap-1.5">
          <If when={props.thread.pinned_at}><WebSidebarGlyph name="pin" size={11} color={token("subtle")} /></If>
          <WebSidebarRename initial={props.thread.title} onDone={(title, refocus) => {
            props.onFinishRename(title);
            if (refocus) requestAnimationFrame(() => row?.focus());
          }} />
        </View>
      </If>
      <If when={!props.renaming}>
        <View class="absolute right-[3px] top-0 bottom-0 justify-center" style={{ pointerEvents: showMore() ? "auto" : "none" }}>
          <Menu placement="bottom" align="start" offset={4} margin={8} open={menuOpen()} onOpenChange={({ open }) => menuOpen.set(open)}
            popupClass={THREAD_MENU} popupStyle={sidebarPopupStyle()} popupStartingStyle={sidebarPopupOffset()}
          popupEndingStyle={{ ...sidebarPopupOffset(), transitionDuration: sidebarMotion("fast") }}
            trigger={<Button class="w-6 h-6 rounded-(--radius-sm) items-center justify-center hover:bg-active aria-expanded:bg-active"
              focusable={!props.hidden} focusVisibleStyle={{ ...sidebarFocus(), opacity: 1 }}
              style={{ opacity: showMore() ? 1 : 0, transitionProperty: "opacity", transitionDuration: sidebarMotion("fast") }}
              accessibilityLabel={t("chat.manage", { name: title() })}>
              <Icon name="more-horizontal" size={16} strokeWidth={1.7} tone="muted" />
            </Button>}>
            {menuItems()}
          </Menu>
        </View>
      </If>
    </View>
  );
}

function statusLabel(status: string | null) {
  if (status === "queued") return t("process.status.queued");
  if (status === "waiting_resource") return t("process.status.awaitingWorkspace");
  if (status === "waiting_user") return t("process.status.awaitingReply");
  if (status === "cancelling") return t("process.status.stopping");
  return t("process.status.running");
}

function WebSidebarRename(props: { initial: string; onDone: (title: string, refocus: boolean) => void }) {
  const value = signal(props.initial);
  const focused = signal(false);
  let finished = false;
  function finish(save: boolean, refocus: boolean) {
    if (finished) return;
    finished = true;
    props.onDone(save ? value().trim() : "", refocus);
  }
  effect(() => {
    if (focused()) return keymap.bind("escape", () => finish(false, true), { when: "always" });
  });
  return <Input autoFocus selectTextOnFocus maxLength={200} value={value()} onChange={({ value: text }) => value.set(text)}
    accessibilityLabel={t("chat.name")} submitBehavior="submit" onSubmit={() => finish(true, true)}
    onFocus={() => focused.set(true)} onBlur={() => { focused.set(false); finish(true, false); }}
    class="flex-1 min-w-0 h-6 -ml-1.5 px-1.5 rounded-(--radius-xs) bg-raised text-foreground"
    style={{ ...sidebarFont(), boxShadow: `0 0 0 1.5px ${token("primary")}, 0 0 0 4px ${token("accent-soft-2")}` }} />;
}
