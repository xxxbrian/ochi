import { Scroll, Text, View, cleanup, effect, keymap, safeArea, signal, windowSize } from "nsh";
import { BackHandler } from "nsh/mobile";
import { Button as BaseButton, Sheet as BaseSheet } from "nsh/base";
import { t } from "nsh/i18n";
import { lookMetrics } from "../../lib/state";
import { NativeIconButton, plainPreview } from "../../shell/NativeSidebarChrome";
import {
  BotAvatar,
  Button,
  CheckboxControl,
  ConfirmDialog,
  GroupAvatar,
  Icon,
  IconButton,
  InputField,
  SkeletonRow,
  sectionDividerClass,
} from "../../ui";
import type { AppRoute, PageComponentProps } from "../routeTypes";
import {
  deleteGroup,
  findGroupThreadId,
  getGroup,
  groupMemberIds,
  listBots,
  saveGroup,
  type BotDto,
  type BotGroupDto,
} from "./api";
import { BotChatHeader, BotHeaderAction } from "./BotChatHeader";
import { BotPanelFrame, nativeBotUI } from "./BotPanelFrame";
import { BotConversation, type ConversationMember, type ConversationMood } from "./BotConversation";
import { GROUP_MAX_MEMBERS, GROUP_MIN_MEMBERS, GroupEditorDialog } from "./GroupEditorDialog";
import {
  ErrorLine,
  PANEL_WIDTH,
  Row,
  Section,
  attempt,
  confirmNativeBotAction,
  errorText,
  hapticLight,
  hapticNotify,
  isAbort,
  isCompactWidth,
  overlayPanelWidth,
  panelLayout,
  watchRequest,
} from "./kit";

export type BotGroupRoute = Extract<AppRoute, { page: "bot_group" }>;

function memberCount(count: number): string {
  return count === 1 ? t("groups.botCount.one", { count }) : t("groups.botCount.other", { count });
}

/**
 * Group chat. The header shows the stacked group avatar and opens a member panel. Replies credit the
 * responding Bot, offer a direct reply target and an `@` member picker, and waiting or approval cards
 * stay answerable in place.
 */
