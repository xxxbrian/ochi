import { Scroll, Text, View, cleanup, effect, platform, safeArea, signal, token, untracked, windowSize, type JSX } from "nsh";
import { Button as BaseButton, type MenuButtonItem } from "nsh/base";
import { t } from "nsh/i18n";
import { formatListTime } from "../../lib/chatTime";
import { lookMetrics } from "../../lib/state";
import { NativeIconButton, plainPreview } from "../../shell/NativeSidebarChrome";
import {
  BotAvatar,
  Button,
  ConfirmDialog,
  GroupAvatar,
  Icon,
  IconButton,
  LoadingDots,
  OchiContextMenu,
  OchiMenu,
  SkeletonRow,
  type OchiMenuEntry,
} from "../../ui";
import type { AppRoute, PageComponentProps } from "../routeTypes";
import {
  deleteGroup,
  groupMemberIds,
  listBots,
  listGroups,
  saveBot,
  setBotArchived,
  type BotDto,
  type BotGroupDto,
} from "./api";
import { BotProfileForm, createProfileState } from "./BotProfileForm";
import { GroupEditorDialog } from "./GroupEditorDialog";
import {
  ErrorLine,
  FormDialog,
  attempt,
  confirmNativeBotAction,
  createLoader,
  hapticLight,
  hapticNotify,
  isCompactWidth,
  notify,
  notifyError,
  waitingText,
} from "./kit";

export type BotsRoute = Extract<AppRoute, { page: "bots" }>;
const native = platform.os === "ios" || platform.os === "android";
const firstLine = (value?: string | null) =>
  value
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";

function DirectoryRow(props: {
  name: string;
  preview: string;
  time: string;
  working?: boolean;
  waiting?: boolean;
  avatar: JSX.Element;
  entries: readonly OchiMenuEntry[];
  group?: boolean;
  onOpen: () => void;
}) {
  const size = () => lookMetrics().fontSize;
  const actionSize = () => 26 * lookMetrics().density;
  const button = () => (
    <BaseButton
      class="flex-1 min-w-0 flex-row items-center gap-3 pl-2.5 pr-1.5 py-2.5"
      onPress={() => {
        hapticLight();
        props.onOpen();
      }}
      accessibilityLabel={t("bots.open", { name: props.name })}
    >
      <View class="relative shrink-0">
        {props.avatar}
        <If when={props.waiting}>
          <View
            class="absolute -top-px -right-0.5 w-[7px] h-[7px] rounded-full bg-primary"
            style={{ borderWidth: 2, borderColor: token("background") }}
          />
        </If>
      </View>
      <View class="flex-1 min-w-0 gap-[3px]">
        <View class="flex-row items-baseline gap-2.5">
          <Text class="flex-1 text-[14px] font-medium text-foreground truncate" style={native ? undefined : {
            fontSize: size().ui + 0.5, fontWeight: 550, lineHeight: (size().ui + 0.5) * 1.5,
          }}>{props.name}</Text>
          <Text class="text-[11px] text-subtle" style={native ? undefined : {
            fontSize: size().xs, lineHeight: size().xs * 1.5,
          }}>{props.time}</Text>
        </View>
        <View class="flex-row items-center min-w-0 gap-1.5">
          <If when={props.working}>
            <LoadingDots size={3} />
          </If>
          <Text
            class={`flex-1 min-w-0 text-xs truncate ${props.working ? "text-primary" : props.waiting ? "text-ink-2 font-medium" : "text-muted-foreground"}`}
            style={native ? undefined : { fontSize: size().sm, lineHeight: size().sm * 1.5 }}
          >
            {props.preview}
          </Text>
        </View>
      </View>
    </BaseButton>
  );
  const symbols: Record<string, string> = {
    open: "bubble.left",
    manage: "gearshape",
    delete: "trash",
    archive: "archivebox",
  };
  const nativeItems = (): MenuButtonItem[] => {
    const out: MenuButtonItem[] = [];
    let section: MenuButtonItem[] = [];
    const flushSection = () => {
      if (section.length === 0) return;
      out.push({ id: `section-${out.length}`, label: "", inline: true, items: section });
      section = [];
    };
    let inTrailingSection = false;
    for (const entry of props.entries) {
      if (entry.kind === "separator") {
        if (inTrailingSection) flushSection();
        inTrailingSection = true;
        continue;
      }
      if (!entry.id || !entry.label) continue;
      const item: MenuButtonItem = {
        id: entry.id,
        label: entry.label,
        icon: symbols[entry.id],
        destructive: entry.destructive,
      };
      if (inTrailingSection) section.push(item);
      else out.push(item);
    }
    flushSection();
    return out;
  };
  return (
    <If
      when={native}
      else={
        <View class="group flex-row items-center gap-2 pr-2 rounded-(--radius-panel) hover:bg-hover">
          {button()}
          <If
            when={props.group}
            else={
              <View
                class={
                  platform.desktop
                    ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                    : ""
                }
              >
                <OchiMenu
                  align="end"
                  trigger={
                    <IconButton
                      icon="more-horizontal"
                      size="sm"
                      class="focus:opacity-100"
                      style={{ width: actionSize(), height: actionSize() }}
                      accessibilityLabel={t("bots.manage", { name: props.name })}
                    />
                  }
                  entries={props.entries}
                />
              </View>
            }
          >
            <View class="items-center justify-center" style={{ width: actionSize() }}>
              <Icon name="chevron-right" size={15} tone="subtle" />
            </View>
          </If>
        </View>
      }
    >
      <OchiContextMenu
        trigger={<View class="flex-row rounded-(--radius-panel)">{button()}</View>}
        entries={props.entries}
        nativeItems={nativeItems()}
        onNativeSelect={(id) => props.entries.find((entry) => entry.id === id)?.onSelect?.()}
      />
    </If>
  );
}

