import {
  Picker,
  Scroll,
  Text,
  View,
  cleanup,
  effect,
  platform,
  safeArea,
  signal,
  untracked,
  windowSize,
  type JSX,
} from "nsh";
import { Button as BaseButton, MenuButton } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import {
  Button,
  ConfirmDialog,
  DocumentViewer,
  Icon,
  IconButton,
  InputField,
  OchiMenu,
  OchiSheet,
  SwitchControl,
  type DocumentArtifact,
} from "../ui";
import { fileInfo } from "../ui/MediaViewers";
import { lookMetrics, transport } from "../lib/state";
import { artifactDownloadUrl, downloadSameOriginUrl } from "../lib/transfer";
import { errorText } from "../lib/async";
import { isCompactWidth, watchRequest } from "./bots/kit";
import { ChatPage } from "./ChatPage";
import { ProjectChats } from "./ProjectChats";
import type { AppRoute, PageComponentProps } from "./routeTypes";
import {
  type ArtifactDto,
  type BotAccessDto,
  type BotSummaryDto,
  type ProjectDetailDto,
  type ProjectDto,
} from "./settings/api";
import { enc, type Page } from "../lib/transport";
import {
  AsyncView,
  Banner,
  FormDialog,
  Pad,
  Row,
  Section,
  attempt,
  createLoader,
  notify,
  notifyError,
} from "./settings/kit";

export type ProjectsRoute = Extract<AppRoute, { page: "projects" }>;

type Navigation = Omit<PageComponentProps<ProjectsRoute>, "route" | "activeId">;
const native = platform.os === "ios" || platform.os === "android";
function projectConversationCount(count: number) {
  if (native) return t(count === 1 ? "chat.count.one" : "chat.count.other", { count });
  return t(count === 1 ? "projects.conversationCount.one" : "projects.conversationCount.other", { count });
}

function ProjectPageFrame(props: {
  title: string;
  actions?: JSX.Element;
  onBack?: () => void;
  onMenu: () => void;
  children: JSX.Element;
}) {
  return (
    <View class="flex-1 bg-background">
      <View
        class={`flex-row items-center px-3 ${native ? "gap-2" : "gap-1"}`}
        style={{ height: safeArea().top + (native ? 52 : 52 * lookMetrics().density), paddingTop: safeArea().top }}
      >
        <If
          when={props.onBack}
          else={
            <If when={native || isCompactWidth()}>
              <IconButton
                icon={native ? "chevron-left" : "menu"}
                accessibilityLabel={t(native ? "common.back" : "chat.openSidebar")}
                onPress={props.onMenu}
              />
            </If>
          }
        >
          <IconButton
            icon="arrow-left"
            accessibilityLabel={t("projects.all")}
            onPress={() => props.onBack?.()}
          />
        </If>
        <Text role="header" accessibilityLevel={1} class="flex-1 min-w-0 text-[14px] font-semibold text-foreground truncate"
          style={native ? undefined : {
            marginHorizontal: 4,
            fontSize: lookMetrics().fontSize.ui,
            lineHeight: lookMetrics().fontSize.ui * 1.3,
            fontWeight: 550,
          }}
        >{props.title}</Text>
        {props.actions}
      </View>
      <Scroll
        class="flex-1"
        contentClass={`w-full max-w-[800px] self-center ${native ? "px-3 pt-4" : windowSize().width <= 760 ? "px-3 pt-6" : "px-6 pt-8"}`}
        style={{ paddingBottom: safeArea().bottom + 24 }}
      >
        {props.children}
      </Scroll>
    </View>
  );
}

// ── Create / edit dialog ─────────────────────────────────────────────────────

