import { Text, View, signal, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, ConfirmDialog, EmptyState, Icon, InputField, StatusPill } from "../../ui";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import type { UserAccountDto } from "../settings/api";
import { AsyncView, Banner, FormDialog, Hint, attempt, notify, poll } from "../settings/kit";
import type { WorkspaceDto } from "./api";
import { ADMIN_PREFIX, StatGrid, StatTile, adminList, confirmMatches, type AdminLayout } from "./common";

type Action = "start" | "stop" | "rebuild" | "delete";
interface Pending {
  workspace: WorkspaceDto;
  action: "rebuild" | "delete";
  name: string;
}

const keyOf = (workspace: WorkspaceDto) => workspace.id ?? workspace.user_id;
const isAccountWorkspace = (workspace: WorkspaceDto) => workspace.kind === "workspace";

export function WorkspacesAdmin(props: AdminLayout) {
  const workspaces = adminList<WorkspaceDto>("/workspaces");
  const users = adminList<UserAccountDto>("/users");
  const busy = signal<{ key: string; action: Action } | null>(null);
  poll(() => (busy() ? undefined : workspaces.reload()), 15000);
  const confirm = signal<Pending | null>(null);
  const typed = signal("");
  const actionError = signal<string | null>(null);
  const confirmError = signal<string | null>(null);
  const acting = signal(false);

  const workspaceName = (workspace: WorkspaceDto) => {
    if (workspace.kind === "control") return t("admin.pluginControlWorkspace");
    const owner = users.data()?.find((user) => user.id === workspace.user_id);
    const account = owner?.display_name || owner?.username || workspace.user_id;
    if (isAccountWorkspace(workspace)) return account;
    return `${account} · ${t(workspace.kind === "bot" ? "pages.admin.workspaceBot" : "pages.admin.workspaceCompute")}`;
  };
  const ready = () => confirm()?.action !== "delete" || confirmMatches(typed(), confirm()?.name ?? "");
  const closeConfirm = () => {
    if (!acting()) confirm.set(null);
  };
  const openConfirm = (workspace: WorkspaceDto, action: Pending["action"]) => {
    if (busy() || (action === "delete" && !isAccountWorkspace(workspace))) return;
    typed.set("");
    confirmError.set(null);
    confirm.set({ workspace, action, name: workspaceName(workspace) });
  };
  const run = async (workspace: WorkspaceDto, action: Action) => {
    if (busy() || (action === "delete" && (!isAccountWorkspace(workspace) || !ready()))) return;
    const key = keyOf(workspace);
    const path = `${ADMIN_PREFIX}/workspaces/${enc(key)}`;
    busy.set({ key, action });
    const guarded = action === "rebuild" || action === "delete";
    try {
      const ok = await attempt({ busy: acting, error: guarded ? confirmError : actionError }, async () => {
        if (action === "delete") await transport.delete(path);
        else {
          const saved = await transport.post<WorkspaceDto>(`${path}/${action}`, {});
          workspaces.set((workspaces.data() ?? []).map((item) => (keyOf(item) === key ? saved : item)));
        }
        return true;
      });
      if (ok) {
        closeConfirm();
        notify(t("admin.updated"));
        await workspaces.reload();
      }
    } finally {
      busy.set(null);
    }
  };
  const runConfirmed = () => {
    const pending = confirm();
    if (pending && ready()) void run(pending.workspace, pending.action);
  };

  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="secondary"
          icon="refresh"
          turnIconOnLoad
          label={t("admin.refresh")}
          loading={workspaces.loading()}
          disabled={busy() !== null}
          onPress={() => {
            void workspaces.reload();
            void users.reload();
          }}
        />,
      )}
      {props.body(
        <>
          <Banner text={actionError() ?? users.error()} />
          <AsyncView loader={workspaces}>
            {(items) => (
              <If when={items().length > 0} else={<EmptyState icon="server" title={t("admin.noWorkspaces")} />}>
                <StatGrid>
                  <StatTile
                    label={t("admin.running")}
                    value={`${items().filter((item) => item.running).length} / ${items().length}`}
                    hint={t("admin.workspaceContainers")}
                  />
                  <StatTile
                    label={t("admin.workspaceImageUpdateAvailable")}
                    value={items().filter((item) => item.update_available).length}
                    hint={t("admin.workspaceRebuildToApply")}
                  />
                </StatGrid>
                <View class="flex-row flex-wrap gap-3">
                  <Each of={items()} key={keyOf}>
                    {(workspace) => {
                      const pending = () => busy()?.key === keyOf(workspace());
                      const failed = () => ["error", "dead"].includes(workspace().state);
                      const stateLabel = () =>
                        workspace().running
                          ? t("admin.running")
                          : !workspace().state || workspace().state === "not_created"
                            ? t("admin.notStarted")
                            : workspace().state;
                      return (
                        <View
                          class="flex-1 min-w-0 gap-3 rounded-(--radius-panel) border border-border bg-raised p-3"
                          style={{ minWidth: windowSize().width <= 420 ? "100%" : 300 }}
                        >
                          <View class="flex-row items-center gap-2.5">
                            <View class="size-8 items-center justify-center bg-sunken rounded-(--radius-md)">
                              <Icon name={workspace().kind === "bot" ? "bot" : "server"} size={16} tone="muted" />
                            </View>
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-[13px] font-medium text-foreground truncate">
                                {workspaceName(workspace())}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground font-mono truncate">
                                {workspace().container}
                              </Text>
                            </View>
                            <StatusPill
                              label={pending() ? t("admin.working") : stateLabel()}
                              tone={
                                pending()
                                  ? "warning"
                                  : workspace().running
                                    ? "success"
                                    : failed()
                                      ? "danger"
                                      : "neutral"
                              }
                              pulsing={pending()}
                            />
                          </View>
                          <If when={workspace().kind === "control"}>
                            <Hint text={t("admin.pluginControlDescription")} />
                          </If>
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Icon name="server" size={14} tone="muted" />
                            <Text class="flex-1 text-[11px] text-muted-foreground font-mono truncate">
                              {workspace().image || workspace().configured_image}
                            </Text>
                            <If when={workspace().update_available}>
                              <Badge tone="warning" label={t("admin.workspaceImageUpdateAvailable")} />
                            </If>
                          </View>
                          <View class="flex-row flex-wrap items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={workspace().running ? "stop" : "play"}
                              label={t(workspace().running ? "admin.stop" : "admin.startAction")}
                              disabled={busy() !== null}
                              onPress={() => void run(workspace(), workspace().running ? "stop" : "start")}
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              icon="refresh"
                              label={t("admin.rebuild")}
                              disabled={busy() !== null}
                              onPress={() => openConfirm(workspace(), "rebuild")}
                            />
                            <View class="flex-1" />
                            <If when={isAccountWorkspace(workspace())}>
                              <Button
                                size="sm"
                                variant="ghost"
                                icon="trash"
                                label={t("common.delete")}
                                accessibilityLabel={t("admin.deleteWorkspaceNamed", {
                                  name: workspaceName(workspace()),
                                })}
                                disabled={busy() !== null || !users.data()}
                                onPress={() => openConfirm(workspace(), "delete")}
                              />
                            </If>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            )}
          </AsyncView>
        </>,
      )}
      <ConfirmDialog
        open={confirm()?.action === "rebuild"}
        loading={acting()}
        title={t("admin.rebuildWorkspaceQuestion")}
        description={confirmError() ?? confirm()?.name}
        confirmLabel={t("admin.rebuild")}
        onConfirm={runConfirmed}
        onClose={closeConfirm}
      />
      <FormDialog
        open={confirm()?.action === "delete"}
        destructive
        title={t("admin.deleteWorkspaceQuestion")}
        saving={acting()}
        saveLabel={t("common.delete")}
        saveDisabled={!ready()}
        error={confirmError()}
        onSave={runConfirmed}
        onClose={closeConfirm}
      >
        <Hint text={confirm()?.name} class="text-sm text-foreground" />
        <Banner tone="warning" text={t("admin.deleteWorkspaceDescription")} />
        <InputField
          label={t("admin.typeToConfirm", { name: confirm()?.name ?? "" })}
          value={typed()}
          placeholder={confirm()?.name}
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect={false}
          readonly={acting()}
          onChange={({ value }) => typed.set(value)}
          onSubmit={runConfirmed}
        />
      </FormDialog>
    </>
  );
}
