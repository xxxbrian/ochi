import { Text, View, effect, signal, untracked } from "nsh";
import { BackHandler } from "nsh/mobile";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { BotAvatar, Button, Icon, SkeletonRow } from "../../ui";
import type { AppRoute, BotHandoffDraft, PageComponentProps } from "../routeTypes";
import { findBotThreadId, getBot, setBotArchived, type BotDto } from "./api";
import { BotChatHeader, BotHeaderAction } from "./BotChatHeader";
import { nativeBotUI } from "./BotPanelFrame";
import { BotConversation, type ConversationMember, type ConversationMood } from "./BotConversation";
import { BotHandoffModal } from "./BotHandoffModal";
import { BotSettingsPanel } from "./BotSettingsPanel";
import {
  ErrorLine,
  PANEL_WIDTH,
  errorText,
  isAbort,
  isCompactWidth,
  notify,
  notifyError,
  overlayPanelWidth,
  panelLayout,
  watchRequest,
} from "./kit";
import { logFailure } from "../../lib/log";

export type BotChatRoute = Extract<AppRoute, { page: "bot_chat" }>;

/**
 * Direct Bot chat. A centered header pill (animated avatar and name) toggles the Bot panel: a pushed
 * 360pt column on wide windows, an overlay with a scrim on medium ones and a full page when compact.
 * Opening the Computer closes the panel; the two share one slot.
 */
