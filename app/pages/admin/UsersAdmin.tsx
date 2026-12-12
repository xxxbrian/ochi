import { Text, View, signal, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { activeLocale, sessionUser, transport } from "../../lib/state";
import {
  Badge,
  Button,
  CheckboxControl,
  EmptyState,
  IconButton,
  InputField,
  OchiMenu,
  SegmentedControl,
  SelectControl,
  StatusPill,
  SwitchControl,
} from "../../ui";
import { enc } from "../../lib/transport";
import type { UserAccountDto } from "../settings/api";
import { AsyncView, Banner, FormDialog, Hint, attempt, notify } from "../settings/kit";
import { ADMIN_PREFIX, adminList, confirmMatches, type AdminLayout } from "./common";

type Role = UserAccountDto["role"];
type RoleFilter = "all" | Role;
type Sort = "name" | "role" | "status";
const PAGE_SIZE = 10;
const userName = (user: UserAccountDto) => user.display_name || user.username;
const userPath = (user: UserAccountDto) => `${ADMIN_PREFIX}/users/${enc(user.id)}`;

export function UsersAdmin(props: AdminLayout) {
  const users = adminList<UserAccountDto>("/users");
  const query = signal("");
  const roleFilter = signal<RoleFilter>("all");
  const sort = signal<Sort>("name");
  const page = signal(0);
  const selected = signal<ReadonlySet<string>>(new Set());
  const changing = signal(false);
  const changeError = signal<string | null>(null);
  const compact = () => windowSize().width <= 720;
  const isSelf = (user: UserAccountDto) => sessionUser()?.id === user.id;
  const visible = () => {
    const needle = query().trim().toLocaleLowerCase(activeLocale());
    const role = roleFilter();
    const order = sort();
    const byName = (a: UserAccountDto, b: UserAccountDto) => userName(a).localeCompare(userName(b), activeLocale());
    return (users.data() ?? [])
      .filter(
        (user) =>
          (role === "all" || user.role === role) &&
          `${user.display_name} ${user.username}`.toLocaleLowerCase(activeLocale()).includes(needle),
      )
      .sort((a, b) => {
        if (order === "role") return a.role.localeCompare(b.role) || byName(a, b);
        if (order === "status") return Number(b.enabled) - Number(a.enabled) || byName(a, b);
        return byName(a, b);
      });
  };
  const pages = () => Math.max(1, Math.ceil(visible().length / PAGE_SIZE));
  const pageIndex = () => Math.min(page(), pages() - 1);
  const rows = () => visible().slice(pageIndex() * PAGE_SIZE, (pageIndex() + 1) * PAGE_SIZE);
  const selectable = () =>
    rows()
      .filter((user) => !isSelf(user))
      .map((user) => user.id);
  const allPicked = () => selectable().length > 0 && selectable().every((id) => selected().has(id));
  const somePicked = () => selectable().some((id) => selected().has(id));
  const pick = (ids: string[], checked: boolean) => {
    const next = new Set(selected());
    for (const id of ids)
      if (checked) next.add(id);
      else next.delete(id);
    selected.set(next);
  };
  const resetFilters = () => {
    query.set("");
    roleFilter.set("all");
    page.set(0);
  };
  const replace = (saved: UserAccountDto) =>
    users.set((users.data() ?? []).map((item) => (item.id === saved.id ? { ...item, ...saved } : item)));

  const changeEnabled = async (targets: UserAccountDto[], enabled: boolean, bulk = false) => {
    if (changing()) return;
    await attempt({ busy: changing, error: changeError }, async () => {
      for (const account of targets) {
        if (isSelf(account)) continue;
        if (account.enabled !== enabled) {
          replace(await transport.patch<UserAccountDto>(userPath(account), { enabled }));
        }
        if (bulk) pick([account.id], false);
      }
      return true;
    });
  };

  const editing = signal<UserAccountDto | "new" | null>(null);
  const username = signal("");
  const displayName = signal("");
  const password = signal("");
  const role = signal<Role>("user");
  const enabled = signal(true);
  const saving = signal(false);
  const formError = signal<string | null>(null);
  const edit = (target: UserAccountDto | "new") => {
    if (changing()) return;
    const user = target === "new" ? null : target;
    username.set(user?.username ?? "");
    displayName.set(user?.display_name ?? "");
    password.set("");
    role.set(user?.role ?? "user");
    enabled.set(user?.enabled ?? true);
    formError.set(null);
    editing.set(target);
  };
  const closeEditor = () => {
    if (saving()) return;
    password.set("");
    editing.set(null);
  };
  const canSave = () => (editing() === "new" ? username().trim() !== "" && password() !== "" : editing() !== null);
  const save = async () => {
    const target = editing();
    if (!target || !canSave() || saving()) return;
    const body = {
      display_name: displayName().trim(),
      role: role(),
      enabled: enabled(),
      ...(password() ? { password: password() } : {}),
    };
    const saved = await attempt({ busy: saving, error: formError }, () =>
      target === "new"
        ? transport.post<UserAccountDto>(`${ADMIN_PREFIX}/users`, { ...body, username: username().trim() })
        : transport.patch<UserAccountDto>(userPath(target), body),
    );
    if (!saved) return;
    if (target === "new") users.set([...(users.data() ?? []), saved]);
    else replace(saved);
    closeEditor();
    notify(t("admin.saved"));
  };

  const toDelete = signal<UserAccountDto | null>(null);
  const typed = signal("");
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const canDelete = () => confirmMatches(typed(), toDelete()?.username ?? "");
  const remove = async () => {
    const target = toDelete();
    if (!target || isSelf(target) || !canDelete() || deleting()) return;
    const ok = await attempt({ busy: deleting, error: deleteError }, async () => {
      await transport.delete(userPath(target));
      return true;
    });
    if (ok) {
      users.set((users.data() ?? []).filter((item) => item.id !== target.id));
      pick([target.id], false);
      toDelete.set(null);
    }
  };

  const roleLabel = (role: Role) => (role === "admin" ? t("admin.administrator") : t("admin.userRole"));
  const bulkEnabled = (enabled: boolean) =>
    void changeEnabled(
      (users.data() ?? []).filter((user) => selected().has(user.id)),
      enabled,
      true,
    );
  return (
    <>
      {props.heading(
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          label={t("admin.addUser")}
          disabled={!users.data() || changing()}
          onPress={() => edit("new")}
        />,
        <View class="flex-row flex-wrap items-center gap-2">
          <InputField
            class="w-full"
            value={query()}
            accessibilityLabel={t("admin.adminSearchUsers")}
            placeholder={t("admin.adminSearchUsers")}
            leadingIcon="search"
            onChange={({ value }) => {
              query.set(value);
              page.set(0);
            }}
          />
          <SegmentedControl<RoleFilter>
            class="shrink-0 max-w-full"
            accessibilityLabel={t("admin.role")}
            value={roleFilter()}
            options={[
              { value: "all", label: t("admin.adminAllRoles") },
              { value: "admin", label: roleLabel("admin") },
              { value: "user", label: roleLabel("user") },
            ]}
            onChange={(next) => {
              roleFilter.set(next);
              page.set(0);
            }}
          />
          <View class="flex-1" />
          <SelectControl
            accessibilityLabel={t("admin.sortBy")}
            value={sort()}
            items={[
              { value: "name", title: t("admin.sortName") },
              { value: "role", title: t("admin.adminColRole") },
              { value: "status", title: t("admin.adminColStatus") },
            ]}
            onChange={(next) => {
              if (next) {
                sort.set(next as Sort);
                page.set(0);
              }
            }}
          />
        </View>,
      )}
      {props.body(
        <>
          <Banner text={changeError()} />
          <AsyncView loader={users}>
            {() => (
              <View class="overflow-hidden rounded-(--radius-panel) border border-border bg-raised">
                <If when={selected().size > 0}>
                  <View class="flex-row flex-wrap items-center gap-2 px-3 py-2 bg-sunken">
                    <Text class="flex-1 text-xs font-semibold text-foreground">
                      {t("admin.adminSelectedCount", { count: selected().size })}
                    </Text>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="check"
                      label={t("admin.adminBulkEnable")}
                      disabled={changing()}
                      onPress={() => bulkEnabled(true)}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="x"
                      label={t("admin.adminBulkDisable")}
                      disabled={changing()}
                      onPress={() => bulkEnabled(false)}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      label={t("admin.adminClearSelection")}
                      disabled={changing()}
                      onPress={() => selected.set(new Set())}
                    />
                  </View>
                </If>
                <If
                  when={rows().length > 0}
                  else={
                    <EmptyState
                      icon="search"
                      title={t("admin.adminNoUsersMatch")}
                      description={t("admin.adminNoUsersMatchHint")}
                      action={
                        query().trim() || roleFilter() !== "all" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            label={t("admin.clearFilters")}
                            onPress={resetFilters}
                          />
                        ) : undefined
                      }
                    />
                  }
                >
                  <View class="flex-row items-center gap-3 px-3 py-2 bg-sunken">
                    <CheckboxControl
                      checked={allPicked()}
                      indeterminate={!allPicked() && somePicked()}
                      disabled={changing() || selectable().length === 0}
                      accessibilityLabel={t("admin.adminSelectAll")}
                      onChange={() => pick(selectable(), !allPicked())}
                    />
                    <Text class="flex-1 text-[11px] text-muted-foreground">{t("admin.adminColUser")}</Text>
                    <If when={!compact()}>
                      <Text class="w-[120px] text-[11px] text-muted-foreground">{t("admin.adminColRole")}</Text>
                      <Text class="w-[120px] text-[11px] text-muted-foreground">{t("admin.adminColStatus")}</Text>
                    </If>
                    <View class="w-8" />
                  </View>
                  <Each of={rows()} key={(user) => user.id}>
                    {(user) => (
                      <View
                        class={`flex-row items-center gap-3 px-3 py-2 border-t border-border ${selected().has(user().id) ? "bg-accent-soft" : "hover:bg-hover"}`}
                      >
                        <CheckboxControl
                          checked={selected().has(user().id)}
                          disabled={isSelf(user()) || changing()}
                          accessibilityLabel={t("admin.adminSelectUser", { name: userName(user()) })}
                          onChange={(checked) => pick([user().id], checked)}
                        />
                        <View class="flex-1 min-w-0">
                          <Text class="text-[13px] font-medium text-foreground truncate">{userName(user())}</Text>
                          <Text class="text-xs text-muted-foreground truncate">{user().username}</Text>
                        </View>
                        <If when={!compact()}>
                          <View class="w-[120px] items-start">
                            <Badge
                              tone={user().role === "admin" ? "accent" : "neutral"}
                              label={roleLabel(user().role)}
                            />
                          </View>
                          <View class="w-[120px] items-start">
                            <StatusPill
                              tone={user().enabled ? "success" : "neutral"}
                              label={t(user().enabled ? "common.enabled" : "admin.disabled")}
                            />
                          </View>
                        </If>
                        <OchiMenu
                          align="end"
                          trigger={
                            <IconButton
                              icon="more-horizontal"
                              size="sm"
                              accessibilityLabel={t("admin.editUserNamed", { name: userName(user()) })}
                            />
                          }
                          entries={[
                            {
                              label: t("admin.editUser"),
                              icon: "edit",
                              disabled: changing(),
                              onSelect: () => edit(user()),
                            },
                            {
                              label: t(user().enabled ? "admin.adminBulkDisable" : "admin.adminBulkEnable"),
                              icon: user().enabled ? "x" : "check",
                              disabled: changing() || isSelf(user()),
                              onSelect: () => void changeEnabled([user()], !user().enabled),
                            },
                            {
                              label: t(isSelf(user()) ? "admin.cannotDeleteCurrentUser" : "admin.deleteUser"),
                              icon: "trash",
                              destructive: true,
                              disabled: changing() || isSelf(user()),
                              onSelect: () => {
                                typed.set("");
                                deleteError.set(null);
                                toDelete.set(user());
                              },
                            },
                          ]}
                        />
                      </View>
                    )}
                  </Each>
                  <View class="flex-row items-center gap-1 px-3 py-1.5 border-t border-border">
                    <Text class="flex-1 text-xs text-muted-foreground">
                      {t("admin.recordsRange", {
                        total: visible().length,
                        start: pageIndex() * PAGE_SIZE + 1,
                        end: pageIndex() * PAGE_SIZE + rows().length,
                      })}
                    </Text>
                    <IconButton
                      size="sm"
                      icon="chevron-left"
                      accessibilityLabel={t("admin.previousRunsPage")}
                      disabled={pageIndex() === 0}
                      onPress={() => page.set(pageIndex() - 1)}
                    />
                    <Text class="text-xs text-muted-foreground">{`${pageIndex() + 1} / ${pages()}`}</Text>
                    <IconButton
                      size="sm"
                      icon="chevron-right"
                      accessibilityLabel={t("admin.nextRunsPage")}
                      disabled={pageIndex() >= pages() - 1}
                      onPress={() => page.set(pageIndex() + 1)}
                    />
                  </View>
                </If>
              </View>
            )}
          </AsyncView>
        </>,
      )}
      <FormDialog
        open={editing() !== null}
        title={t(editing() === "new" ? "admin.addUser" : "admin.editUser")}
        saving={saving()}
        saveDisabled={!canSave()}
        error={formError()}
        onSave={() => void save()}
        onClose={closeEditor}
      >
        <InputField
          label={t("admin.account")}
          value={username()}
          readonly={editing() !== "new" || saving()}
          autoFocus={editing() === "new"}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          onChange={({ value }) => username.set(value)}
          onSubmit={() => void save()}
        />
        <InputField
          label={t("admin.displayName")}
          value={displayName()}
          autoFocus={editing() !== "new"}
          onChange={({ value }) => displayName.set(value)}
          onSubmit={() => void save()}
        />
        <InputField
          masked
          label={t(editing() === "new" ? "admin.password" : "admin.newPassword")}
          description={editing() === "new" ? undefined : t("pages.admin.passwordKeep")}
          value={password()}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="new-password"
          onChange={({ value }) => password.set(value)}
          onSubmit={() => void save()}
        />
        <SegmentedControl<Role>
          accessibilityLabel={t("admin.role")}
          value={role()}
          options={[
            { value: "user", label: roleLabel("user") },
            { value: "admin", label: roleLabel("admin") },
          ]}
          onChange={(next) => role.set(next)}
        />
        <SwitchControl checked={enabled()} label={t("common.enabled")} onChange={(checked) => enabled.set(checked)} />
      </FormDialog>
      <FormDialog
        open={toDelete() !== null}
        destructive
        title={t("admin.deleteUserQuestion")}
        saving={deleting()}
        saveLabel={t("admin.deleteUser")}
        saveDisabled={!canDelete()}
        error={deleteError()}
        onSave={() => void remove()}
        onClose={() => {
          if (!deleting()) toDelete.set(null);
        }}
      >
        <Hint text={toDelete() ? userName(toDelete()!) : undefined} class="text-sm text-foreground" />
        <Banner tone="warning" text={t("admin.deleteUserDescription")} />
        <InputField
          label={t("admin.typeToConfirm", { name: toDelete()?.username ?? "" })}
          value={typed()}
          placeholder={toDelete()?.username}
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect={false}
          readonly={deleting()}
          onChange={({ value }) => typed.set(value)}
          onSubmit={() => void remove()}
        />
      </FormDialog>
    </>
  );
}