/** Bot directory with chat rows, the separate group section and a collapsed archive. */
export function BotsDirectoryPage(props: PageComponentProps<BotsRoute>) {
  const bots = createLoader((abort) => listBots(abort));
  const groups = createLoader((abort) => listGroups(abort));
  const showArchived = signal(false);
  const creating = signal(false);
  const grouping = signal(false);
  const profile = createProfileState();
  const saving = signal(false);
  const createError = signal<string | null>(null);
  const restoring = signal<string | null>(null);
  const toArchive = signal<BotDto | null>(null);
  const toDelete = signal<BotGroupDto | null>(null);
  const mutating = signal(false);
  const mutationError = signal<string | null>(null);
  let alive = true;
  cleanup(() => { alive = false; });

  let firstSidebar = true;
  effect(() => {
    void props.bots;
    if (firstSidebar) {
      firstSidebar = false;
      return;
    }
    untracked(() => {
      void bots.reload();
      void groups.reload();
    });
  });
  const refresh = () => {
    void bots.reload();
    void groups.reload();
    props.onRefreshSidebarData();
  };
  const sidebar = (id: string) => props.bots.find((entry) => entry.id === id);
  const updated = (item: BotDto | BotGroupDto) => sidebar(item.id)?.updatedAt ?? item.updated_at;
  const activityOrder = (a: BotDto | BotGroupDto, b: BotDto | BotGroupDto) =>
    (Date.parse(updated(b) ?? "") || 0) - (Date.parse(updated(a) ?? "") || 0) || a.name.localeCompare(b.name);
  const active = () => (bots.data() ?? []).filter((bot) => !bot.archived_at).sort(activityOrder);
  const archived = () => (bots.data() ?? []).filter((bot) => !!bot.archived_at);
  const groupList = () => [...(groups.data() ?? [])].sort(activityOrder);
  const loading = () => (bots.loading() && !bots.data()) || (groups.loading() && !groups.data());
  const error = () => bots.error() ?? groups.error();
  const empty = () =>
    !loading() &&
    !error() &&
    active().length === 0 &&
    (!native || (archived().length === 0 && groupList().length === 0));
  const members = (group: BotGroupDto) =>
    groupMemberIds(group).map((id) => {
      const bot = bots.data()?.find((item) => item.id === id);
      return {
        id,
        name: bot?.name,
        avatar: bot?.avatar ?? group.members?.find((member) => member.id === id)?.avatar,
      };
    });
  const openBot = (id: string, openPanel = false) =>
    props.onNavigate({ page: "bot_chat", botId: id, openPanel });
  const openGroup = (id: string) => props.onNavigate({ page: "bot_group", groupId: id });
  const openCreate = () => {
    profile.reset();
    createError.set(null);
    creating.set(true);
  };
  const closeCreate = () => {
    creating.set(false);
    if (props.route.create) props.onNavigate({ page: "bots" }, { replace: true });
  };
  effect(() => {
    if (props.route.create) untracked(openCreate);
  });
  const createBot = async () => {
    const saved = await attempt({ busy: saving, error: createError }, () => saveBot(null, profile.value()));
    if (!saved) {
      hapticNotify("error");
      return;
    }
    hapticNotify("success");
    closeCreate();
    refresh();
    openBot(saved.id);
  };
  const archive = async () => {
    const bot = toArchive();
    if (!bot || mutating()) return;
    const saved = await attempt({ busy: mutating, error: mutationError }, () => setBotArchived(bot.id, true));
    if (!alive) return;
    if (!saved) {
      hapticNotify("error");
      return;
    }
    hapticNotify("success");
    toArchive.set(null);
    notify(t("bots.archivedToast", { name: bot.name }));
    refresh();
  };
  const restore = async (bot: BotDto) => {
    if (restoring()) return;
    restoring.set(bot.id);
    try {
      await setBotArchived(bot.id, false);
      hapticNotify("success");
      notify(t("bots.restoredToast", { name: bot.name }));
      refresh();
    } catch (reason) {
      hapticNotify("error");
      notifyError(reason);
    } finally {
      restoring.set(null);
    }
  };
  const removeGroup = async () => {
    const target = toDelete();
    if (!target || mutating()) return;
    const done = await attempt({ busy: mutating, error: mutationError }, async () => {
      await deleteGroup(target.id);
      return true;
    });
    if (!alive) return;
    if (!done) {
      hapticNotify("error");
      return;
    }
    hapticNotify("success");
    toDelete.set(null);
    refresh();
  };
  const requestArchive = async (bot: BotDto) => {
    if (toArchive() || toDelete() || mutating()) return;
    mutationError.set(null);
    toArchive.set(bot);
    if (!native) return;
    try {
      const confirmed = await confirmNativeBotAction(
        t("bots.archiveConfirm", { name: bot.name }), t("bots.archiveBody"), t("bots.archive"),
      );
      if (confirmed && alive) await archive();
    } catch (reason) {
      if (alive) notifyError(reason);
    } finally {
      if (alive) toArchive.set(null);
    }
  };
  const requestDelete = async (group: BotGroupDto) => {
    if (toArchive() || toDelete() || mutating()) return;
    mutationError.set(null);
    toDelete.set(group);
    if (!native) return;
    try {
      const confirmed = await confirmNativeBotAction(
        t("bots.deleteConfirm", { name: group.name }), t("groups.deleteBody"), t("groups.delete"),
      );
      if (confirmed && alive) await removeGroup();
    } catch (reason) {
      if (alive) notifyError(reason);
    } finally {
      if (alive) toDelete.set(null);
    }
  };

  return (
    <View class="flex-1 bg-background">
      <View
        class={native ? "flex-row items-center gap-3" : "flex-row items-center gap-1 px-3"}
        style={
          native
            ? {
                minHeight: safeArea().top + 55,
                paddingTop: safeArea().top + 3,
                paddingBottom: 6,
                paddingLeft: safeArea().left + 12,
                paddingRight: safeArea().right + 12,
              }
            : { height: 52 * lookMetrics().density }
        }
      >
        <If when={native} else={
          <If when={isCompactWidth()}>
            <IconButton
              icon="menu"
              accessibilityLabel={t("chat.openSidebar")}
              onPress={() => {
                hapticLight();
                props.onToggleSidebar();
              }}
            />
          </If>
        }>
          <View class="w-11 items-start justify-center">
            <NativeIconButton
              icon="arrow-left"
              label={t("common.back")}
              variant="plain"
              size={44}
              iconSize={22}
              onPress={() => {
                hapticLight();
                props.onToggleSidebar();
              }}
            />
          </View>
        </If>
        <Text
          role="header"
          accessibilityLevel={1}
          class={`flex-1 text-foreground truncate ${native ? "text-center text-[17px] font-medium" : "font-semibold text-[14px]"}`}
          style={
            native
              ? { numberOfLines: 1 }
              : {
                  marginHorizontal: 4,
                  fontSize: lookMetrics().fontSize.ui,
                  fontWeight: 550,
                  lineHeight: lookMetrics().fontSize.ui * 1.3,
                }
          }
        >
          {t("bots.title")}
        </Text>
        <If
          when={native}
          else={
            <If when={!empty()}>
              <Button size="sm" variant="primary" icon="plus" accessibilityLabel={t("bots.new")} onPress={openCreate}
                style={{ height: 32 * lookMetrics().density, paddingHorizontal: 12, gap: 7 }}>
                <Text class="font-medium text-primary-foreground" style={{ fontSize: lookMetrics().fontSize.ui }}>{t("bots.new")}</Text>
              </Button>
            </If>
          }
        >
          <View class="w-11 items-end justify-center">
            {/* Clear glass reads as no button over the page; the reference sits on a raised disc. */}
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: lookMetrics().radius.pill,
                backgroundColor: token("raised"),
                boxShadow: "0 1px 6px rgba(0,0,0,0.12)",
              }}
            >
            <NativeIconButton
              icon="plus"
              label={t("bots.new")}
              variant="glass"
              size={40}
              iconSize={20}
              onPress={() => {
                hapticLight();
                openCreate();
              }}
            />
            </View>
          </View>
        </If>
      </View>
      <If
        when={native && empty()}
        else={
          <Scroll
            class="flex-1"
            refreshing={native && (bots.loading() || groups.loading())}
            onRefresh={native ? refresh : undefined}
            contentClass={`w-full pt-2 self-center ${native ? "max-w-[760px] px-3" : "max-w-[720px]"}`}
            contentStyle={native ? undefined : { paddingHorizontal: windowSize().width <= 760 ? 12 : 24 }}
            style={{ paddingBottom: safeArea().bottom + 24 }}
          >
            <ErrorLine text={error() ?? (native ? mutationError() : null)} />
            <If
              when={loading()}
              else={
                <>
                  <If
                    when={empty()}
                    else={
                      <View class="gap-0.5">
                        <Each of={active()} key={(bot) => bot.id}>
                          {(bot) => {
                            const side = () => sidebar(bot().id);
                            const live = () => side()?.liveStatus ?? bot().live_status;
                            const preview = () =>
                              live() === "waiting"
                                ? waitingText(side()?.waitingKind)
                                : live() === "running"
                                  ? t("bots.working")
                                  : plainPreview(firstLine(bot().description)) ||
                                    plainPreview(side()?.lastMessage ?? bot().last_message_preview) ||
                                    t("bots.noDuties");
                            return (
                              <DirectoryRow
                                name={bot().name}
                                preview={preview()}
                                time={formatListTime(updated(bot()), native ? "long" : "short")}
                                working={live() === "running"}
                                waiting={live() === "waiting"}
                                avatar={
                                  <BotAvatar
                                    botId={bot().id}
                                    avatar={bot().avatar}
                                    size={native ? 44 : 40}
                                    mood="static"
                                  />
                                }
                                onOpen={() => openBot(bot().id)}
                                entries={[
                                  {
                                    id: "open",
                                    label: t("bots.openChat"),
                                    icon: "message",
                                    onSelect: () => openBot(bot().id),
                                  },
                                  {
                                    id: "manage",
                                    label: t("bots.settings"),
                                    icon: "settings",
                                    onSelect: () => openBot(bot().id, true),
                                  },
                                  { kind: "separator" },
                                  {
                                    id: "archive",
                                    label: t("bots.archive"),
                                    icon: "archive",
                                    destructive: true,
                                    onSelect: () => void requestArchive(bot()),
                                  },
                                ]}
                              />
                            );
                          }}
                        </Each>
                        <View class={native ? "mt-6 mb-1 flex-row min-h-[32px] items-center gap-2 px-2" : "mt-[26px] mb-1.5 flex-row min-h-[30px] items-center gap-2 px-1.5"}>
                          <Text class="flex-1 text-xs font-medium text-muted-foreground" style={native ? undefined : {
                            fontSize: lookMetrics().fontSize.sm, lineHeight: lookMetrics().fontSize.sm * 1.5,
                          }}>
                            {t("groups.title")}
                          </Text>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="plus"
                            label={t("groups.new")}
                            disabled={active().length < 2}
                            style={native ? undefined : { height: 26 * lookMetrics().density }}
                            onPress={() => grouping.set(true)}
                          />
                        </View>
                        <If
                          when={groupList().length > 0}
                          else={
                            <View class="min-h-[44px] flex-row items-center gap-2 px-2.5">
                              <Icon name="users" size={16} tone="subtle" />
                              <Text class="flex-1 text-xs text-muted-foreground">
                                {t(active().length < 2 ? "groups.needTwoBots" : "groups.empty")}
                              </Text>
                            </View>
                          }
                        >
                          <Each of={groupList()} key={(group) => group.id}>
                            {(group) => {
                              const side = () => sidebar(group().id);
                              const live = () => side()?.liveStatus ?? group().live_status;
                              const memberNames = () =>
                                members(group())
                                  .map((member) => member.name)
                                  .filter(Boolean)
                                  .join(", ");
                              const excerpt = () => plainPreview(side()?.lastMessage ?? group().last_message_preview);
                              const preview = () =>
                                live() === "waiting"
                                  ? waitingText(side()?.waitingKind)
                                  : live() === "running"
                                    ? t("bots.working")
                                    : excerpt()
                                      ? side()?.excerptBotName
                                        ? `${side()!.excerptBotName}: ${excerpt()}`
                                        : excerpt()
                                      : memberNames();
                              return (
                                <DirectoryRow
                                  group
                                  name={group().name}
                                  preview={preview()}
                                  time={formatListTime(updated(group()), native ? "long" : "short")}
                                  working={live() === "running"}
                                  waiting={live() === "waiting"}
                                  avatar={<GroupAvatar members={members(group())} size={native ? 44 : 40} />}
                                  onOpen={() => openGroup(group().id)}
                                  entries={[
                                    {
                                      id: "open",
                                      label: t("bots.chat"),
                                      icon: "message",
                                      onSelect: () => openGroup(group().id),
                                    },
                                    { kind: "separator" },
                                    {
                                      id: "delete",
                                      label: t("groups.delete"),
                                      icon: "trash",
                                      destructive: true,
                                      onSelect: () => void requestDelete(group()),
                                    },
                                  ]}
                                />
                              );
                            }}
                          </Each>
                        </If>
                      </View>
                    }
                  >
                    <DirectoryEmpty onCreate={openCreate} />
                  </If>
                  <If when={archived().length > 0}>
                    <View class="mt-6 gap-1">
                      <BaseButton
                        class="min-h-[36px] flex-row items-center gap-2 rounded-(--radius-sm) px-2 hover:bg-hover"
                        accessibilityState={{ expanded: showArchived() }}
                        onPress={() => showArchived.update((open) => !open)}
                      >
                        <If when={native}>
                          <Icon
                            name={showArchived() ? "chevron-down" : "chevron-right"}
                            size={14}
                            tone="subtle"
                          />
                        </If>
                        <Text class={`${native ? "" : "flex-1"} text-xs font-medium text-muted-foreground`}>
                          {t("bots.archivedSection")}
                        </Text>
                        <Text class="text-[11px] text-subtle">
                          {native ? `· ${archived().length}` : archived().length}
                        </Text>
                        <If when={!native}>
                          <Icon
                            name={showArchived() ? "chevron-down" : "chevron-right"}
                            size={14}
                            tone="subtle"
                          />
                        </If>
                      </BaseButton>
                      <If when={showArchived()}>
                        <Each of={archived()} key={(bot) => bot.id}>
                          {(bot) => (
                            <View class="min-h-[60px] flex-row items-center gap-3 px-2.5 py-2">
                              <BotAvatar
                                botId={bot().id}
                                avatar={bot().avatar}
                                size={36}
                                mood="static"
                                class="opacity-55"
                              />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-[14px] font-medium text-ink-2 truncate">{bot().name}</Text>
                                <Text class="text-xs text-muted-foreground truncate">
                                  {native ? plainPreview(firstLine(bot().description)) : firstLine(bot().description)}
                                </Text>
                              </View>
                              <Button
                                size="sm"
                                variant="secondary"
                                label={t("bots.restoreAction")}
                                disabled={Boolean(restoring())}
                                loading={restoring() === bot().id}
                                onPress={() => void restore(bot())}
                              />
                            </View>
                          )}
                        </Each>
                      </If>
                    </View>
                  </If>
                </>
              }
            >
              <View class="gap-2">
                <SkeletonRow avatar lines={2} />
                <SkeletonRow avatar lines={2} />
                <SkeletonRow avatar lines={2} />
              </View>
            </If>
          </Scroll>
        }
      >
        <DirectoryEmpty onCreate={openCreate} />
      </If>
      <FormDialog
        nativeSheet
        open={creating()}
        title={t("bots.new")}
        saving={saving()}
        saveDisabled={!profile.name().trim()}
        saveLabel={t("bots.create")}
        error={createError()}
        onSave={() => void createBot()}
        onClose={closeCreate}
      >
        <BotProfileForm state={profile} autoFocus />
      </FormDialog>
      <GroupEditorDialog
        open={grouping()}
        group={null}
        bots={active()}
        onClose={() => grouping.set(false)}
        onSaved={(saved) => {
          refresh();
          openGroup(saved.id);
        }}
      />
      <ConfirmDialog
        open={!native && toArchive() !== null}
        title={t("bots.archiveConfirm", { name: toArchive()?.name ?? "" })}
        description={mutationError() ?? t("bots.archiveBody")}
        confirmLabel={t("bots.archive")}
        destructive
        loading={mutating()}
        onClose={() => toArchive.set(null)}
        onConfirm={() => void archive()}
      />
      <ConfirmDialog
        open={!native && toDelete() !== null}
        title={t("groups.delete")}
        description={mutationError() ?? t("groups.deleteBody")}
        confirmLabel={t("common.delete")}
        destructive
        loading={mutating()}
        onClose={() => toDelete.set(null)}
        onConfirm={() => void removeGroup()}
      />
    </View>
  );
}