function ProjectEditor(props: {
  open: boolean;
  project: ProjectDto | null;
  onClose: () => void;
  onSaved: (project: ProjectDto) => void;
}) {
  const name = signal("");
  const instructions = signal("");
  const saving = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    if (!props.open) return;
    untracked(() => {
      name.set(props.project?.name ?? "");
      instructions.set(props.project?.instructions ?? "");
      error.set(null);
    });
  });

  const save = async () => {
    if (saving() || !name().trim()) return;
    const body = {
      name: name().trim(),
      instructions: instructions(),
    };
    const saved = await attempt({ busy: saving, error }, () =>
      props.project
        ? transport.patch<ProjectDto>(`/api/v1/projects/${enc(props.project.id)}`, body)
        : transport.post<ProjectDto>("/api/v1/projects", body),
    );
    if (saved) {
      props.onSaved(saved);
      props.onClose();
    }
  };

  const fields = () => (
    <>
      <InputField
        label={t("common.name")}
        value={name()}
        autoFocus
        onChange={({ value }) => name.set(value)}
      />
      <InputField
        multiline
        label={t("projects.instructions")}
        value={instructions()}
        inputClass="min-h-[96px]"
        onChange={({ value }) => instructions.set(value)}
      />
    </>
  );
  if (native) {
    return (
      <OchiSheet
        open={props.open}
        title={t(props.project ? "projects.settings" : "projects.create")}
        onClose={props.onClose}
        popupStyle={{ height: Math.min(460, Math.max(0, windowSize().height - safeArea().top)) }}
      >
        <Scroll class="flex-1" contentClass="gap-3" style={{ paddingBottom: safeArea().bottom + 16 }}>
          {fields()}
          <If when={error()}>
            <Banner text={error()} />
          </If>
          <Button
            variant="primary"
            label={t("common.save")}
            disabled={!name().trim()}
            loading={saving()}
            onPress={() => void save()}
          />
        </Scroll>
      </OchiSheet>
    );
  }
  return (
    <FormDialog
      open={props.open}
      title={t(props.project ? "projects.settings" : "projects.create")}
      saving={saving()}
      saveDisabled={!name().trim()}
      error={error()}
      onSave={() => void save()}
      onClose={props.onClose}
    >
      {fields()}
    </FormDialog>
  );
}

// ── Bot file grants ──────────────────────────────────────────────────────────

interface GrantTarget {
  project: ProjectDto;
  file: ArtifactDto;
}

/** Per-file Bot read grants. Copies a Bot already read into its Computer stay there. */
function GrantsDialog(props: { target: GrantTarget | null; onClose: () => void }) {
  const bots = signal<BotSummaryDto[]>([]);
  const granted = signal<ReadonlySet<string>>(new Set());
  const loading = signal(false);
  const error = signal<string | null>(null);
  const pending = signal<ReadonlySet<string>>(new Set());

  watchRequest(
    () => props.target,
    async (target, abort) => {
      bots.set([]);
      granted.set(new Set());
      error.set(null);
      loading.set(Boolean(target));
      if (!target) return;
      try {
        const list = (await transport.getList<BotSummaryDto>("/api/v1/bots", abort)).filter((bot) => !bot.archived_at);
        const access = await Promise.all(
          list.map(
            async (bot) =>
              [
                bot.id,
                await transport.get<BotAccessDto>(`/api/v1/bots/${enc(bot.id)}/access`, abort),
              ] as const,
          ),
        );
        if (abort.aborted) return;
        bots.set(list);
        granted.set(
          new Set(
            access
              .filter(([, value]) =>
                (value.files ?? []).some(
                  (grant) => grant.artifact_id === target.file.id && grant.project_id === target.project.id,
                ),
              )
              .map(([id]) => id),
          ),
        );
      } catch (reason) {
        if (!abort.aborted) error.set(errorText(reason));
      } finally {
        if (!abort.aborted) loading.set(false);
      }
    },
  );

  const toggle = async (bot: BotSummaryDto, enabled: boolean) => {
    const target = props.target;
    if (!target || pending().has(bot.id)) return;
    pending.set(new Set([...pending(), bot.id]));
    try {
      await transport.requestJson(
        "PUT",
        `/api/v1/bots/${enc(bot.id)}/projects/${enc(target.project.id)}/files/${enc(target.file.id)}`,
        { body: { enabled } },
      );
      if (props.target !== target) return;
      const next = new Set(granted());
      if (enabled) next.add(bot.id);
      else next.delete(bot.id);
      granted.set(next);
    } catch (reason) {
      notifyError(reason);
    } finally {
      const next = new Set(pending());
      next.delete(bot.id);
      pending.set(next);
    }
  };

  return (
    <FormDialog
      open={props.target !== null}
      title={props.target?.file.name ?? ""}
      description={t("bots.accessNote")}
      error={error()}
      onClose={props.onClose}
    >
      <If
        when={bots().length > 0}
        else={
          <Text class="text-xs text-muted-foreground">
            {loading() ? t("admin.loading") : t("pages.projects.noBots")}
          </Text>
        }
      >
        <Each of={bots()} key={(bot) => bot.id}>
          {(bot) => (
            <SwitchControl
              label={bot().name}
              accessibilityLabel={t("bots.shareFile", { name: props.target?.file.name ?? "" })}
              checked={granted().has(bot().id)}
              disabled={pending().has(bot().id)}
              onChange={(enabled) => void toggle(bot(), enabled)}
            />
          )}
        </Each>
      </If>
    </FormDialog>
  );
}