export function BotGroupPage(props: PageComponentProps<BotGroupRoute>) {
  const groupId = () => props.route.groupId;

  const group = signal<BotGroupDto | null>(null);
  const everyBot = signal<BotDto[]>([]);
  const threadId = signal<string | null>(null);
  const loadError = signal<string | null>(null);
  const loading = signal(true);
  const membersOpen = signal(false);
  const mood = signal<ConversationMood>("idle");
  const editing = signal(false);
  let editAfterSheet = false;
  const confirmDelete = signal(false);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  let alive = true;
  cleanup(() => { alive = false; });
  const panelPage = signal<"main" | "add">("main");
  const addFilter = signal("");
  const renaming = signal(false);
  const editName = signal("");
  const editMembers = signal<string[]>([]);
  const saving = signal(false);
  const saveError = signal<string | null>(null);

  effect(() => {
    if (!nativeBotUI || !membersOpen()) return;
    return BackHandler.on("press", () => {
      closePanel();
      return true;
    });
  });

  effect(() => {
    if (nativeBotUI || !renaming()) return;
    return keymap.bind({
      escape: () => renaming.set(false),
    });
  });

  watchRequest(groupId, async (id, abort) => {
    group.set(null);
    threadId.set(null);
    loadError.set(null);
    loading.set(true);
    mood.set("idle");
    membersOpen.set(false);
    try {
      const [detail, bots, resolved] = await Promise.all([
        getGroup(id, abort),
        listBots(abort),
        findGroupThreadId(id, abort),
      ]);
      if (abort.aborted) return;
      group.set(detail);
      everyBot.set(bots);
      const resolvedId = resolved ?? detail?.id ?? null;
      threadId.set(resolvedId);
      if (!resolvedId) loadError.set(t("error.chatMissing"));
    } catch (reason) {
      if (!abort.aborted && !isAbort(reason)) loadError.set(errorText(reason));
    } finally {
      if (!abort.aborted) loading.set(false);
    }
  });

  const members = (): ConversationMember[] => {
    const current = group();
    if (!current) return [];
    return groupMemberIds(current).flatMap((id) => {
      const known = everyBot().find((bot) => bot.id === id);
      const fallback = props.bots.find((entry) => entry.id === id);
      const memberName = known?.name ?? fallback?.name;
      if (everyBot().length > 0 && !known && !fallback) return [];
      return [
        {
          id,
          name: memberName ?? "",
          avatar: known?.avatar ?? fallback?.avatar ?? current.members?.find((m) => m.id === id)?.avatar,
          description: known?.description,
        },
      ];
    });
  };

  /** Bots that can join: active ones, plus current members even when archived. */
  const selectable = () => {
    const current = group();
    const ids = new Set(current ? groupMemberIds(current) : []);
    return everyBot().filter((bot) => !bot.archived_at || ids.has(bot.id));
  };

  const name = () => group()?.name ?? t("groups.title");
  const count = () => members().length;

  const statusText = () => {
    if (mood() === "running") return t("bots.working");
    if (mood() === "waiting") return t("bots.needsAttention");
    return "";
  };

  const removeGroup = async () => {
    if (deleting()) return;
    const id = groupId();
    const done = await attempt({ busy: deleting, error: deleteError }, async () => {
      await deleteGroup(id);
      return true;
    });
    if (!alive || groupId() !== id) return;
    if (!done) {
      hapticNotify("error");
      return;
    }
    hapticNotify("success");
    confirmDelete.set(false);
    props.onRefreshSidebarData();
    props.onNavigate({ page: "bots" }, nativeBotUI ? { replace: true } : undefined);
  };

  const openMember = (id: string) => {
    hapticLight();
    membersOpen.set(false);
    props.onNavigate({ page: "bot_chat", botId: id });
  };
  const closePanel = () => {
    membersOpen.set(false);
    panelPage.set("main");
    addFilter.set("");
    renaming.set(false);
    saveError.set(null);
  };
  const togglePanel = () => (membersOpen() && !nativeBotUI ? closePanel() : membersOpen.set(true));
  const confirmRemove = async () => {
    const current = group();
    if (!current || confirmDelete() || deleting()) return;
    deleteError.set(null);
    confirmDelete.set(true);
    if (!nativeBotUI) return;
    hapticNotify("warning");
    try {
      const confirmed = await confirmNativeBotAction(
        t("bots.deleteConfirm", { name: current.name }), t("groups.deleteBody"), t("groups.delete"),
      );
      if (confirmed && alive && groupId() === current.id) await removeGroup();
    } catch (reason) {
      if (alive) deleteError.set(errorText(reason));
    } finally {
      if (alive) confirmDelete.set(false);
    }
  };
  const save = async (nextName: string, nextMembers: string[]) => {
    const current = group();
    if (!current || saving() || deleting()) return false;
    const saved = await attempt({ busy: saving, error: saveError }, () =>
      saveGroup(current.id, nextName, nextMembers, current.version),
    );
    if (!saved || groupId() !== current.id) {
      hapticNotify("error");
      return false;
    }
    hapticNotify("success");
    group.set({ ...current, ...saved });
    props.onRefreshSidebarData();
    return true;
  };
  const submitRename = () => {
    const current = group();
    const next = editName().trim();
    if (!current || !next || saving()) return;
    void save(next, groupMemberIds(current)).then((saved) => {
      if (saved) renaming.set(false);
    });
  };
  const memberRow = (member: () => ConversationMember) => (
    <View class={`flex-row items-center gap-1 pr-2 ${sectionDividerClass}`}>
      <BaseButton
        class="flex-1 min-w-0 flex-row items-center gap-3 px-3 py-2.5 hover:bg-hover"
        accessibilityLabel={member().name ? t("bots.open", { name: member().name }) : t("bots.openChat")}
        onPress={() => openMember(member().id)}
      >
        <BotAvatar botId={member().id} avatar={member().avatar} size={nativeBotUI ? 40 : 36} mood="static" />
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-[14px] font-medium text-foreground truncate">{member().name}</Text>
          <If when={member().description}>
            <Text class={`text-xs text-muted-foreground ${nativeBotUI ? "line-clamp-1" : "line-clamp-2"}`}>
              {nativeBotUI ? plainPreview(member().description) : member().description}
            </Text>
          </If>
        </View>
        <If when={nativeBotUI}>
          <Icon name="chevron-right" size={14} tone="subtle" />
        </If>
      </BaseButton>
      <If when={!nativeBotUI}>
        <IconButton
          icon="x"
          size="sm"
          accessibilityLabel={t("groups.removeMember", { name: member().name })}
          disabled={count() <= GROUP_MIN_MEMBERS || saving()}
          onPress={() => {
            const current = group();
            if (current)
              void save(
                current.name,
                groupMemberIds(current).filter((id) => id !== member().id),
              );
          }}
        />
      </If>
    </View>
  );

  const visibleSelectable = () => {
    const q = addFilter().trim().toLowerCase();
    if (!q) return selectable();
    return selectable().filter(
      (bot) =>
        bot.name.toLowerCase().includes(q) ||
        (bot.description ?? "").toLowerCase().includes(q),
    );
  };

  const desktopPanel = () => (
    <BotPanelFrame
      variant={panelLayout()}
      label={t("groups.membersTitle", { name: name() })}
      title={panelPage() === "add" ? t("groups.addBots") : undefined}
      scrollTitle={name()}
      pageKey={panelPage()}
      direction={panelPage() === "add" ? 1 : -1}
      modalOpen={editing() || confirmDelete()}
      onClose={closePanel}
      onBack={panelPage() === "add" ? () => panelPage.set("main") : undefined}
    >
      <ErrorLine text={saveError()} />
      <If
        when={panelPage() === "main"}
        else={
          <View class="gap-3">
            <Text class="text-xs text-muted-foreground">{t("groups.chooseMembers")}</Text>
            <If when={selectable().length > 6}>
              <InputField
                leadingIcon="search"
                accessibilityLabel={t("bots.filterBots")}
                placeholder={t("bots.filterBots")}
                value={addFilter()}
                onChange={({ value }) => addFilter.set(value)}
              />
            </If>
            <Section title={t("groups.membersCount", { count: editMembers().length })}>
              <Each of={visibleSelectable()} key={(bot) => bot.id}>
                {(bot) => (
                  <View class={`flex-row items-center gap-2.5 px-3 py-2.5 ${sectionDividerClass}`}>
                    <BotAvatar botId={bot().id} avatar={bot().avatar} size={28} mood="static" />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <CheckboxControl
                        label={bot().name}
                        checked={editMembers().includes(bot().id)}
                        disabled={
                          saving() ||
                          (!editMembers().includes(bot().id) && editMembers().length >= GROUP_MAX_MEMBERS)
                        }
                        onChange={(on) =>
                          editMembers.update((ids) =>
                            on ? [...ids, bot().id] : ids.filter((id) => id !== bot().id),
                          )
                        }
                      />
                      <If when={bot().description}>
                        {(desc) => (
                          <Text class="text-xs text-muted-foreground line-clamp-1 pl-6">{desc()}</Text>
                        )}
                      </If>
                    </View>
                  </View>
                )}
              </Each>
            </Section>
            <Button
              size="sm"
              variant="primary"
              label={t("common.save")}
              loading={saving()}
              disabled={editMembers().length < GROUP_MIN_MEMBERS}
              class="self-end"
              onPress={() =>
                void save(name(), editMembers()).then((saved) => {
                  if (saved) panelPage.set("main");
                })
              }
            />
          </View>
        }
      >
        <View class="items-center gap-1.5 py-1.5">
          <GroupAvatar members={members()} size={72} />
          <If
            when={renaming()}
            else={<Text class="text-[22px] font-semibold text-foreground text-center">{name()}</Text>}
          >
            <View class="w-full flex-row items-end gap-1.5">
              <InputField
                class="flex-1"
                accessibilityLabel={t("common.name")}
                autoFocus
                value={editName()}
                maxLength={80}
                onChange={({ value }) => editName.set(value)}
                onSubmit={submitRename}
              />
              <IconButton
                icon="check"
                accessibilityLabel={t("common.save")}
                loading={saving()}
                disabled={!editName().trim()}
                onPress={submitRename}
              />
              <IconButton
                icon="x"
                accessibilityLabel={t("common.cancel")}
                disabled={saving()}
                onPress={() => renaming.set(false)}
              />
            </View>
          </If>
          <Text class="text-xs text-muted-foreground">{memberCount(count())}</Text>
          <If when={!renaming()}>
            <Button
              size="sm"
              variant="secondary"
              icon="edit"
              label={t("common.rename")}
              class="mt-1.5"
              onPress={() => {
                editName.set(name());
                renaming.set(true);
              }}
            />
          </If>
        </View>
        <Section
          title={t("groups.membersCount", { count: count() })}
          description={count() <= GROUP_MIN_MEMBERS ? t("groups.minimum") : undefined}
        >
          <Each of={members()} key={(member) => member.id}>
            {memberRow}
          </Each>
          <Row
            title={t("groups.addBots")}
            disabled={count() >= GROUP_MAX_MEMBERS || saving()}
            trailing={<Icon name="plus" size={16} tone="muted" />}
            onPress={() => {
              const current = group();
              if (current) {
                addFilter.set("");
                editMembers.set(groupMemberIds(current));
                panelPage.set("add");
              }
            }}
          />
        </Section>
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          label={t("groups.delete")}
          class="self-center"
          onPress={confirmRemove}
        />
      </If>
    </BotPanelFrame>
  );

  return (
    <View class="flex-1 flex-row bg-background">
      <View class="flex-1 min-w-0 bg-background">
        <BotChatHeader
          name={name()}
          label={t("groups.membersTitle", { name: name() })}
          selected={membersOpen()}
          onPress={togglePanel}
          avatar={<GroupAvatar members={members()} size={22} />}
          subtitle={!isCompactWidth() ? memberCount(count()) : undefined}
          status={statusText()}
          leading={
            <If
              when={nativeBotUI}
              else={
                <If when={isCompactWidth()}>
                  <BotHeaderAction
                    icon="menu"
                    label={t("chat.openSidebar")}
                    onPress={props.onToggleSidebar}
                  />
                </If>
              }
            >
              <BotHeaderAction
                icon="chevron-left"
                label={t("bots.title")}
                onPress={props.onToggleSidebar}
              />
            </If>
          }
          trailing={
            <BotHeaderAction
              icon={nativeBotUI ? "users" : "panel-right"}
              label={nativeBotUI ? t("groups.members") : t("groups.membersTitle", { name: name() })}
              selected={membersOpen()}
              onPress={togglePanel}
            />
          }
        />

        <If when={loadError()}>
          <View class="px-3 pt-2">
            <ErrorLine text={loadError()} />
          </View>
        </If>

        <BotConversation
          kind="bot_group"
          threadId={threadId()}
          members={members()}
          directory={props.bots}
          placeholder={t("groups.message", { name: name() })}
          composerLabel={t("groups.message", { name: name() })}
          onOpenBot={(id) => openMember(id)}
          onActivity={(next) => mood.set(next)}
          onRefreshThreads={props.onRefreshThreads}
          onRefreshSidebarData={props.onRefreshSidebarData}
          empty={
            <If
              when={loading()}
              else={
                <If when={group()}>
                  <View class="w-full max-w-[520px] items-center gap-2 px-4">
                    <GroupAvatar members={members()} size={72} />
                    <Text class="mt-1.5 text-[20px] font-semibold text-foreground text-center">{name()}</Text>
                    <Text class="text-[13px] text-muted-foreground text-center">
                      {members()
                        .map((member) => member.name)
                        .filter(Boolean)
                        .join(", ")}
                    </Text>
                    <Text class="mt-0.5 text-[13px] text-muted-foreground text-center">
                      {t("groups.emptyChat")}
                    </Text>
                  </View>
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
      <If when={!nativeBotUI && membersOpen() && group()}>
        <View class={panelLayout() === "column" ? "flex-row h-full" : "absolute inset-0 z-10 flex-row"}>
          <If when={panelLayout() === "overlay"}>
            <BaseButton accessibilityLabel={t("common.close")} onPress={closePanel} class="flex-1 bg-scrim" />
          </If>
          <View
            class={panelLayout() === "page" ? "flex-1" : "border-l border-border"}
            style={{
              width:
                panelLayout() === "page"
                  ? undefined
                  : panelLayout() === "overlay"
                    ? overlayPanelWidth()
                    : PANEL_WIDTH,
            }}
          >
            {desktopPanel()}
          </View>
        </View>
      </If>
      <If when={nativeBotUI}>
        <BaseSheet
          accessibilityLabel={name()}
          open={membersOpen()}
          closeOnSwipe
          grabber
          grabberClass="w-[34px] h-1 rounded-(--radius-pill) bg-line-strong self-center my-2"
          backdropClass="bg-scrim"
          popupClass="bg-sunken rounded-t-(--radius-dialog)"
          popupStyle={{ height: Math.max(0, windowSize().height - safeArea().top) }}
          onOpenChange={({ open }) => {
            if (!open) closePanel();
          }}
          onClose={() => {
            if (editAfterSheet) {
              editAfterSheet = false;
              editing.set(true);
            }
          }}
        >
          <View class="min-h-[52px] flex-row items-center justify-between gap-3 px-4">
            <View class="w-10" />
            <Text class="flex-1 text-[17px] font-semibold text-foreground text-center truncate" style={{ numberOfLines: 1 }}>
              {name()}
            </Text>
            <NativeIconButton
              icon="x"
              label={t("common.close")}
              variant="glass"
              size={40}
              iconSize={20}
              onPress={closePanel}
            />
          </View>
          <Scroll class="flex-1" contentClass="gap-3 px-4" style={{ paddingBottom: safeArea().bottom + 24 }}>
            <View class="items-center gap-2 py-4">
              <GroupAvatar members={members()} size={72} />
              <Text class="text-xs text-muted-foreground">{memberCount(count())}</Text>
            </View>
            <Text class="px-1 text-xs font-medium text-muted-foreground">{t("groups.members")}</Text>
            <View class="rounded-(--radius-panel) bg-raised border border-border overflow-hidden">
              <Each of={members()} key={(member) => member.id}>
                {memberRow}
              </Each>
            </View>
            <If when={count() <= GROUP_MIN_MEMBERS}>
              <Text class="px-1 text-xs text-muted-foreground">{t("groups.minimum")}</Text>
            </If>
            <Button
              size="md"
              variant="secondary"
              icon="edit"
              label={t("groups.edit")}
              class="self-start bg-background mt-1"
              style={{
                minHeight: 38,
                paddingHorizontal: 16,
                borderRadius: lookMetrics().monoUi ? lookMetrics().radius.sm : lookMetrics().radius.pill,
              }}
              onPress={() => {
                editAfterSheet = true;
                closePanel();
              }}
            />
            <View class="pt-3 items-start px-1">
              <BaseButton
                accessibilityLabel={t("groups.delete")}
                disabled={deleting() || confirmDelete()}
                onPress={confirmRemove}
                class="py-1.5 active:opacity-50 disabled:opacity-50"
              >
                <Text class="text-[14px] text-destructive">{t("groups.delete")}</Text>
              </BaseButton>
            </View>
            <ErrorLine text={deleteError()} />
          </Scroll>
        </BaseSheet>
      </If>

      <GroupEditorDialog
        open={editing()}
        group={group()}
        bots={selectable()}
        onClose={() => editing.set(false)}
        onSaved={(saved) => {
          group.set({ ...group(), ...saved });
          props.onRefreshSidebarData();
        }}
      />

      <ConfirmDialog
        open={!nativeBotUI && confirmDelete()}
        title={t("groups.delete")}
        description={deleteError() ?? t("groups.deleteBody")}
        confirmLabel={t("common.delete")}
        destructive
        loading={deleting()}
        onClose={() => confirmDelete.set(false)}
        onConfirm={() => void removeGroup()}
      />
    </View>
  );
}
