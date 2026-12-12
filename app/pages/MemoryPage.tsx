import { Scroll, Text, View, cleanup, platform, safeArea, signal, type JSX } from "nsh";
import { Button as BaseButton, MenuButton, NavPage, NavStack, createNavStack } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLocale, activeLook, mainAssistantId, preferences, transport, updateAccountPreferences } from "../lib/state";
import { logFailure } from "../lib/log";
import { NativeIconButton, nativeHairline } from "../shell/NativeSidebarChrome";
import { legacyPalette } from "../theme/looks";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Icon,
  IconButton,
  InputField,
  SelectControl,
  StatusPill,
  SkeletonRow,
  SwitchControl,
} from "../ui";
import type { AppRoute, PageComponentProps } from "./routeTypes";
import { NativeSettingsHeader } from "./settings/NativeSettings";
import {
  type LearnedSkillDto,
  type MemoryDto,
  type MemoryJobDto,
  type MemoryScope,
  type ProjectDto,
} from "./settings/api";
import { enc, type Page } from "../lib/transport";
import {
  AsyncView,
  Banner,
  Row,
  Section,
  SettingsPresentation,
  SettingsSwitch,
  attempt,
  createLoader,
  createSavedFeedback,
  debounced,
  nativeSettingsSpace,
  nativeSettingsText,
  notify,
  notifyError,
  poll,
  sectionDividerClass,
  settingsMotionReduced,
  type NativeSubpage,
} from "./settings/kit";

export type MemoryRoute = Extract<AppRoute, { page: "memory" }>;

const UNDO_WINDOW_MS = 6000;
const SCOPES: readonly MemoryScope[] = ["account", "project", "assistant"];
const KINDS = ["fact", "preference", "thread_summary", "project_summary"] as const;
const native = platform.os === "ios" || platform.os === "android";

const scopeLabel = (scope: MemoryScope) => {
  switch (scope) {
    case "project":
      return t("pages.memory.scopeProject");
    case "assistant":
      return t("memory.assistant");
    default:
      return t("memory.personal");
  }
};

const sourceLabel = (source: MemoryDto["source"]) => {
  switch (source) {
    case "automatic":
      return t("memory.automatic");
    case "agent":
      return t("memory.agent");
    default:
      return native ? t("memory.manual") : "";
  }
};

const kindLabel = (kind: string) => {
  switch (kind) {
    case "fact":
      return t("memory.fact");
    case "preference":
      return t("memory.preference");
    case "thread_summary":
      return t("memory.sessionSummary");
    case "project_summary":
      return t("memory.projectSummary");
    default:
      return kind;
  }
};

function memoryStamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const minutes = Math.max(0, (Date.now() - date.getTime()) / 60_000);
  if (minutes < 35 * 1440 && typeof Intl.RelativeTimeFormat === "function") {
    const format = new Intl.RelativeTimeFormat(activeLocale(), { numeric: "auto" });
    if (minutes < 60) return format.format(-Math.floor(minutes), "minute");
    if (minutes < 1440) return format.format(-Math.floor(minutes / 60), "hour");
    if (minutes < 7 * 1440) return format.format(-Math.floor(minutes / 1440), "day");
    return format.format(-Math.floor(minutes / (7 * 1440)), "week");
  }
  return date.toLocaleDateString(activeLocale(), { year: "numeric", month: "short", day: "numeric" });
}

interface UndoEntry {
  memory: MemoryDto;
  timer: number;
}

interface BotOption {
  id: string;
  name: string;
}

type StandaloneMemoryRoute = "list" | { readonly kind: "subpage"; readonly subpage: NativeSubpage };