function DirectoryEmpty(props: { onCreate: () => void }) {
  return (
    <View
      class={`items-center gap-2 px-4 ${native ? "flex-1 justify-center" : "pb-10"}`}
      style={{
        paddingTop: native ? 0 : Math.min(windowSize().height * 0.14, 120),
        paddingBottom: native ? safeArea().bottom : undefined,
      }}
    >
      <View
        class="h-[86px] w-[152px] relative mb-2"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <BotAvatar
          botId="sample-a"
          avatar="puff:orange"
          size={native ? 56 : 48}
          mood={native ? "static" : "idle"}
          class="absolute left-0 top-[22px]"
        />
        <BotAvatar
          botId="sample-b"
          avatar={native ? "drop:blue" : "drop:yellow"}
          size={64}
          mood="idle"
          class="absolute left-[46px] top-0"
        />
        <BotAvatar
          botId="sample-c"
          avatar={native ? "cloud:green" : "cloud:violet"}
          size={native ? 52 : 48}
          mood={native ? "static" : "idle"}
          class="absolute left-[100px] top-[26px]"
        />
      </View>
      <Text class="text-[22px] font-semibold text-foreground text-center">{t("bots.emptyTitle")}</Text>
      <Text class="text-[13px] text-muted-foreground text-center">{t("bots.emptyBody")}</Text>
      <Button
        size="lg"
        variant="primary"
        icon="plus"
        label={t("bots.new")}
        class="mt-2"
        onPress={props.onCreate}
      />
    </View>
  );
}
