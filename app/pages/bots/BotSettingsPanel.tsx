import { Text, View, cleanup, signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { botProcessVisible } from "../../lib/state";
import {
  BotAvatar,
  Button,
  ConfirmDialog,
  Icon,
  IconButton,
  OchiMenu,
  OchiSheet,
  SelectControl,
  SkeletonRow,
  SwitchControl,
  sectionDividerClass,
} from "../../ui";
import { RoutineResult } from "../RoutineResult";
import {
  deleteMemory,
  getBot,
  getBotAccess,
  getComputerStatus,
  listBotMemories,
  listPlugins,
  listProjectFiles,
  listProjects,
  listRoutines,
  restoreMemory,
  saveBot,
  setBotArchived,
  setBotPlugin,
  setBotProjectFile,
  type BotAccessDto,
  type BotDto,
  type MemoryDto,
  type PluginDto,
  type ProjectFileDto,
  type ProjectRef,
  type RoutineDto,
  type RoutineRunDto,
  type WorkspaceStatusDto,
} from "./api";
import { BotPanelFrame, nativeBotUI } from "./BotPanelFrame";
import { BotProfileForm, createProfileState } from "./BotProfileForm";
import {
  ErrorLine,
  FormDialog,
  Pad,
  Row,
  Section,
  attempt,
  confirmNativeBotAction,
  errorText,
  hapticLight,
  hapticNotify,
  isAbort,
  notify,
  notifyError,
  watchRequest,
} from "./kit";
import {
  RoutineEditorDialog,
  RoutineHistory,
  scheduleSummary,
  createRoutineActions,
  type AssistantOption,
} from "./RoutineParts";
import { logFailure } from "../../lib/log";

export type BotPanelVariant = "column" | "overlay" | "page";

export interface BotSettingsPanelProps {
  botId: string;
  /** Column and overlay close with an X; the full-page variant goes back. */
  variant: BotPanelVariant;
  onClose: () => void;
  /** Opens this Bot's isolated Computer. */
  onOpenComputer: (botId: string) => void;
  /** Called after a change the sidebar and directory should reflect. */
  onChanged: () => void;
  /** Called once the Bot has been archived. */
  onArchived: () => void;
  /** Optional hook when a routine run result is opened. */
  onOpenRun?: (run: RoutineRunDto) => void;
  /** Opens a thread from the in-panel RoutineResult viewer. */
  onOpenThread?: (threadId: string) => void;
  mood?: "idle" | "running" | "waiting";
}

const UNDO_WINDOW_MS = 6000;
const COMPUTER_POLL_MS = 10_000;

/** Grouped inset cards for one Bot: identity, Computer, routines, connections, memory, archive. */
export function BotSettingsPanel(props: BotSettingsPanelProps) {
  const bot = signal<BotDto | null>(null);
  const access = signal<BotAccessDto>({ plugins: [], files: [] });
  const plugins = signal<PluginDto[]>([]);
  const projects = signal<ProjectRef[]>([]);
  const routines = signal<RoutineDto[]>([]);
  const memories = signal<MemoryDto[]>([]);
  const deletingMemory = signal<ReadonlySet<string>>(new Set());
  const undo = signal<{ memory: MemoryDto; timer: number } | null>(null);
  const computer = signal<WorkspaceStatusDto | null>(null);
  const loading = signal(true);
  const loadError = signal<string | null>(null);
  const detailsLoading = signal(true);
  const detailsError = signal<string | null>(null);

  // ── Loading ────────────────────────────────────────────────────────────────

  // Bumped by every local delete/undo so an older retrieval never overwrites a newer local result.
  let memoryEdits = 0;
  let memoryRefresh: AbortController | null = null;
  let detailsAbort: AbortSignal | null = null;

  const fetchDetails = async (botId: string, abort: AbortSignal) => {
    detailsLoading.set(true);
    detailsError.set(null);
    const results = await Promise.allSettled([
      getBotAccess(botId, abort).then((value) => {
        if (!abort.aborted) access.set({ plugins: value?.plugins ?? [], files: value?.files ?? [] });
      }),
      listPlugins(abort).then((value) => {
        if (!abort.aborted) plugins.set(value);
      }),
      listProjects(abort).then((value) => {
        if (!abort.aborted) projects.set(value);
      }),
      listRoutines(abort, botId).then((value) => {
        if (!abort.aborted) routines.set(value);
      }),
      (() => {
        const seen = memoryEdits;
        return listBotMemories(botId, abort).then((value) => {
          if (!abort.aborted && seen === memoryEdits) memories.set(value);
        });
      })(),
    ]);
    if (abort.aborted) return;
    detailsLoading.set(false);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected" && !isAbort(result.reason),
    );
    if (failed) detailsError.set(errorText(failed.reason));
  };

  watchRequest(
    () => props.botId,
    (botId, abort) => {
      bot.set(null);
      access.set({ plugins: [], files: [] });
      plugins.set([]);
      projects.set([]);
      routines.set([]);
      memories.set([]);
      memoryEdits++;
      memoryRefresh?.abort();
      memoryRefresh = null;
      detailsAbort = abort;
      const stale = undo();
      if (stale) clearTimeout(stale.timer);
      undo.set(null);
      deletingMemory.set(new Set());
      computer.set(null);
      loading.set(true);
      loadError.set(null);
      page.set({ kind: "main" });
      direction.set(1);

      void (async () => {
        try {
          const detail = await getBot(botId, abort);
          if (!abort.aborted) bot.set(detail);
        } catch (reason) {
          if (!abort.aborted && !isAbort(reason)) loadError.set(errorText(reason));
        } finally {
          if (!abort.aborted) loading.set(false);
        }
      })();

      void fetchDetails(botId, abort);

      const pollComputer = () => {
        if (abort.aborted || bot()?.archived_at) return;
        void getComputerStatus(botId, abort)
          .then((value) => {
            if (!abort.aborted) computer.set(value);
          })
          // Transient Computer status failures should not block Bot settings.
          .catch(logFailure("Polling Computer status"));
      };
      pollComputer();
      const pollTimer = setInterval(pollComputer, COMPUTER_POLL_MS);
      abort.addEventListener("abort", () => clearInterval(pollTimer), { once: true });
    },
  );

  const retryDetails = () => {
    const controller = new AbortController();
    void fetchDetails(props.botId, controller.signal);
  };

  const archived = () => Boolean(bot()?.archived_at);

  // ── Identity ───────────────────────────────────────────────────────────────

  const editing = signal(false);
  const profile = createProfileState();
  const savingProfile = signal(false);
  const profileError = signal<string | null>(null);

  const startEdit = () => {
    const current = bot();
    if (!current || archived()) return;
    profile.reset(
      {
        name: current.name,
        description: current.description ?? "",
        instructions: current.instructions ?? "",
        avatar: current.avatar ?? "",
      },
      current.id,
    );
    profileError.set(null);
    editing.set(true);
  };

  const saveProfile = async () => {
    const current = bot();
    if (!current) return;
    const saved = await attempt({ busy: savingProfile, error: profileError }, () =>
      saveBot(current.id, profile.value(), { version: current.version }),
    );
    if (saved) {
      hapticNotify("success");
      bot.set({ ...current, ...saved });
      editing.set(false);
      notify(t("settings.saved"));
      props.onChanged();
    } else {
      hapticNotify("error");
    }
  };

  // ── Archive ────────────────────────────────────────────────────────────────

  const confirmArchive = signal(false);
  const archiving = signal(false);
  const archiveError = signal<string | null>(null);
  let alive = true;
  cleanup(() => { alive = false; });

  const setArchived = async (next: boolean) => {
    const current = bot();
    if (!current || archiving()) return;
    const saved = await attempt({ busy: archiving, error: archiveError }, () =>
      setBotArchived(current.id, next),
    );
    if (!alive || props.botId !== current.id) return;
    if (!saved) {
      hapticNotify("error");
      return;
    }
    hapticNotify("success");
    bot.set({
      ...current,
      ...saved,
      archived_at: next ? (saved.archived_at ?? new Date().toISOString()) : null,
    });
    confirmArchive.set(false);
    notify(
      next
        ? t("bots.archivedToast", { name: current.name })
        : t("bots.restoredToast", { name: current.name }),
    );
    props.onChanged();
    if (next) props.onArchived();
  };

  // ── Routines ───────────────────────────────────────────────────────────────

  const page = signal<{ kind: "main" | "files" | "memory" } | { kind: "routine"; id?: string }>({
    kind: "main",
  });
  const direction = signal<1 | -1>(1);
  const openPage = (next: { kind: "main" | "files" | "memory" } | { kind: "routine"; id?: string }) => {
    hapticLight();
    direction.set(next.kind === "main" ? -1 : 1);
    sharing.set(false);
    shareProject.set(null);
    page.set(next);
    if (next.kind === "memory") refreshMemories();
  };
  const goMain = () => openPage({ kind: "main" });
  const activeRoutine = () => {
    const current = page();
    return current.kind === "routine" ? (routines().find((item) => item.id === current.id) ?? null) : null;
  };
  const routineToDelete = signal<RoutineDto | null>(null);
  const historyTick = signal(0);
  const viewingRun = signal<{ routine: RoutineDto; runId: string } | null>(null);

  const actions = createRoutineActions({
    replace: (routine) => routines.set(routines().map((item) => (item.id === routine.id ? routine : item))),
    remove: (id) => routines.set(routines().filter((item) => item.id !== id)),
  });

  const triggerRun = async (routine: RoutineDto) => {
    const outcome = await actions.run(routine);
    if (outcome) historyTick.update((n) => n + 1);
  };

  const upsertRoutine = (saved: RoutineDto) => {
    const exists = routines().some((item) => item.id === saved.id);
    routines.set(
      exists ? routines().map((item) => (item.id === saved.id ? saved : item)) : [saved, ...routines()],
    );
    props.onChanged();
  };

  const owner = (): AssistantOption[] => {
    const current = bot();
    return current ? [{ id: current.id, name: current.name, avatar: current.avatar }] : [];
  };

  // ── Connections ────────────────────────────────────────────────────────────

  const pendingPlugins = signal<ReadonlySet<string>>(new Set());
  const pendingFiles = signal<ReadonlySet<string>>(new Set());
  const connectionError = signal<string | null>(null);
  const sharing = signal(false);

  const grantedPlugins = () => new Set(access().plugins);
  const usablePlugins = () =>
    plugins().filter((plugin) => plugin.effective_enabled || grantedPlugins().has(plugin.id));

  const togglePlugin = async (plugin: PluginDto, enabled: boolean) => {
    if (pendingPlugins().has(plugin.id)) return;
    pendingPlugins.set(new Set([...pendingPlugins(), plugin.id]));
    connectionError.set(null);
    try {
      await setBotPlugin(props.botId, plugin.id, enabled);
      const next = new Set(access().plugins);
      if (enabled) next.add(plugin.id);
      else next.delete(plugin.id);
      access.set({ ...access(), plugins: [...next] });
    } catch (reason) {
      connectionError.set(errorText(reason));
    } finally {
      const next = new Set(pendingPlugins());
      next.delete(plugin.id);
      pendingPlugins.set(next);
    }
  };

  const fileKey = (projectId: string, artifactId: string) => `${projectId}:${artifactId}`;
  const projectName = (id: string) => projects().find((project) => project.id === id)?.name ?? "";

  const setFileGrant = async (
    projectId: string,
    file: { id: string; name: string; version?: number },
    enabled: boolean,
  ) => {
    const key = fileKey(projectId, file.id);
    if (pendingFiles().has(key)) return;
    pendingFiles.set(new Set([...pendingFiles(), key]));
    connectionError.set(null);
    try {
      await setBotProjectFile(props.botId, projectId, file.id, enabled);
      const rest = access().files.filter(
        (grant) => !(grant.project_id === projectId && grant.artifact_id === file.id),
      );
      access.set({
        ...access(),
        files: enabled
          ? [...rest, { project_id: projectId, artifact_id: file.id, name: file.name, version: file.version }]
          : rest,
      });
    } catch (reason) {
      connectionError.set(errorText(reason));
    } finally {
      const next = new Set(pendingFiles());
      next.delete(key);
      pendingFiles.set(next);
    }
  };

  // Share dialog: pick a project, then grant read access to its files.
  const shareProject = signal<string | null>(null);
  const shareFiles = signal<ProjectFileDto[]>([]);
  const shareLoading = signal(false);
  const shareError = signal<string | null>(null);

  watchRequest(shareProject, async (projectId, abort) => {
    shareFiles.set([]);
    shareError.set(null);
    shareLoading.set(Boolean(projectId));
    if (!projectId) return;
    try {
      const next = await listProjectFiles(projectId, abort);
      if (!abort.aborted) shareFiles.set(next);
    } catch (reason) {
      if (!abort.aborted && !isAbort(reason)) shareError.set(errorText(reason));
    } finally {
      if (!abort.aborted) shareLoading.set(false);
    }
  });

  // ── Memory with undo ───────────────────────────────────────────────────────

  const clearUndo = () => {
    const entry = undo();
    if (entry) clearTimeout(entry.timer);
    undo.set(null);
  };

  cleanup(() => {
    clearUndo();
    memoryRefresh?.abort();
  });

  // Re-entering the memory page fetches again; a result older than a local delete/undo is dropped.
  const refreshMemories = () => {
    const parent = detailsAbort;
    if (!parent || parent.aborted) return;
    const botId = props.botId;
    memoryRefresh?.abort();
    const controller = new AbortController();
    memoryRefresh = controller;
    const seen = memoryEdits;
    listBotMemories(botId, controller.signal).then(
      (value) => {
        if (controller.signal.aborted || parent.aborted || seen !== memoryEdits || props.botId !== botId) return;
        memories.set(value);
      },
      () => {},
    );
  };

  const removeMemory = async (memory: MemoryDto) => {
    if (deletingMemory().has(memory.id)) return;
    const botId = props.botId;
    deletingMemory.set(new Set([...deletingMemory(), memory.id]));
    try {
      await deleteMemory(memory.id);
    } catch (reason) {
      notifyError(reason);
      return;
    } finally {
      const next = new Set(deletingMemory());
      next.delete(memory.id);
      deletingMemory.set(next);
    }
    if (!alive || props.botId !== botId) return;
    hapticNotify("success");
    memoryEdits++;
    memories.set(memories().filter((item) => item.id !== memory.id));
    clearUndo();
    const entry: { memory: MemoryDto; timer: number } = {
      memory,
      timer: setTimeout(() => {
        if (undo() === entry) undo.set(null);
      }, UNDO_WINDOW_MS),
    };
    undo.set(entry);
  };

  const undoRemove = async () => {
    const entry = undo();
    if (!entry) return;
    const botId = props.botId;
    clearUndo();
    memoryEdits++;
    try {
      const restored = await restoreMemory(entry.memory.id);
      if (!alive || props.botId !== botId) return;
      memoryEdits++;
      memories.set([restored, ...memories().filter((item) => item.id !== entry.memory.id)]);
    } catch (reason) {
      notifyError(reason);
    }
  };

  // ── Computer ───────────────────────────────────────────────────────────────

  const computerBadge = (): { label: string; tone: "neutral" | "accent" | "success" } => {
    const status = computer();
    if (!status || !status.available) return { label: t("bots.computerOff"), tone: "neutral" };
    if (status.owner_run_id) return { label: t("bots.computerInUse"), tone: "accent" };
    return { label: t("bots.computerReady"), tone: "success" };
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  const memoryCountLabel = () =>
    memories().length === 1
      ? t("bots.memoryCount.one", { count: 1 })
      : t("bots.memoryCount.other", { count: memories().length });

  const archiveTitle = () => t("bots.archiveConfirm", { name: bot()?.name ?? "" });
  const openArchive = async () => {
    const current = bot();
    if (!current || archived() || confirmArchive() || archiving()) return;
    archiveError.set(null);
    confirmArchive.set(true);
    if (!nativeBotUI) return;
    try {
      const confirmed = await confirmNativeBotAction(archiveTitle(), t("bots.archiveBody"), t("bots.archive"));
      if (confirmed && alive && bot()?.id === current.id) await setArchived(true);
    } catch (reason) {
      if (alive) archiveError.set(errorText(reason));
    } finally {
      if (alive) confirmArchive.set(false);
    }
  };
  const fileCount = () =>
    t(access().files.length === 1 ? "bots.fileCount.one" : "bots.fileCount.other", {
      count: access().files.length,
    });
  const panelTitle = () => {
    if (page().kind === "files") return t("bots.projectFiles");
    if (page().kind === "memory") return t("bots.memory");
    if (page().kind === "routine") return t(activeRoutine() ? "routines.routine" : "routines.new");
    return undefined;
  };

  const pageKey = () => {
    const current = page();
    return current.kind === "routine" ? `routine:${current.id ?? "new"}` : current.kind;
  };
  const modalOpen = () =>
    editing() ||
    routineToDelete() !== null ||
    (nativeBotUI && sharing()) ||
    confirmArchive() ||
    viewingRun() !== null;

  return (
    <>
      <BotPanelFrame
        variant={props.variant}
        label={t("bots.panel", { name: bot()?.name ?? "" })}
        title={panelTitle()}
        scrollTitle={bot()?.name}
        pageKey={pageKey()}
        direction={direction()}
        modalOpen={modalOpen()}
        onClose={props.onClose}
        onBack={page().kind === "main" ? undefined : goMain}
        footer={
          <If when={page().kind === "memory" && undo()}>
            <View class="w-full max-w-[640px] self-center px-4 pb-3">
              <Section>
                <Row
                  icon="check"
                  title={t("bots.memoryDeleted")}
                  trailing={
                    <Button
                      size="sm"
                      variant="ghost"
                      label={t("common.undo")}
                      onPress={() => void undoRemove()}
                    />
                  }
                />
              </Section>
            </View>
          </If>
        }
        actions={
          <If when={!nativeBotUI && page().kind === "main" && bot() && !archived()}>
            <OchiMenu
              align="end"
              trigger={<IconButton icon="more-horizontal" accessibilityLabel={t("bots.more")} />}
              entries={[
                { id: "edit", icon: "edit", label: t("bots.editProfile"), onSelect: startEdit },
                {
                  id: "computer",
                  icon: "monitor",
                  label: t("bots.openComputer"),
                  onSelect: () => props.onOpenComputer(props.botId),
                },
                { kind: "separator" },
                {
                  id: "archive",
                  icon: "archive",
                  label: t("bots.archive"),
                  destructive: true,
                  onSelect: openArchive,
                },
              ]}
            />
          </If>
        }
      >
        <ErrorLine text={loadError()} />
        <If when={detailsError()}>
          <View class="gap-2">
            <ErrorLine text={detailsError()} />
            <Button
              size="sm"
              variant="ghost"
              label={t("common.retry")}
              class="self-start"
              onPress={retryDetails}
            />
          </View>
        </If>
        <If
          when={bot()}
          else={
            <If when={loading()}>
              <View class="gap-3">
                <SkeletonRow avatar lines={2} />
                <SkeletonRow lines={2} />
              </View>
            </If>
          }
        >
          {(current) => (
            <>
              <If when={page().kind === "main"}>
                <View class="items-center gap-1.5 py-1.5">
                  <BaseButton
                    class="p-1.5 rounded-(--radius-panel) hover:bg-hover"
                    accessibilityLabel={t("bots.editProfile")}
                    disabled={archived()}
                    onPress={startEdit}
                  >
                    <BotAvatar
                      botId={current().id}
                      avatar={current().avatar}
                      size={72}
                      mood={props.mood ?? "idle"}
                    />
                  </BaseButton>
                  <Text class="text-[22px] font-semibold text-foreground text-center">{current().name}</Text>
                  <If when={current().description}>
                    {(description) => (
                      <Text class="max-w-[420px] text-xs text-muted-foreground text-center line-clamp-3">
                        {description()}
                      </Text>
                    )}
                  </If>
                  <If when={!archived()}>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="edit"
                      label={t("bots.editProfile")}
                      class="mt-1.5"
                      onPress={startEdit}
                    />
                  </If>
                </View>
                <If
                  when={archived()}
                  else={
                    <>
                      <Section title={t("computer.title")}>
                        <Row
                          leading={
                            <View class="h-[30px] w-[30px] items-center justify-center rounded-(--radius-sm) bg-hover">
                              <Icon name="monitor" size={16} tone="muted" />
                            </View>
                          }
                          title={nativeBotUI ? computerBadge().label : t("bots.ownComputer")}
                          hint={nativeBotUI ? t("bots.computerHint") : computerBadge().label}
                          trailing={
                            <Button
                              size="sm"
                              variant="secondary"
                              label={t("bots.openComputer")}
                              onPress={() => props.onOpenComputer(current().id)}
                            />
                          }
                        />
                      </Section>
                      <Section title={t("routines.title")}>
                        <If when={detailsLoading() && routines().length === 0}>
                          <Pad>
                            <SkeletonRow lines={2} />
                          </Pad>
                        </If>
                        <Each of={routines()} key={(routine) => routine.id}>
                          {(routine) => (
                            <View class={`min-h-[50px] flex-row items-center gap-2.5 px-3.5 ${sectionDividerClass}`}>
                              <BaseButton
                                class="flex-1 min-w-0 flex-row items-center gap-3 py-2 hover:bg-hover"
                                onPress={() => openPage({ kind: "routine", id: routine().id })}
                              >
                                <View class="h-[30px] w-[30px] items-center justify-center rounded-(--radius-sm) bg-hover">
                                  <Icon name="clock" size={16} tone="muted" />
                                </View>
                                <View class="flex-1 min-w-0 gap-0.5">
                                  <Text class="text-[13px] font-medium text-foreground truncate">
                                    {routine().name}
                                  </Text>
                                  <Text class="text-xs text-muted-foreground truncate">
                                    {scheduleSummary(routine().schedule)}
                                  </Text>
                                </View>
                              </BaseButton>
                              <SwitchControl
                                checked={routine().enabled}
                                disabled={actions.busy().has(routine().id)}
                                accessibilityLabel={t("routines.activeName", { name: routine().name })}
                                onChange={(enabled) => void actions.toggle(routine(), enabled)}
                              />
                            </View>
                          )}
                        </Each>
                        <Row
                          title={t("routines.new")}
                          trailing={<Icon name="plus" size={17} tone="muted" />}
                          onPress={() => openPage({ kind: "routine" })}
                        />
                      </Section>
                      <View class="gap-2">
                        <Section title={t("bots.connections")}>
                          <If when={detailsLoading() && usablePlugins().length === 0}>
                            <Pad>
                              <SkeletonRow lines={2} />
                            </Pad>
                          </If>
                          <Each of={usablePlugins()} key={(plugin) => plugin.id}>
                            {(plugin) => (
                              <View class={`px-3.5 py-2.5 ${sectionDividerClass}`}>
                                <SwitchControl
                                  label={plugin().name}
                                  description={plugin().description}
                                  checked={grantedPlugins().has(plugin().id)}
                                  disabled={pendingPlugins().has(plugin().id)}
                                  onChange={(enabled) => void togglePlugin(plugin(), enabled)}
                                />
                              </View>
                            )}
                          </Each>
                          <Row
                            icon="file-text"
                            title={t("bots.projectFiles")}
                            onPress={() => openPage({ kind: "files" })}
                            trailing={
                              <>
                                <Text class="text-xs text-muted-foreground">
                                  {nativeBotUI ? fileCount() : access().files.length}
                                </Text>
                                <Icon name="chevron-right" size={15} tone="subtle" />
                              </>
                            }
                          />
                        </Section>
                        <Text class="px-1 text-[11px] text-muted-foreground">{t("bots.accessNote")}</Text>
                        <ErrorLine text={connectionError()} />
                      </View>
                      <Section title={nativeBotUI ? undefined : t("bots.memory")}>
                        <Row
                          icon={nativeBotUI ? "brain" : undefined}
                          title={t(nativeBotUI ? "bots.memory" : "bots.memoryNotes")}
                          onPress={() => openPage({ kind: "memory" })}
                          trailing={
                            <>
                              <Text class="text-xs text-muted-foreground">
                                {detailsLoading() && memories().length === 0
                                  ? "…"
                                  : nativeBotUI
                                    ? memoryCountLabel()
                                    : memories().length}
                              </Text>
                              <Icon name="chevron-right" size={15} tone="subtle" />
                            </>
                          }
                        />
                      </Section>
                      <If
                        when={nativeBotUI}
                        else={
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="archive"
                            label={t("bots.archive")}
                            class="self-center"
                            onPress={openArchive}
                          />
                        }
                      >
                        <Section>
                          <Row icon="archive" destructive showChevron={false} title={t("bots.archive")}
                            disabled={confirmArchive() || archiving()} onPress={openArchive} />
                        </Section>
                      </If>
                    </>
                  }
                >
                  <Section>
                    <Row
                      icon="refresh"
                      title={t("bots.restore")}
                      trailing={
                        <Button
                          size="sm"
                          variant="secondary"
                          label={t("bots.restoreAction")}
                          loading={archiving()}
                          onPress={() => void setArchived(false)}
                        />
                      }
                    />
                  </Section>
                  <Text class="px-1 text-xs text-muted-foreground">{t("bots.archiveBody")}</Text>
                </If>
                <ErrorLine text={archiveError()} />
              </If>
              <If when={page().kind === "files"}>
                <Section>
                  <If
                    when={access().files.length > 0}
                    else={
                      <Pad>
                        <Text class="text-xs text-muted-foreground">{t("bots.noFiles")}</Text>
                      </Pad>
                    }
                  >
                    <Each of={access().files} key={(grant) => fileKey(grant.project_id, grant.artifact_id)}>
                      {(grant) => (
                        <Row
                          icon="file-text"
                          title={grant().name}
                          hint={[
                            projectName(grant().project_id),
                            grant().version ? `v${grant().version}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          trailing={
                            <Button
                              size="sm"
                              variant="ghost"
                              label={t("bots.revoke")}
                              accessibilityLabel={t("bots.revokeFile", { name: grant().name })}
                              loading={pendingFiles().has(fileKey(grant().project_id, grant().artifact_id))}
                              onPress={() =>
                                void setFileGrant(
                                  grant().project_id,
                                  { id: grant().artifact_id, name: grant().name, version: grant().version },
                                  false,
                                )
                              }
                            />
                          }
                        />
                      )}
                    </Each>
                  </If>
                  <Row
                    title={t("bots.shareFiles")}
                    disabled={projects().length === 0}
                    trailing={<Icon name={sharing() && !nativeBotUI ? "chevron-up" : "plus"} size={17} tone="muted" />}
                    onPress={() => {
                      if (nativeBotUI) {
                        shareProject.set(null);
                        sharing.set(true);
                      } else {
                        const next = !sharing();
                        if (next && !shareProject()) shareProject.set(projects()[0]?.id ?? null);
                        sharing.set(next);
                      }
                    }}
                  />
                  <If when={!nativeBotUI && sharing()}>
                    <Pad class="gap-3">
                      <If
                        when={projects().length > 0}
                        else={<Text class="text-xs text-muted-foreground">{t("bots.noProjects")}</Text>}
                      >
                        <SelectControl
                          label={t("bots.chooseProject")}
                          placeholder={t("bots.chooseProject")}
                          value={shareProject()}
                          items={projects().map((project) => ({ value: project.id, title: project.name }))}
                          onChange={(value) => shareProject.set(value)}
                        />
                        <If when={shareProject()}>
                          {(projectId) => (
                            <If
                              when={!shareLoading()}
                              else={<SkeletonRow lines={2} />}
                            >
                              <ErrorLine text={shareError()} />
                              <If
                                when={shareFiles().length > 0}
                                else={<Text class="text-xs text-muted-foreground">{t("bots.noProjectFiles")}</Text>}
                              >
                                <View class="gap-2">
                                  <Each of={shareFiles()} key={(file) => file.id}>
                                    {(file) => (
                                      <SwitchControl
                                        label={file().name}
                                        accessibilityLabel={t("bots.shareFile", { name: file().name })}
                                        checked={access().files.some(
                                          (grant) =>
                                            grant.project_id === projectId() && grant.artifact_id === file().id,
                                        )}
                                        disabled={pendingFiles().has(fileKey(projectId(), file().id))}
                                        onChange={(enabled) =>
                                          void setFileGrant(
                                            projectId(),
                                            { id: file().id, name: file().name, version: file().version },
                                            enabled,
                                          )
                                        }
                                      />
                                    )}
                                  </Each>
                                </View>
                              </If>
                            </If>
                          )}
                        </If>
                      </If>
                    </Pad>
                  </If>
                </Section>
                <If when={projects().length === 0 && !detailsLoading()}>
                  <Text class="px-1 text-xs text-muted-foreground">{t("bots.noProjects")}</Text>
                </If>
                <Text class="px-1 text-xs text-muted-foreground">{t("bots.accessNote")}</Text>
                <ErrorLine text={connectionError()} />
              </If>
              <If when={page().kind === "memory"}>
                <If
                  when={!detailsLoading() || memories().length > 0}
                  else={<SkeletonRow lines={2} />}
                >
                  <If
                    when={memories().length > 0}
                    else={<Text class="px-1 py-3 text-xs text-muted-foreground">{t("bots.noMemory")}</Text>}
                  >
                    <Section>
                      <Each of={memories()} key={(memory) => memory.id}>
                        {(memory) => (
                          <Row
                            title={memory().content}
                            hint={memory().source_excerpt || undefined}
                            trailing={
                              <IconButton
                                icon="trash"
                                size="sm"
                                disabled={deletingMemory().has(memory().id)}
                                accessibilityLabel={t("memory.delete")}
                                onPress={() => void removeMemory(memory())}
                              />
                            }
                          />
                        )}
                      </Each>
                    </Section>
                  </If>
                </If>
                <Text class="px-1 text-xs text-muted-foreground">{t("bots.memoryNote")}</Text>
              </If>
              <If when={page().kind === "routine"}>
                <If when={activeRoutine()}>
                  {(routine) => (
                    <Section>
                      <Pad class="flex-row items-center justify-between gap-2">
                        <SwitchControl
                          class="flex-1"
                          label={t("routines.active")}
                          accessibilityLabel={t("routines.active")}
                          checked={routine().enabled}
                          disabled={actions.busy().has(routine().id)}
                          onChange={(enabled) => void actions.toggle(routine(), enabled)}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon="play"
                          label={t("tasks.runNow")}
                          loading={actions.busy().has(routine().id)}
                          onPress={() => void triggerRun(routine())}
                        />
                      </Pad>
                    </Section>
                  )}
                </If>
                <Each of={[activeRoutine()?.id ?? "new"]} key={(id) => id}>
                  {() => (
                    <RoutineEditorDialog
                      inline
                      open
                      hideEnable={Boolean(activeRoutine())}
                      routine={activeRoutine()}
                      assistants={owner()}
                      assistantId={props.botId}
                      onClose={() => {
                        if (!activeRoutine()) goMain();
                      }}
                      onSaved={(saved) => {
                        upsertRoutine(saved);
                        page.set({ kind: "routine", id: saved.id });
                      }}
                    />
                  )}
                </Each>
                <If when={activeRoutine()}>
                  {(routine) => (
                    <View class="gap-2.5">
                      <Text class="text-[13px] font-medium text-foreground">{t("tasks.history")}</Text>
                      <RoutineHistory
                        routine={routine()}
                        refreshKey={routine().last_run_id}
                        refreshTick={historyTick()}
                        onOpenRun={(run) => {
                          viewingRun.set({ routine: routine(), runId: run.run_id });
                        }}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        label={t("routines.delete")}
                        class="self-start"
                        onPress={() => routineToDelete.set(routine())}
                      />
                    </View>
                  )}
                </If>
              </If>
            </>
          )}
        </If>
      </BotPanelFrame>

      {/* Edit profile */}
      <FormDialog
        nativeSheet
        open={editing()}
        title={t("bots.editProfile")}
        saving={savingProfile()}
        saveDisabled={profile.name().trim().length === 0}
        error={profileError()}
        onSave={() => void saveProfile()}
        onClose={() => editing.set(false)}
      >
        <BotProfileForm state={profile} botId={props.botId} autoFocus />
      </FormDialog>

      <ConfirmDialog
        open={routineToDelete() !== null}
        title={t("routines.delete")}
        description={t("routines.deleteBody")}
        confirmLabel={t("common.delete")}
        destructive
        loading={actions.busy().has(routineToDelete()?.id ?? "")}
        onClose={() => routineToDelete.set(null)}
        onConfirm={() => {
          const target = routineToDelete();
          if (target)
            void actions.remove(target).then((removed) => {
              if (!removed) return;
              routineToDelete.set(null);
              goMain();
            });
        }}
      />

      {/* Native drilldown sheet to share project files */}
      <If when={nativeBotUI}>
        <OchiSheet
          open={sharing()}
          title={shareProject() ? projectName(shareProject()!) || t("bots.shareFiles") : t("bots.chooseProject")}
          onClose={() => {
            sharing.set(false);
            shareProject.set(null);
          }}
        >
          <View class="gap-3">
            <If
              when={shareProject()}
              else={
                <If
                  when={projects().length > 0}
                  else={<Text class="text-xs text-muted-foreground py-2">{t("bots.noProjects")}</Text>}
                >
                  <Section>
                    <Each of={projects()} key={(project) => project.id}>
                      {(project) => (
                        <Row
                          title={project().name}
                          onPress={() => {
                            hapticLight();
                            shareProject.set(project().id);
                          }}
                        />
                      )}
                    </Each>
                  </Section>
                </If>
              }
            >
              {(projectId) => (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="chevron-left"
                    label={t("bots.back")}
                    class="self-start"
                    onPress={() => shareProject.set(null)}
                  />
                  <ErrorLine text={shareError()} />
                  <If
                    when={!shareLoading()}
                    else={<SkeletonRow lines={2} />}
                  >
                    <If
                      when={shareFiles().length > 0}
                      else={<Text class="text-xs text-muted-foreground py-2">{t("bots.noProjectFiles")}</Text>}
                    >
                      <Section>
                        <Each of={shareFiles()} key={(file) => file.id}>
                          {(file) => (
                            <Pad>
                              <SwitchControl
                                label={file().name}
                                accessibilityLabel={t("bots.shareFile", { name: file().name })}
                                checked={access().files.some(
                                  (grant) => grant.project_id === projectId() && grant.artifact_id === file().id,
                                )}
                                disabled={pendingFiles().has(fileKey(projectId(), file().id))}
                                onChange={(enabled) =>
                                  void setFileGrant(
                                    projectId(),
                                    { id: file().id, name: file().name, version: file().version },
                                    enabled,
                                  )
                                }
                              />
                            </Pad>
                          )}
                        </Each>
                      </Section>
                    </If>
                  </If>
                </>
              )}
            </If>
          </View>
        </OchiSheet>
      </If>

      {/* Routine execution result viewer */}
      <FormDialog
        nativeSheet
        open={viewingRun() !== null}
        title={t("tasks.result")}
        maxWidth={720}
        onClose={() => viewingRun.set(null)}
      >
        <If when={viewingRun()}>
          {(entry) => (
            <RoutineResult
              routine={entry().routine}
              runId={entry().runId}
              showProcess={botProcessVisible()}
              onOpenThread={(targetThreadId) => {
                viewingRun.set(null);
                if (props.onOpenThread) props.onOpenThread(targetThreadId);
                else props.onClose();
              }}
            />
          )}
        </If>
      </FormDialog>

      {/* Archive confirmation */}
      <ConfirmDialog
        open={!nativeBotUI && confirmArchive()}
        title={archiveTitle()}
        description={t("bots.archiveBody")}
        confirmLabel={t("bots.archive")}
        destructive
        loading={archiving()}
        onClose={() => confirmArchive.set(false)}
        onConfirm={() => void setArchived(true)}
      />
    </>
  );
}