/** Unified memory management across account, project and assistant scopes. */
export function MemoryPage(
  props: PageComponentProps<MemoryRoute> & {
    embedded?: boolean;
    onBack?: () => void;
    onPushNativePage?: (subpage: NativeSubpage) => void;
  },
) {
  const search = signal("");
  const memories = createLoader((abort) => {
    const needle = native ? search().trim() : "";
    const url = needle ? `/api/v1/memories?q=${enc(needle)}` : "/api/v1/memories";
    return transport.getList<MemoryDto>(url, abort);
  });
  const refreshSearch = debounced(() => void memories.reload(), 230);
  const changeSearch = (query: string) => {
    search.set(query);
    if (native) refreshSearch();
  };
  const skills = createLoader((signal) => transport.getList<LearnedSkillDto>("/api/v1/skills/learned", signal));
  const projects = createLoader((signal) => transport.getList<ProjectDto>("/api/v1/projects", signal));
  const bots = createLoader(async (signal) => {
    const all = await transport.getList<{ id: string; name: string; kind?: string; archived_at?: string | null }>(
      "/api/v1/bots",
      signal,
    );
    return all
      .filter((bot) => !bot.archived_at && (bot.kind ?? "bot") === "bot")
      .map((bot): BotOption => ({ id: bot.id, name: bot.name }));
  });

  // ── Filters ────────────────────────────────────────────────────────────────
  const scopeFilter = signal("all");
  const kindFilter = signal("all");
  const filtering = signal(false);
  const showingLearnedSkills = signal(false);
  const scopeOptions = () => [
    { value: "all", title: t("memory.allScopes") },
    { value: "account", title: t("memory.personal") },
    ...(projects.data() ?? []).map((project) => ({ value: `project:${project.id}`, title: project.name })),
    { value: "assistant", title: t("memory.assistant") },
  ];
  const kindOptions = () => [
    { value: "all", title: t("memory.allKinds") },
    ...KINDS.map((kind) => ({ value: kind, title: kindLabel(kind) })),
  ];
  const hidden = signal<ReadonlySet<string>>(new Set());

  const visible = (): MemoryDto[] => {
    const needle = search().trim().toLowerCase();
    return (memories.data() ?? []).filter(
      (memory) =>
        !hidden().has(memory.id) &&
        (scopeFilter() === "all" ||
          memory.scope === scopeFilter() ||
          (memory.scope === "project" && `project:${memory.project_id}` === scopeFilter())) &&
        (kindFilter() === "all" || memory.kind === kindFilter()) &&
        (native || needle === "" || memory.content.toLowerCase().includes(needle)),
    );
  };
  const filtersActive = () => scopeFilter() !== "all" || kindFilter() !== "all";
  const filtered = () => filtersActive() || search().trim() !== "";
  const resetFilters = () => {
    scopeFilter.set("all");
    kindFilter.set("all");
  };

  const setHidden = (id: string, on: boolean) => {
    const next = new Set(hidden());
    if (on) next.add(id);
    else next.delete(id);
    hidden.set(next);
  };

  // ── Background jobs ────────────────────────────────────────────────────────
  const jobs = signal<MemoryJobDto[]>([]);
  let hadActiveJobs = false;
  const refreshJobs = async () => {
    try {
      const next = await transport.getList<MemoryJobDto>("/api/v1/memories/jobs");
      jobs.set(next);
      const active = next.some((job) => job.status === "queued" || job.status === "leased");
      if (hadActiveJobs && !active) void memories.reload();
      hadActiveJobs = active;
    } catch (reason) {
      // Keep the last known jobs; the next poll retries.
      logFailure("Reading memory jobs")(reason);
    }
  };
  void refreshJobs();
  poll(refreshJobs, 5000);

  const jobKinds = (statuses: readonly MemoryJobDto["status"][]) =>
    Array.from(
      new Set(
        jobs()
          .filter((job) => statuses.includes(job.status))
          .map((job) => job.kind),
      ),
    );
  const jobName = (kind: MemoryJobDto["kind"]) =>
    kind === "memory_reindex" ? t("admin.memoryEmbeddings") : t("admin.memoryExtraction");

  // ── Create / edit ──────────────────────────────────────────────────────────
  const standaloneStack = native && !props.onPushNativePage ? createNavStack<StandaloneMemoryRoute>(["list"]) : null;
  const toggleSaved = createSavedFeedback();
  const togglePending = signal(false);
  const toggleMemoryEnabled = async (enabled: boolean) => {
    if (togglePending()) return;
    togglePending.set(true);
    try {
      const saved = await updateAccountPreferences({ memory_enabled: enabled });
      if (saved) toggleSaved.report();
      else if (preferences().error) notify(preferences().error!, "danger");
    } finally {
      togglePending.set(false);
    }
  };

  const applySaved = (saved: MemoryDto, isNew: boolean) => {
    const list = memories.data() ?? [];
    memories.set(
      isNew ? [saved, ...list] : list.map((item) => (item.id === saved.id ? saved : item)),
    );
    notify(isNew ? t("memory.added") : t("memory.updated"));
  };

  const editing = signal<MemoryDto | "new" | null>(null);
  const formContent = signal("");
  const formKind = signal("fact");
  const formScope = signal<MemoryScope>("account");
  const formProject = signal<string | null>(null);
  const formAssistant = signal<string | null>(null);
  const saving = signal(false);
  const formError = signal<string | null>(null);

  const openNativeEditor = (target: MemoryDto | "new") => {
    const subpage: NativeSubpage = {
      title: () => t(target === "new" ? "memory.add" : "memory.edit"),
      render: (back) => (
        <NativeMemoryEditor
          target={target}
          projects={() => projects.data() ?? []}
          bots={() => bots.data() ?? []}
          onSaved={applySaved}
          onBack={back}
        />
      ),
    };
    if (props.onPushNativePage) props.onPushNativePage(subpage);
    else standaloneStack?.push({ kind: "subpage", subpage });
  };

  const openCreate = () => {
    if (native) {
      openNativeEditor("new");
      return;
    }
    formContent.set("");
    formKind.set("fact");
    formScope.set("account");
    formProject.set(null);
    formAssistant.set(mainAssistantId());
    formError.set(null);
    editing.set("new");
  };
  const openEdit = (memory: MemoryDto) => {
    if (native) {
      openNativeEditor(memory);
      return;
    }
    formContent.set(memory.content);
    formKind.set(memory.kind);
    formScope.set(memory.scope);
    formProject.set(memory.project_id ?? null);
    formAssistant.set(memory.assistant_id ?? null);
    formError.set(null);
    editing.set(memory);
  };

  const canSave = () =>
    formContent().trim().length > 0 &&
    (editing() !== "new" ||
      formScope() === "account" ||
      (formScope() === "project" && formProject() !== null) ||
      (formScope() === "assistant" && formAssistant() !== null));

  const save = async () => {
    const target = editing();
    if (!target) return;
    const saved = await attempt({ busy: saving, error: formError }, async () => {
      if (target === "new") {
        return transport.post<MemoryDto>("/api/v1/memories", {
          content: formContent().trim(),
          scope: formScope(),
          kind: formKind(),
          ...(formScope() === "project" ? { project_id: formProject() } : {}),
          ...(formScope() === "assistant" ? { assistant_id: formAssistant() } : {}),
        });
      }
      return transport.patch<MemoryDto>(`/api/v1/memories/${enc(target.id)}`, {
        content: formContent().trim(),
        expected_updated_at: target.updated_at,
      });
    });
    if (!saved) return;
    applySaved(saved, target === "new");
    editing.set(null);
  };

  // ── Delete with Undo ───────────────────────────────────────────────────────
  const undo = signal<readonly UndoEntry[]>([]);
  const dropUndo = (id: string) => undo.set(undo().filter((entry) => entry.memory.id !== id));

  let disposed = false;
  cleanup(() => {
    disposed = true;
    for (const entry of undo()) clearTimeout(entry.timer);
  });

  const finalize = (memory: MemoryDto) => {
    dropUndo(memory.id);
    memories.set((memories.data() ?? []).filter((item) => item.id !== memory.id));
    setHidden(memory.id, false);
  };

  const removeMemory = async (memory: MemoryDto) => {
    if (hidden().has(memory.id)) return;
    setHidden(memory.id, true);
    try {
      await transport.delete(`/api/v1/memories/${enc(memory.id)}`);
    } catch (reason) {
      setHidden(memory.id, false);
      notifyError(reason);
      return;
    }
    if (disposed) return;
    const timer = setTimeout(() => finalize(memory), UNDO_WINDOW_MS);
    undo.set([...undo(), { memory, timer }]);
  };

  const restoreMemory = async (entry: UndoEntry) => {
    clearTimeout(entry.timer);
    dropUndo(entry.memory.id);
    try {
      const next = await transport.post<MemoryDto>(`/api/v1/memories/${enc(entry.memory.id)}/restore`, {});
      memories.set([next, ...(memories.data() ?? []).filter((item) => item.id !== next.id)]);
      setHidden(entry.memory.id, false);
    } catch (reason) {
      notifyError(reason);
      void memories.reload();
      setHidden(entry.memory.id, false);
    }
  };

  const latestUndo = () => undo()[undo().length - 1] ?? null;

  // ── Learned skills ─────────────────────────────────────────────────────────
  const skillToDelete = signal<LearnedSkillDto | null>(null);
  const skillBusy = signal(false);
  const skillError = signal<string | null>(null);
  const deleteSkill = async () => {
    const target = skillToDelete();
    if (!target) return;
    const ok = await attempt({ busy: skillBusy, error: skillError }, async () => {
      await transport.delete(`/api/v1/skills/learned/${enc(target.id)}`);
      return true;
    });
    if (ok) {
      skills.set((skills.data() ?? []).filter((item) => item.id !== target.id));
      skillToDelete.set(null);
    }
  };

  const projectName = (id?: string | null) => (projects.data() ?? []).find((p) => p.id === id)?.name;
  const assistantName = (id?: string | null) =>
    (bots.data() ?? []).find((bot) => bot.id === id)?.name ?? t("memory.assistant");

  const memoryHint = (memory: MemoryDto) => {
    const owner =
      memory.scope === "project"
        ? (projectName(memory.project_id) ?? t("memory.scope"))
        : memory.scope === "assistant"
          ? assistantName(memory.assistant_id)
          : null;
    return [memoryStamp(memory.updated_at ?? memory.created_at), owner, sourceLabel(memory.source)]
      .filter(Boolean)
      .join(" · ");
  };
  const editor = () => (
    <View class="gap-3">
      <InputField
        multiline
        autoFocus
        value={formContent()}
        accessibilityLabel={t("common.content")}
        placeholder={t("memory.placeholder")}
        inputClass="min-h-[96px]"
        onChange={({ value }) => formContent.set(value)}
      />
      <If when={editing() === "new"}>
        <View class="flex-row flex-wrap items-end gap-2">
          <SelectControl
            label={t("memory.kind")}
            value={formKind()}
            items={KINDS.slice(0, 2).map((kind) => ({ value: kind, title: kindLabel(kind) }))}
            onChange={(next) => {
              if (next) formKind.set(next);
            }}
          />
          <SelectControl
            label={t("memory.scope")}
            value={formScope()}
            items={SCOPES.map((scope) => ({ value: scope, title: scopeLabel(scope) }))}
            onChange={(next) => {
              if (next) formScope.set(next as MemoryScope);
            }}
          />
          <If when={formScope() === "project"}>
            <SelectControl
              label={t("projects.title")}
              value={formProject()}
              placeholder={t("bots.chooseProject")}
              items={(projects.data() ?? []).map((project) => ({ value: project.id, title: project.name }))}
              onChange={(next) => formProject.set(next)}
            />
          </If>
          <If when={formScope() === "assistant"}>
            <SelectControl
              label={t("memory.assistant")}
              value={formAssistant()}
              items={[
                ...(mainAssistantId()
                  ? [{ value: mainAssistantId() ?? "", title: t("memory.assistant") }]
                  : []),
                ...(bots.data() ?? []).map((bot) => ({ value: bot.id, title: bot.name })),
              ]}
              onChange={(next) => formAssistant.set(next)}
            />
          </If>
        </View>
      </If>
      <If when={formError()}>
        <Banner text={formError()} />
      </If>
      <View class="flex-row justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          label={t("common.cancel")}
          disabled={saving()}
          onPress={() => editing.set(null)}
        />
        <Button
          size="sm"
          variant="primary"
          label={t("common.save")}
          loading={saving()}
          disabled={!canSave()}
          onPress={() => void save()}
        />
      </View>
    </View>
  );

  const handleListBack = () => {
    if (props.onBack) props.onBack();
    else props.onNavigate({ page: "settings", section: "memory" });
  };
  const palette = () => legacyPalette(activeLook());

  const listScreen = () => (
    <View
      class={`flex-1 ${native ? "bg-sunken" : "bg-background"}`}
      style={native ? { paddingLeft: safeArea().left, paddingRight: safeArea().right, paddingBottom: safeArea().bottom } : undefined}
    >
      <If when={native}>
        <NativeSettingsHeader
          title={t("memory.title")}
          onBack={handleListBack}
          right={
            <NativeIconButton
              icon="plus"
              label={t("memory.add")}
              variant="glass"
              size={42}
              onPress={openCreate}
            />
          }
        />
      </If>
      <If when={!native && !props.embedded}>
        <View
          class="flex-row items-center gap-2 px-3 border-b border-border"
          style={{ height: safeArea().top + 48, paddingTop: safeArea().top }}
        >
          <IconButton
            icon="arrow-left"
            accessibilityLabel={t("common.back")}
            onPress={handleListBack}
          />
          <Text class="flex-1 text-[14px] font-semibold text-foreground">{t("memory.title")}</Text>
        </View>
      </If>
      <Scroll
        testID="memory-list-scroll"
        class="flex-1"
        contentClass={
          native
            ? "w-full max-w-[720px] self-center px-[18px] pt-4 pb-9"
            : `gap-3 w-full max-w-[760px] self-center ${props.embedded ? "py-0" : "p-4"}`
        }
        contentStyle={native ? { gap: nativeSettingsSpace("3") } : undefined}
        style={native ? undefined : { paddingBottom: props.embedded ? 0 : safeArea().bottom + 32 }}
        keyboardShouldPersistTaps="handled"
      >
        <If
          when={native}
          else={
            <View class="rounded-(--radius-panel) border border-border bg-raised px-4 py-3">
              <SwitchControl
                label={t("memory.enable")}
                description={t("memory.enableHint")}
                checked={preferences().account?.memory_enabled ?? true}
                disabled={!preferences().account}
                onChange={(enabled) => updateAccountPreferences({ memory_enabled: enabled })}
              />
            </View>
          }
        >
          <View
            class="flex-row items-center rounded-(--radius-panel) bg-raised"
            style={{
              borderWidth: nativeHairline(),
              borderColor: palette().colors.line,
              paddingHorizontal: nativeSettingsSpace("4"),
              minHeight: 52,
              gap: nativeSettingsSpace("3"),
            }}
          >
            <Icon name="brain" size={20} strokeWidth={1.8} tone="muted" />
            <Text class="flex-1 text-foreground" style={nativeSettingsText(palette().type.ui)}>
              {t("process.saveMemory")}
            </Text>
            <If when={toggleSaved.saved()}>
              <View accessibilityLiveRegion="polite">
                <Badge icon="check" label={t("settings.saved")} tone="success" />
              </View>
            </If>
            <SettingsSwitch
              accessibilityLabel={t("process.saveMemory")}
              checked={preferences().account?.memory_enabled ?? true}
              disabled={!preferences().account || togglePending()}
              onChange={(enabled) => void toggleMemoryEnabled(enabled)}
            />
          </View>
        </If>
        <If when={!native}>
          <View class="flex-row items-center gap-2 pt-2">
            <Text class="text-[14px] font-medium text-foreground">{t("memory.saved")}</Text>
            <Text class="text-xs text-muted-foreground">{memories.data()?.length ?? 0}</Text>
          </View>
        </If>
        <View class="flex-row items-center gap-2">
          <InputField
            class="flex-1 min-w-0"
            value={search()}
            placeholder={t("memory.search")}
            accessibilityLabel={t("memory.search")}
            leadingIcon="search"
            onChange={({ value }) => changeSearch(value)}
            trailing={
              <If when={search() !== ""}>
                <IconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel={t("nav.search.clear")}
                  onPress={() => changeSearch("")}
                />
              </If>
            }
          />
          <If when={!native}>
            <View class="relative">
              <IconButton
                icon="sliders"
                accessibilityLabel={t("memory.filter")}
                selected={filtering()}
                onPress={() => filtering.update((open) => !open)}
              />
              <If when={filtersActive()}>
                <View class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary" />
              </If>
            </View>
            <Button
              size="sm"
              variant="secondary"
              icon="plus"
              label={t("memory.add")}
              onPress={() => (editing() === "new" ? editing.set(null) : openCreate())}
            />
          </If>
        </View>
        <If
          when={native}
          else={
            <If when={filtering()}>
              <View class="flex-row flex-wrap items-end gap-2">
                <SelectControl
                  label={t("memory.scopeLabel")}
                  value={scopeFilter()}
                  items={scopeOptions()}
                  onChange={(next) => scopeFilter.set(next ?? "all")}
                />
                <SelectControl
                  label={t("memory.kind")}
                  value={kindFilter()}
                  items={kindOptions()}
                  onChange={(next) => kindFilter.set(next ?? "all")}
                />
                <Button size="sm" variant="ghost" label={t("common.reset")} onPress={resetFilters} />
              </View>
            </If>
          }
        >
          <View accessibilityLabel={t("memory.filter")} style={{ gap: nativeSettingsSpace("2") }}>
            <MemoryChips
              label={t("memory.kind")}
              options={kindOptions()}
              value={kindFilter()}
              onChange={(value) => kindFilter.set(value)}
            />
            <MemoryChips
              label={t("memory.scopeLabel")}
              options={scopeOptions()}
              value={scopeFilter()}
              onChange={(value) => scopeFilter.set(value)}
            />
            <If when={filtersActive()}>
              <Button
                size="sm"
                variant="ghost"
                label={t("memory.resetFilters")}
                class="self-end"
                onPress={resetFilters}
              />
            </If>
          </View>
        </If>
        <If when={!native && editing() === "new"}>
          <View class="rounded-(--radius-panel) border border-border bg-raised p-3">{editor()}</View>
        </If>
        <If
          when={native && search().trim() && memories.loading()}
          else={
            <AsyncView loader={memories} rows={4}>
              {() => (
                <If
                  when={visible().length > 0}
                  else={
                    <If when={editing() !== "new"}>
                      <EmptyState
                        icon={filtered() ? "search" : "brain"}
                        title={t(filtered() ? "memory.noResults" : "memory.empty")}
                        description={
                          native ? undefined : t(filtered() ? "memory.noResultsHint" : "memory.emptyHint")
                        }
                        action={
                          native && filtersActive() ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              label={t("memory.resetFilters")}
                              onPress={resetFilters}
                            />
                          ) : undefined
                        }
                      />
                    </If>
                  }
                >
                  <Section>
                    <Each of={visible()} key={(memory) => memory.id}>
                      {(memory) => {
                        const excerptOpen = signal(false);
                        const entries = () => [
                          {
                            id: "edit",
                            label: t("memory.edit"),
                            icon: "edit" as const,
                            onSelect: () => openEdit(memory()),
                          },
                          {
                            id: "delete",
                            label: t("memory.delete"),
                            icon: "trash" as const,
                            destructive: true,
                            onSelect: () => void removeMemory(memory()),
                          },
                        ];
                        return (
                          <View class={`group flex-row items-start gap-2 px-4 py-3.5 ${sectionDividerClass}`}>
                            <If
                              when={
                                !native &&
                                editing() !== null &&
                                editing() !== "new" &&
                                (editing() as MemoryDto).id === memory().id
                              }
                              else={
                                <>
                                  <View class="flex-1 min-w-0 gap-2">
                                    <If
                                      when={native}
                                      else={
                                        <Text class="text-[14px] text-foreground">
                                          {memory().content}
                                        </Text>
                                      }
                                    >
                                      <BaseButton
                                        accessibilityLabel={`${t("memory.edit")}: ${memory().content}`}
                                        onPress={() => openEdit(memory())}
                                      >
                                        <Text class="text-[14px] text-foreground">
                                          {memory().content}
                                        </Text>
                                      </BaseButton>
                                    </If>
                                    <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
                                      <Badge
                                        label={kindLabel(memory().kind)}
                                        tone={memory().kind === "preference" ? "accent" : "neutral"}
                                      />
                                      <Text class="text-[11px] text-muted-foreground">
                                        {memoryHint(memory())}
                                      </Text>
                                      <If when={memory().source_thread_id}>
                                        {(thread) => (
                                          <BaseButton
                                            class="flex-row items-center gap-1"
                                            onPress={() =>
                                              props.onNavigate({ page: "chat", threadId: thread() })
                                            }
                                          >
                                            <Text class="text-xs text-ink-2">
                                              {t("memory.sourceConversation")}
                                            </Text>
                                            <Icon name="external-link" size={12} tone="muted" />
                                          </BaseButton>
                                        )}
                                      </If>
                                    </View>
                                    <If when={memory().source_excerpt}>
                                      {(excerpt) => (
                                        <View class="gap-1.5">
                                          <BaseButton
                                            class="flex-row items-center gap-1 self-start"
                                            accessibilityState={{ expanded: excerptOpen() }}
                                            onPress={() => excerptOpen.update((open) => !open)}
                                          >
                                            <Text class="text-xs text-muted-foreground">
                                              {t("memory.sourceExcerpt")}
                                            </Text>
                                            <Icon
                                              name={excerptOpen() ? "chevron-up" : "chevron-down"}
                                              size={13}
                                              tone="muted"
                                            />
                                          </BaseButton>
                                          <If when={excerptOpen()}>
                                            <Text class="border-l border-border pl-3 text-[13px] text-ink-2">
                                              {excerpt()}
                                            </Text>
                                          </If>
                                        </View>
                                      )}
                                    </If>
                                  </View>
                                  <If
                                    when={native}
                                    else={
                                      <View
                                        class={`flex-row gap-1 ${platform.desktop ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity" : ""}`}
                                      >
                                        <IconButton
                                          icon="edit"
                                          size="sm"
                                          accessibilityLabel={t("memory.edit")}
                                          onPress={() => openEdit(memory())}
                                        />
                                        <IconButton
                                          icon="trash"
                                          size="sm"
                                          accessibilityLabel={t("memory.delete")}
                                          onPress={() => void removeMemory(memory())}
                                        />
                                      </View>
                                    }
                                  >
                                    <MenuButton
                                      accessibilityLabel={t("memory.options")}
                                      items={entries().map((entry) => ({
                                        id: entry.id,
                                        label: entry.label,
                                        destructive: entry.destructive,
                                        icon: entry.id === "edit" ? "pencil" : "trash",
                                      }))}
                                      onSelect={({ id }) =>
                                        entries()
                                          .find((entry) => entry.id === id)
                                          ?.onSelect()
                                      }
                                      class="h-11 w-11 items-center justify-center"
                                    >
                                      <Icon name="more-horizontal" size={20} tone="muted" />
                                    </MenuButton>
                                  </If>
                                </>
                              }
                            >
                              <View class="flex-1">{editor()}</View>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </Section>
                </If>
              )}
            </AsyncView>
          }
        >
          <View class="gap-3">
            <SkeletonRow lines={2} />
            <SkeletonRow lines={2} />
            <SkeletonRow lines={2} />
            <SkeletonRow lines={2} />
          </View>
        </If>
        <BaseButton
          class="min-h-[36px] flex-row self-start items-center gap-1.5"
          accessibilityState={{ expanded: showingLearnedSkills() }}
          onPress={() => showingLearnedSkills.update((open) => !open)}
        >
          <Text class="text-xs text-muted-foreground">{t("pages.memory.learnedSkills")}</Text>
          <Icon name={showingLearnedSkills() ? "chevron-up" : "chevron-down"} size={14} tone="muted" />
        </BaseButton>
        <If when={showingLearnedSkills()}>
          <View class="flex-row flex-wrap gap-2">
            <Each of={jobKinds(["queued", "leased"])} key={(kind) => kind}>
              {(kind) => (
                <StatusPill pulsing tone="accent" label={`${jobName(kind())} · ${t("admin.running")}`} />
              )}
            </Each>
            <Each of={jobKinds(["failed"])} key={(kind) => kind}>
              {(kind) => (
                <StatusPill tone="danger" label={`${jobName(kind())} · ${t("common.failed")}`} />
              )}
            </Each>
          </View>
          <Section
            title={t("pages.memory.learnedSkills")}
            description={t("pages.memory.learnedSkillsHint")}
          >
            <If
              when={skills.data()}
              else={
                <If when={skills.error()} else={<Row title={t("admin.loading")} />}>
                  {(message) => <Row icon="alert-circle" title={message()} />}
                </If>
              }
            >
              {(items) => (
                <If
                  when={items().length > 0}
                  else={<Row icon="sparkles" title={t("pages.memory.noLearnedSkills")} />}
                >
                  <Each of={items()} key={(skill) => skill.id}>
                    {(skill) => (
                      <Row
                        icon="sparkles"
                        title={skill().name}
                        hint={skill().description}
                        trailing={
                          <>
                            <If when={skill().verified_at}>
                              <Badge icon="check" tone="success" label={t("admin.validationPassed")} />
                            </If>
                            <IconButton
                              icon="trash"
                              size="sm"
                              accessibilityLabel={t("pages.memory.deleteSkill")}
                              onPress={() => {
                                skillError.set(null);
                                skillToDelete.set(skill());
                              }}
                            />
                          </>
                        }
                      />
                    )}
                  </Each>
                </If>
              )}
            </If>
          </Section>
        </If>
      </Scroll>

      <If when={latestUndo()}>
        {(entry) => (
          <View
            class="absolute left-4 right-4 items-center"
            style={{ bottom: native ? 16 : safeArea().bottom + 16 }}
          >
            <View class="flex-row items-center gap-3 w-full max-w-[380px] rounded-(--radius-panel) bg-popover border border-border px-3.5 py-2.5">
              <Icon name="trash" size={15} tone="muted" />
              <Text class="flex-1 text-[13px] text-popover-foreground">{t("memory.deleted")}</Text>
              <Button
                size="sm"
                variant="secondary"
                label={t("common.undo")}
                onPress={() => void restoreMemory(entry())}
              />
            </View>
          </View>
        )}
      </If>

      <ConfirmDialog
        open={skillToDelete() !== null}
        destructive
        loading={skillBusy()}
        title={t("admin.deleteSkillQuestion")}
        description={skillError() ?? skillToDelete()?.name}
        confirmLabel={t("common.delete")}
        onConfirm={() => void deleteSkill()}
        onClose={() => skillToDelete.set(null)}
      />
    </View>
  );

  if (standaloneStack) {
    const popIfTop = (target: StandaloneMemoryRoute) => {
      const routes = standaloneStack.routes();
      if (routes[routes.length - 1] === target) standaloneStack.pop();
    };
    return (
      <NavStack state={standaloneStack} class="flex-1">
        {(route) => {
          const isList = route === "list";
          const back = () => (isList ? handleListBack() : popIfTop(route));
          return (
            <NavPage
              class="flex-1 bg-sunken"
              headerVisible={false}
              popOnBack={!isList}
              popOnSwipe={!isList}
              onBackPress={isList ? handleListBack : undefined}
              animation={isList || settingsMotionReduced() ? "none" : "slide"}
            >
              <SettingsPresentation.Provider value={{ mode: "native" }}>
                {isList ? (
                  listScreen()
                ) : (
                  <View
                    class="flex-1 bg-sunken"
                    style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right, paddingBottom: safeArea().bottom }}
                  >
                    <NativeSettingsHeader
                      title={route.subpage.title()}
                      onBack={back}
                      right={route.subpage.right?.()}
                    />
                    <Scroll
                      class="flex-1"
                      contentClass="w-full max-w-[720px] self-center px-[18px] pt-4 pb-9"
                      contentStyle={{ gap: nativeSettingsSpace("6") }}
                      keyboardShouldPersistTaps="handled"
                    >
                      {route.subpage.render(back)}
                    </Scroll>
                  </View>
                )}
              </SettingsPresentation.Provider>
            </NavPage>
          );
        }}
      </NavStack>
    );
  }

  return native ? (
    <SettingsPresentation.Provider value={{ mode: "native" }}>{listScreen()}</SettingsPresentation.Provider>
  ) : (
    listScreen()
  );
}