// ── Project detail ───────────────────────────────────────────────────────────

const TEXT_KINDS = new Set(["code", "markdown", "csv", "html", "svg", "text"]);

function ProjectDetail(props: { projectId: string } & Navigation) {
  const detail = createLoader((signal) =>
    transport.get<ProjectDetailDto>(`/api/v1/projects/${enc(props.projectId)}`, signal),
  );
  const files = createLoader((signal) =>
    transport.getList<ArtifactDto>(`/api/v1/projects/${enc(props.projectId)}/files`, signal),
  );

  const editing = signal(false);
  const instructionsOpen = signal(false);
  const searching = signal(false);
  const query = signal("");
  const filesOpen = signal(false);
  let focusComposer: (() => void) | undefined;
  const closeSearch = () => {
    query.set("");
    searching.set(false);
  };
  const openThread = (threadId: string) => props.onNavigate({ page: "chat", threadId });
  effect(() => {
    if (platform.os !== "android" || !searching()) return;
    return BackHandler.on("press", () => {
      closeSearch();
      return true;
    });
  });
  const confirmDelete = signal(false);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const uploading = signal(false);
  const uploadError = signal<string | null>(null);
  const fileToRemove = signal<ArtifactDto | null>(null);
  const removing = signal(false);
  const grantTarget = signal<GrantTarget | null>(null);
  const viewer = signal<DocumentArtifact | null>(null);
  let viewerObjectUrl: string | null = null;
  let viewerRequest: AbortController | null = null;

  const releaseViewerUrl = () => {
    if (viewerObjectUrl) {
      URL.revokeObjectURL(viewerObjectUrl);
      viewerObjectUrl = null;
    }
  };

  const closeViewer = () => {
    viewerRequest?.abort();
    viewerRequest = null;
    releaseViewerUrl();
    viewer.set(null);
  };

  cleanup(() => {
    viewerRequest?.abort();
    releaseViewerUrl();
  });

  const openFile = async (file: ArtifactDto) => {
    closeViewer();
    const request = new AbortController();
    viewerRequest = request;
    const base: DocumentArtifact = {
      id: file.id,
      name: file.name,
      mime_type: file.mime_type,
      url: file.url,
      version: file.version,
      size_label: OchiInfo.formatBytes(file.size),
    };
    viewer.set(base);
    try {
      const { kind } = fileInfo(file.name, file.mime_type);
      if (kind === "image") {
        const { bytes, contentType } = await transport.downloadBytes(file.url, request.signal);
        if (request.signal.aborted) return;
        viewerObjectUrl = URL.createObjectURL(
          new Blob([bytes], { type: contentType }),
        );
        viewer.set({ ...base, kind, url: viewerObjectUrl });
      } else if (TEXT_KINDS.has(kind)) {
        const { bytes } = await transport.downloadBytes(file.url, request.signal);
        if (request.signal.aborted) return;
        viewer.set({
          ...base,
          kind: kind === "text" ? "code" : kind,
          content: new TextDecoder().decode(bytes),
        });
      } else {
        viewer.set({ ...base, kind });
      }
    } catch (reason) {
      if (request.signal.aborted) return;
      notifyError(reason);
      closeViewer();
    }
  };

  const upload = async () => {
    if (uploading()) return;
    const picked = await Picker.pickFiles({ multiple: true });
    if (uploading() || picked.length === 0) return;
    await attempt({ busy: uploading, error: uploadError }, async () => {
      for (const item of picked) {
        if (item.status !== "read" || !item.file) {
          throw new Error(t("error.fileTooLarge"));
        }
        const bytes = new Uint8Array(await item.file.arrayBuffer());
        await transport.uploadFile<ArtifactDto>(`/api/v1/projects/${enc(props.projectId)}/files`, {
          name: item.name,
          bytes,
          mimeType: item.type,
        });
      }
      return true;
    });
    await files.reload();
  };

  const removeFile = async () => {
    const target = fileToRemove();
    if (!target) return;
    removing.set(true);
    try {
      await transport.delete(`/api/v1/projects/${enc(props.projectId)}/files/${enc(target.id)}`);
      files.set((files.data() ?? []).filter((file) => file.id !== target.id));
      fileToRemove.set(null);
    } catch (reason) {
      notifyError(reason);
    } finally {
      removing.set(false);
    }
  };

  const confirmRemoval = () => {
    deleteError.set(null);
    confirmDelete.set(true);
  };
  const deleteProject = async () => {
    const ok = await attempt({ busy: deleting, error: deleteError }, async () => {
      await transport.delete(`/api/v1/projects/${enc(props.projectId)}`);
      return true;
    });
    if (ok) {
      confirmDelete.set(false);
      props.onRefreshSidebarData();
      props.onNavigate({ page: "projects", projectId: null });
    }
  };

  const downloadable = platform.os === "web";

  return (
    <>
      <ProjectPageFrame
        title={native ? (detail.data()?.name ?? t("projects.title")) : t("projects.title")}
        onBack={
          native ? props.onToggleSidebar : () => props.onNavigate({ page: "projects", projectId: null })
        }
        onMenu={props.onToggleSidebar}
        actions={
          <If when={detail.data()}>
            <If
              when={native}
              else={
                <OchiMenu
                  align="end"
                  trigger={<IconButton icon="more-horizontal" accessibilityLabel={t("projects.manage")} />}
                  entries={[
                    {
                      id: "edit",
                      icon: "edit",
                      label: t("projects.settings"),
                      onSelect: () => editing.set(true),
                    },
                    { kind: "separator" },
                    {
                      id: "delete",
                      icon: "trash",
                      label: t("projects.delete"),
                      destructive: true,
                      onSelect: confirmRemoval,
                    },
                  ]}
                />
              }
            >
              <MenuButton
                class="h-11 w-11 items-center justify-center"
                accessibilityLabel={t("projects.manage")}
                items={[
                  { id: "edit", label: t("projects.settings"), icon: "pencil" },
                  { id: "delete", label: t("projects.delete"), icon: "trash", destructive: true },
                ]}
                onSelect={({ id }) => (id === "edit" ? editing.set(true) : confirmRemoval())}
              >
                <Icon name="more-horizontal" size={21} />
              </MenuButton>
            </If>
          </If>
        }
      >
        <AsyncView loader={detail} rows={4}>
          {(project) => {
            const composer = () => (
              <ChatPage
                {...props}
                route={{ page: "chat", projectId: project().id }}
                activeId={null}
                projectComposer
                projectComposerRef={(focus) => {
                  focusComposer = focus;
                }}
              />
            );
            const newChat = () => focusComposer?.();
            return (
              <View class="gap-3">
                <View class={`flex-row items-center gap-2 pt-2 pb-4 ${native ? "" : "justify-center"}`}>
                  <If when={native}>
                    <Icon name="folder" size={25} tone="muted" />
                  </If>
                  <Text class="text-[24px] font-semibold text-foreground">{project().name}</Text>
                </View>
                <If when={!native}>{composer()}</If>
                <If when={project().instructions}>
                  {(instructions) => (
                    <If
                      when={native}
                      else={
                        <View class="self-start max-w-full">
                          <BaseButton
                            class="min-h-[32px] flex-row items-center gap-1.5"
                            accessibilityState={{ expanded: instructionsOpen() }}
                            onPress={() => instructionsOpen.update((open) => !open)}
                          >
                            <Text class="text-xs text-muted-foreground">{t("projects.instructions")}</Text>
                            <Icon
                              name={instructionsOpen() ? "chevron-up" : "chevron-down"}
                              size={14}
                              tone="muted"
                            />
                          </BaseButton>
                          <If when={instructionsOpen()}>
                            <Text class="border-l border-border pl-3 py-2 text-[13px] text-foreground">
                              {instructions()}
                            </Text>
                          </If>
                        </View>
                      }
                    >
                      <View class="flex-row items-center px-3 gap-1.5 bg-sunken rounded-(--radius-panel)">
                        <BaseButton
                          class="flex-1 min-w-0 gap-1 py-2"
                          accessibilityState={{ expanded: instructionsOpen() }}
                          onPress={() => instructionsOpen.update((open) => !open)}
                        >
                          <View class="flex-row items-center gap-2">
                            <Text class="flex-1 text-xs font-medium text-muted-foreground">
                              {t("projects.instructions")}
                            </Text>
                            <Icon
                              name={instructionsOpen() ? "chevron-up" : "chevron-down"}
                              size={14}
                              tone="muted"
                            />
                          </View>
                          <Text class={`text-[13px] text-ink-2 ${instructionsOpen() ? "" : "line-clamp-2"}`}>
                            {instructions()}
                          </Text>
                        </BaseButton>
                        <IconButton
                          icon="edit"
                          size="sm"
                          accessibilityLabel={t("projects.edit")}
                          onPress={() => editing.set(true)}
                        />
                      </View>
                    </If>
                  )}
                </If>
                <If when={native}>{composer()}</If>
                <View class="mt-3 flex-row items-center gap-2">
                  <Text class="text-[14px] font-medium text-foreground">{t("chat.conversations")}</Text>
                  <Text class="flex-1 text-xs text-muted-foreground">
                    {project().thread_count ?? project().threads?.length ?? 0}
                  </Text>
                  <If
                    when={!native && searching()}
                    else={
                      <IconButton
                        icon="search"
                        size="sm"
                        accessibilityLabel={t("projects.searchConversations")}
                        onPress={() => searching.set(true)}
                      />
                    }
                  >
                    <InputField
                      class="max-w-[175px]"
                      leadingIcon="search"
                      autoFocus
                      value={query()}
                      accessibilityLabel={t("projects.searchConversations")}
                      placeholder={t("projects.searchConversations")}
                      onChange={({ value }) => query.set(value)}
                      trailing={
                        <IconButton
                          icon="x"
                          size="sm"
                          accessibilityLabel={t("common.closeSearch")}
                          onPress={closeSearch}
                        />
                      }
                    />
                  </If>
                  <IconButton
                    icon="edit"
                    size="sm"
                    accessibilityLabel={t("projects.newConversation")}
                    onPress={newChat}
                  />
                </View>
                <ProjectChats
                  projectId={project().id}
                  native={native}
                  query={native ? undefined : query()}
                  onOpen={openThread}
                />
                <BaseButton
                  class="mt-2 min-h-[36px] flex-row self-start items-center gap-1.5"
                  accessibilityState={{ expanded: filesOpen() }}
                  onPress={() => filesOpen.update((open) => !open)}
                >
                  <Text class="text-xs text-muted-foreground">{t("bots.projectFiles")}</Text>
                  <Icon name={filesOpen() ? "chevron-up" : "chevron-down"} size={14} tone="muted" />
                </BaseButton>
                <If when={filesOpen()}>
                  <Section
                    title={t("bots.projectFiles")}
                    trailing={
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="upload"
                        label={t("composer.uploadFile")}
                        loading={uploading()}
                        loadingLabel={t("admin.uploadingEllipsis")}
                        onPress={() => void upload()}
                      />
                    }
                  >
                    <If
                      when={files.data()}
                      else={
                        <If when={files.error()} else={<Row title={t("admin.loading")} />}>
                          {(message) => <Row icon="alert-circle" title={message()} />}
                        </If>
                      }
                    >
                      {(items) => (
                        <If
                          when={items().length > 0}
                          else={<Row icon="file" title={t("bots.noProjectFiles")} />}
                        >
                          <Each of={items()} key={(file) => file.id}>
                            {(file) => (
                              <Row
                                icon="file-text"
                                title={file().name}
                                hint={`${OchiInfo.formatBytes(file().size)}${file().version ? ` · v${file().version}` : ""}`}
                                accessibilityLabel={t("files.openNamed", { name: file().name })}
                                onPress={() => void openFile(file())}
                                trailing={
                                  <>
                                    <IconButton
                                      icon="bot"
                                      size="sm"
                                      accessibilityLabel={t("pages.projects.fileAccess")}
                                      onPress={() => grantTarget.set({ project: project(), file: file() })}
                                    />
                                    <IconButton
                                      icon="trash"
                                      size="sm"
                                      accessibilityLabel={t("files.removeNamed", { name: file().name })}
                                      onPress={() => fileToRemove.set(file())}
                                    />
                                  </>
                                }
                              />
                            )}
                          </Each>
                        </If>
                      )}
                    </If>
                    <If when={uploadError()}>
                      <Pad class="py-2">
                        <Banner text={uploadError()} />
                      </Pad>
                    </If>
                  </Section>
                </If>

                <ProjectEditor
                  open={editing()}
                  project={project()}
                  onClose={() => editing.set(false)}
                  onSaved={(saved) => {
                    detail.set({ ...project(), ...saved });
                    props.onRefreshSidebarData();
                  }}
                />
                <GrantsDialog target={grantTarget()} onClose={() => grantTarget.set(null)} />
              </View>
            );
          }}
        </AsyncView>
      </ProjectPageFrame>
      <If when={native && searching()}>
        <View
          class="absolute inset-0 bg-background"
          style={{ paddingTop: safeArea().top, paddingBottom: safeArea().bottom }}
        >
          <View class="flex-row items-center gap-2 px-3 py-2">
            <IconButton
              icon="chevron-left"
              accessibilityLabel={t("common.closeSearch")}
              onPress={closeSearch}
            />
            <InputField
              class="flex-1 min-w-0"
              leadingIcon="search"
              autoFocus
              value={query()}
              accessibilityLabel={t("projects.searchConversations")}
              placeholder={t("projects.searchConversations")}
              onChange={({ value }) => query.set(value)}
            />
          </View>
          <Scroll class="flex-1" contentClass="max-w-[800px] w-full self-center px-4 py-2">
            <ProjectChats projectId={props.projectId} native query={query()} onOpen={openThread} />
          </Scroll>
        </View>
      </If>

      <DocumentViewer
        open={viewer() !== null}
        artifact={viewer()}
        onClose={closeViewer}
        onDownload={
          downloadable
            ? (artifact) => {
                const sourceUrl = files.data()?.find((file) => file.id === artifact.id)?.url ?? artifact.url;
                const target = artifactDownloadUrl(sourceUrl);
                if (!target) {
                  notifyError(new Error(t("error.download")));
                  return;
                }
                void downloadSameOriginUrl(target, artifact.name).catch(notifyError);
              }
            : undefined
        }
      />

      <ConfirmDialog
        open={confirmDelete()}
        destructive
        loading={deleting()}
        title={t("projects.deleteConfirm")}
        description={deleteError() ?? t("nav.sidebar.deleteBody", { title: detail.data()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void deleteProject()}
        onClose={() => confirmDelete.set(false)}
      />
      <ConfirmDialog
        open={fileToRemove() !== null}
        destructive
        loading={removing()}
        title={t("files.remove")}
        description={t("nav.sidebar.deleteBody", { title: fileToRemove()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void removeFile()}
        onClose={() => fileToRemove.set(null)}
      />
    </>
  );
}

// ── Project list ─────────────────────────────────────────────────────────────

function ProjectList(props: Navigation) {
  const projects = createLoader((signal) => transport.getList<ProjectDto>("/api/v1/projects", signal));
  const creating = signal(false);

  return (
    <ProjectPageFrame
      title={t("projects.title")}
      onMenu={props.onToggleSidebar}
      actions={
        native ? (
          <IconButton
            icon="plus"
            accessibilityLabel={t("projects.create")}
            onPress={() => creating.set(true)}
          />
        ) : (
          <Button
            size="sm"
            variant="secondary"
            accessibilityLabel={t("projects.create")}
            class="bg-raised"
            style={{ height: windowSize().width <= 760 ? 44 : 32 * lookMetrics().density, paddingHorizontal: 12 }}
            onPress={() => creating.set(true)}
          >
            <Icon name="plus" size={16} />
            <Text class="font-medium text-foreground" style={{ fontSize: lookMetrics().fontSize.ui }}>
              {t("projects.create")}
            </Text>
          </Button>
        )
      }
    >
      <AsyncView loader={projects} rows={4}>
        {(items) => (
          <If
            when={items().length > 0}
            else={
              <View class="min-h-[96px] items-center justify-center gap-3">
                <Icon name="folder" size={26} tone="muted" />
                <Text class="text-[13px] text-muted-foreground">{t("projects.empty")}</Text>
              </View>
            }
          >
            <View class={native ? "" : "border-t border-border"}>
              <Each of={items()} key={(project) => project.id}>
                {(project) => (
                  <BaseButton
                    class={`flex-row items-center gap-3 border-b border-border px-1 py-3 hover:bg-hover ${native ? "min-h-[68px]" : "min-h-[64px]"}`}
                    onPress={() => props.onNavigate({ page: "projects", projectId: project().id })}
                  >
                    <View
                      class={
                        native
                          ? "h-10 w-10 items-center justify-center rounded-(--radius-panel) bg-sunken"
                          : ""
                      }
                    >
                      <Icon name="folder" size={native ? 20 : 16} tone="muted" />
                    </View>
                    <View class="flex-1 gap-1 min-w-0">
                      <Text class="text-[15px] font-medium text-foreground truncate"
                        style={native ? undefined : { fontSize: lookMetrics().fontSize.prose, lineHeight: 24 }}>
                        {project().name}
                      </Text>
                      <Text class="text-xs text-muted-foreground"
                        style={native ? undefined : { fontSize: lookMetrics().fontSize.sm, lineHeight: 20 }}>
                        {projectConversationCount(project().thread_count ?? 0)}
                      </Text>
                    </View>
                    <Icon name="chevron-right" size={16} tone={native ? "subtle" : "muted"} />
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>
        )}
      </AsyncView>
      <ProjectEditor
        open={creating()}
        project={null}
        onClose={() => creating.set(false)}
        onSaved={(saved) => {
          notify(t("settings.saved"));
          props.onRefreshSidebarData();
          props.onNavigate({ page: "projects", projectId: saved.id });
        }}
      />
    </ProjectPageFrame>
  );
}

/** Project list and detail: instructions, files (viewer + Bot grants) and linked chats. */
export function ProjectsPage(props: PageComponentProps<ProjectsRoute>) {
  return (
    <Each of={[props.route.projectId ?? ""]} key={(id) => id}>
      {(id) =>
        id() ? (
          <ProjectDetail projectId={id()} {...navigation(props)} />
        ) : (
          <ProjectList {...navigation(props)} />
        )
      }
    </Each>
  );
}

function navigation(props: PageComponentProps<ProjectsRoute>): Navigation {
  return {
    onNavigate: props.onNavigate,
    onRefreshSidebarData: props.onRefreshSidebarData,
    onRefreshThreads: props.onRefreshThreads,
    onToggleSidebar: props.onToggleSidebar,
    onOpenSearch: props.onOpenSearch,
    onOpenComputer: props.onOpenComputer,
    onCloseComputer: props.onCloseComputer,
    computerDockOpen: props.computerDockOpen,
    threads: props.threads,
    bots: props.bots,
  };
}