export function BotChatPage(props: PageComponentProps<BotChatRoute>) {
  const botId = () => props.route.botId;

  const bot = signal<BotDto | null>(null);
  const threadId = signal<string | null>(null);
  const loadError = signal<string | null>(null);
  const loading = signal(true);
  const panelOpen = signal(Boolean(props.route.openPanel));
  const mood = signal<ConversationMood>("idle");
  const completed = signal(false);
  const handoff = signal<BotHandoffDraft | null>(props.route.handoff ?? null);
  const editingHandoff = signal(false);
  const restoring = signal(false);

  // Resolve the Bot and the direct thread that holds its main chat.
  watchRequest(botId, async (id, abort) => {
    bot.set(null);
    threadId.set(null);
    loadError.set(null);
    loading.set(true);
    mood.set("idle");
    completed.set(false);
    try {
      const detail = await getBot(id, abort);
      const resolved = detail.direct_thread_id ?? (await findBotThreadId(id, abort));
      if (abort.aborted) return;
      bot.set(detail);
      threadId.set(resolved);
      if (nativeBotUI && detail.archived_at) panelOpen.set(true);
      if (!resolved) loadError.set(t("error.chatMissing"));
    } catch (reason) {
      if (!abort.aborted && !isAbort(reason)) loadError.set(errorText(reason));
    } finally {
      if (!abort.aborted) loading.set(false);
    }
  });

  // The route decides the initial panel state and carries a handoff draft.
  effect(() => {
    void botId();
    const open = props.route.openPanel;
    const draft = props.route.handoff;
    untracked(() => {
      const nextOpen = Boolean(open);
      panelOpen.set(nextOpen);
      if (nextOpen) props.onCloseComputer?.();
      handoff.set(draft ?? null);
    });
  });

  // Mutual exclusion: if the shell opens the Computer dock, close the Bot Settings Panel.
  effect(() => {
    if (props.computerDockOpen?.()) {
      untracked(() => panelOpen.set(false));
    }
  });

  // On native Android wide tablet/column mode, hardware Back should close the panel before popping the page.
  effect(() => {
    if (!nativeBotUI || !panelOpen() || panelLayout() === "page") return;
    return BackHandler.on("press", () => {
      panelOpen.set(false);
      return true;
    });
  });

  const member = (): ConversationMember | null => {
    const current = bot();
    return current
      ? { id: current.id, name: current.name, avatar: current.avatar, description: current.description }
      : null;
  };

  const archived = () => Boolean(bot()?.archived_at);
  const name = () => bot()?.name ?? t("bots.title");
  const togglePanel = () => {
    const next = !panelOpen();
    if (next) props.onCloseComputer?.();
    panelOpen.set(next);
  };

  const changeHandoff = (next: BotHandoffDraft | null) => {
    handoff.set(next);
    if (!next && props.route.handoff) {
      // A sent or dropped draft must not come back with the route.
      props.onNavigate(
        { page: "bot_chat", botId: botId(), openPanel: panelOpen() ? true : undefined },
        { replace: true },
      );
    }
  };

  const openComputer = () => {
    panelOpen.set(false);
    if (props.computerDockOpen?.()) props.onCloseComputer?.();
    else props.onOpenComputer(botId());
  };

  const restore = async () => {
    restoring.set(true);
    try {
      bot.set(await setBotArchived(botId(), false));
      notify(t("bots.restoredToast", { name: name() }));
      props.onRefreshSidebarData();
    } catch (reason) {
      notifyError(reason);
    } finally {
      restoring.set(false);
    }
  };

  const avatarMood = () => (mood() === "running" ? "running" : mood() === "waiting" ? "waiting" : "idle");

  const statusText = () => {
    if (mood() === "running") return t("bots.working");
    if (mood() === "waiting") return t("bots.needsAttention");
    return completed() ? t("process.status.completed") : "";
  };

  const panel = (variant: "column" | "overlay" | "page") => (
    <BotSettingsPanel
      botId={botId()}
      variant={variant}
      mood={avatarMood()}
      onClose={() => panelOpen.set(false)}
      onOpenComputer={() => openComputer()}
      onChanged={() => {
        props.onRefreshSidebarData();
        const id = botId();
        void getBot(id)
          .then((detail) => {
            if (botId() === id) bot.set(detail);
          })
          // The panel shows its own load errors; the header keeps the last known profile.
          .catch(logFailure("Refreshing the Bot profile"));
      }}
      onArchived={() => {
        panelOpen.set(false);
        props.onNavigate({ page: "bots" }, nativeBotUI ? { replace: true } : undefined);
      }}
      onOpenThread={(targetThreadId) => {
        panelOpen.set(false);
        if (targetThreadId && targetThreadId !== threadId()) {
          props.onNavigate({ page: "chat", threadId: targetThreadId });
        }
      }}
    />
  );

  return (
    <View class="flex-1 flex-row bg-background">
      <View class="flex-1 min-w-0 bg-background">
        <BotChatHeader
          name={name()}
          label={t("bots.manage", { name: name() })}
          selected={panelOpen()}
          onPress={togglePanel}
          status={statusText()}
          avatar={
            <If when={bot()} else={<View class="w-[22px] h-[22px] rounded-full bg-sunken" />}>
              {(current) => (
                <BotAvatar botId={current().id} avatar={current().avatar} size={22} mood={avatarMood()} />
              )}
            </If>
          }
          leading={
            <If
              when={nativeBotUI}
              else={
                <If when={isCompactWidth()}>
                  <BotHeaderAction icon="menu" label={t("chat.openSidebar")} onPress={props.onToggleSidebar} />
                </If>
              }
            >
              <BotHeaderAction icon="chevron-left" label={t("bots.title")} onPress={props.onToggleSidebar} />
            </If>
          }
          trailing={
            <>
              <BotHeaderAction
                icon="monitor"
                label={t("bots.openComputer")}
                selected={props.computerDockOpen?.()}
                onPress={openComputer}
              />
              <If when={!nativeBotUI}>
                <BotHeaderAction
                  icon="sidebar"
                  label={t("bots.settings")}
                  selected={panelOpen()}
                  onPress={togglePanel}
                />
              </If>
            </>
          }
        />

        <If when={archived() && (!nativeBotUI || !panelOpen())}>
          <View class="flex-row items-center gap-2 px-3 py-2 bg-warning-soft border-b border-warning-line">
            <Icon name="archive" size={14} tone="warning" />
            <Text class="flex-1 text-xs text-warning-ink">{t("bots.archivedSection")}</Text>
            <Button
              size="sm"
              variant="secondary"
              label={t("bots.restoreAction")}
              loading={restoring()}
              onPress={() => void restore()}
            />
          </View>
        </If>
        <If when={loadError()}>
          <View class="px-3 pt-2">
            <ErrorLine text={loadError()} />
          </View>
        </If>

        <BotConversation
          kind="bot_direct"
          threadId={threadId()}
          members={member() ? [member() as ConversationMember] : []}
          directory={props.bots}
          readOnly={archived()}
          placeholder={t("bots.message", { name: name() })}
          composerLabel={t("bots.message", { name: name() })}
          handoff={handoff()}
          onHandoffChange={changeHandoff}
          onEditHandoff={() => editingHandoff.set(true)}
          onActivity={(next, done) => {
            mood.set(next);
            completed.set(done);
          }}
          onRefreshThreads={props.onRefreshThreads}
          onRefreshSidebarData={props.onRefreshSidebarData}
          empty={
            <If
              when={loading()}
              else={
                <If when={bot()}>
                  {(current) => (
                    <View class="w-full max-w-[520px] items-center gap-2 px-4">
                      <BotAvatar botId={current().id} avatar={current().avatar} size={72} mood="idle" />
                      <Text class="mt-1.5 text-[20px] font-semibold text-foreground text-center">
                        {current().name}
                      </Text>
                      <If when={current().description}>
                        <Text class="text-[14px] text-ink-2 text-center line-clamp-3">
                          {current().description}
                        </Text>
                      </If>
                      <Text class="mt-0.5 text-[13px] text-muted-foreground text-center">
                        {t("bots.emptyChat", { name: current().name })}
                      </Text>
                    </View>
                  )}
                </If>
              }
            >
              <View class="w-full gap-3">
                <SkeletonRow avatar lines={2} />
                <SkeletonRow lines={2} />
              </View>
            </If>
          }
        />
      </View>
      <If when={panelOpen()}>
        <View class={panelLayout() === "column" ? "flex-row h-full" : "absolute inset-0 z-10 flex-row"}>
          <If when={panelLayout() === "overlay"}>
            <BaseButton
              accessibilityLabel={t("common.close")}
              onPress={() => panelOpen.set(false)}
              class="flex-1 bg-scrim"
            />
          </If>
          <View
            class={`bg-background ${panelLayout() === "page" ? "flex-1" : "border-l border-border"}`}
            style={{
              width:
                panelLayout() === "page"
                  ? undefined
                  : panelLayout() === "overlay"
                    ? overlayPanelWidth()
                    : PANEL_WIDTH,
            }}
          >
            {panel(panelLayout())}
          </View>
        </View>
      </If>

      <BotHandoffModal
        open={editingHandoff()}
        bot={bot()}
        sourceThreadId={handoff()?.sourceThreadId ?? null}
        sourceTitle={handoff()?.sourceTitle}
        initialMessageIds={handoff()?.sourceMessageIds}
        initialAttachmentIds={handoff()?.attachmentIds}
        prompt={handoff()?.prompt}
        onClose={() => editingHandoff.set(false)}
        onConfirm={(next) => {
          handoff.set(next);
          editingHandoff.set(false);
        }}
      />
    </View>
  );
}