function NativeMemoryEditor(props: {
  target: MemoryDto | "new";
  projects: () => ProjectDto[];
  bots: () => BotOption[];
  onSaved: (memory: MemoryDto, isNew: boolean) => void;
  onBack: () => void;
}) {
  const existing = props.target === "new" ? null : props.target;
  const isNew = existing === null;
  const content = signal(existing ? existing.content : "");
  const kind = signal(existing ? existing.kind : "fact");
  const scope = signal<MemoryScope>(existing ? existing.scope : "account");
  const projectId = signal<string | null>(existing?.project_id ?? null);
  const assistantId = signal<string | null>(
    existing ? (existing.assistant_id ?? null) : (mainAssistantId() ?? props.bots()[0]?.id ?? null),
  );
  const saving = signal(false);
  const error = signal<string | null>(null);
  const palette = () => legacyPalette(activeLook());

  let active = true;
  cleanup(() => {
    active = false;
  });

  const canSave = () =>
    content().trim().length > 0 &&
    (!isNew ||
      scope() === "account" ||
      (scope() === "project" && projectId() !== null) ||
      (scope() === "assistant" && assistantId() !== null));

  const save = async () => {
    if (saving() || !canSave()) return;
    const saved = await attempt({ busy: saving, error }, async () => {
      if (props.target === "new") {
        return transport.post<MemoryDto>("/api/v1/memories", {
          content: content().trim(),
          scope: scope(),
          kind: kind(),
          ...(scope() === "project" ? { project_id: projectId() } : {}),
          ...(scope() === "assistant" ? { assistant_id: assistantId() } : {}),
        });
      }
      return transport.patch<MemoryDto>(`/api/v1/memories/${enc(props.target.id)}`, {
        content: content().trim(),
        expected_updated_at: props.target.updated_at,
      });
    });
    if (!saved) return;
    props.onSaved(saved, isNew);
    if (active) props.onBack();
  };

  const assistantChoices = () => [
    ...(mainAssistantId() ? [{ id: mainAssistantId()!, name: t("memory.assistant") }] : []),
    ...props.bots(),
  ];

  return (
    <View style={{ gap: nativeSettingsSpace("4") }}>
      <InputField
        multiline
        autoFocus
        value={content()}
        label={t("common.content")}
        accessibilityLabel={t("common.content")}
        placeholder={t("memory.placeholder")}
        inputClass="min-h-[152px]"
        onChange={({ value }) => content.set(value)}
      />
      <If when={isNew}>
        <View style={{ gap: nativeSettingsSpace("2") }}>
          <Text class="text-muted-foreground" style={nativeSettingsText(palette().type.sm)}>
            {t("memory.kind")}
          </Text>
          <View class="flex-row flex-wrap" style={{ gap: nativeSettingsSpace("2") }}>
            <Each of={KINDS.slice(0, 2)} key={(item) => item}>
              {(item) => (
                <MemoryChip
                  label={kindLabel(item())}
                  selected={kind() === item()}
                  onPress={() => kind.set(item())}
                />
              )}
            </Each>
          </View>
        </View>
        <View style={{ gap: nativeSettingsSpace("2") }}>
          <Text class="text-muted-foreground" style={nativeSettingsText(palette().type.sm)}>
            {t("memory.scopeLabel")}
          </Text>
          <View class="flex-row flex-wrap" style={{ gap: nativeSettingsSpace("2") }}>
            <MemoryChip
              label={t("memory.personal")}
              selected={scope() === "account"}
              onPress={() => {
                scope.set("account");
                projectId.set(null);
              }}
            />
            <Each of={props.projects()} key={(project) => project.id}>
              {(project) => (
                <MemoryChip
                  label={project().name}
                  selected={scope() === "project" && projectId() === project().id}
                  onPress={() => {
                    scope.set("project");
                    projectId.set(project().id);
                  }}
                />
              )}
            </Each>
            <If when={assistantChoices().length > 0}>
              <MemoryChip
                label={t("memory.assistant")}
                selected={scope() === "assistant"}
                onPress={() => {
                  scope.set("assistant");
                  projectId.set(null);
                  if (!assistantId()) assistantId.set(assistantChoices()[0]?.id ?? null);
                }}
              />
            </If>
          </View>
          <If when={scope() === "assistant" && assistantChoices().length > 1}>
            <View class="flex-row flex-wrap" style={{ gap: nativeSettingsSpace("2") }}>
              <Each of={assistantChoices()} key={(choice) => choice.id}>
                {(choice) => (
                  <MemoryChip
                    label={choice().name}
                    selected={assistantId() === choice().id}
                    onPress={() => assistantId.set(choice().id)}
                  />
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
      <Banner text={error()} />
      <Button
        size="md"
        variant="primary"
        label={t("common.save")}
        loading={saving()}
        disabled={!canSave()}
        onPress={() => void save()}
      />
    </View>
  );
}

function MemoryChip(props: { label: string; selected: boolean; onPress: () => void }): JSX.Element {
  const palette = () => legacyPalette(activeLook());
  return (
    <BaseButton
      selected={props.selected}
      accessibilityLabel={props.label}
      class={`min-h-[32px] justify-center rounded-(--radius-pill) px-3 ${props.selected ? "bg-hover" : "active:bg-hover"}`}
      style={{
        borderWidth: nativeHairline(),
        borderColor: props.selected ? palette().colors.lineStrong : palette().colors.line,
      }}
      onPress={props.onPress}
    >
      <Text
        class={props.selected ? "text-foreground" : "text-muted-foreground"}
        style={nativeSettingsText(palette().type.sm, props.selected ? "medium" : "regular")}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}

function MemoryChips(props: {
  label: string;
  options: { value: string; title: string }[];
  value: string;
  onChange: (value: string) => void;
}): JSX.Element {
  return (
    <Scroll
      horizontal
      scrollbar={false}
      accessibilityLabel={props.label}
      keyboardShouldPersistTaps="handled"
      contentClass="flex-row items-center gap-2"
    >
      <Each of={props.options} key={(option) => option.value}>
        {(option) => (
          <MemoryChip
            label={option().title}
            selected={props.value === option().value}
            onPress={() => props.onChange(option().value)}
          />
        )}
      </Each>
    </Scroll>
  );
}
