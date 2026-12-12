import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CodeViewer,
  ConfirmDialog,
  EmptyState,
  IconButton,
  InputField,
  OchiMenu,
  SelectControl,
  SwitchControl,
} from "../../ui";
import { transport } from "../../lib/state";
import { enc } from "../../lib/transport";
import { AsyncView, Banner, FormDialog, Hint, Pad, Section, attempt, errorText } from "../settings/kit";
import { ADMIN_PREFIX, AdminItem, adminComponents } from "./common";

const path = `${ADMIN_PREFIX}/mcp`;
type Tool = { name?: string; description?: string; inputSchema?: unknown };
interface MCPServer {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  env_keys?: string[];
  header_keys?: string[];
  tools?: Tool[];
  status?: string;
  error?: string;
}
type Secret = { id: number; name: string; value: string; retained: boolean };

function SecretEntries(props: {
  label: string;
  rows: Secret[];
  onChange: (rows: Secret[]) => void;
  newId: () => number;
}) {
  const change = (id: number, field: "name" | "value", value: string) =>
    props.onChange(props.rows.map((row) => (row.id === id ? { ...row, [field]: value } : row)));
  return (
    <View class="gap-2">
      <Text class="text-xs font-medium text-foreground">{props.label}</Text>
      <Each of={props.rows} key={(row) => row.id}>
        {(row) => (
          <View class="flex-row items-center gap-2">
            <InputField
              class="flex-1 min-w-0"
              value={row().name}
              readonly={row().retained}
              accessibilityLabel={t("admin.name")}
              placeholder={t("admin.name")}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              onChange={({ value }) => change(row().id, "name", value)}
            />
            <InputField
              class="flex-1 min-w-0"
              value={row().value}
              masked
              accessibilityLabel={t("admin.value")}
              placeholder={t(row().retained ? "admin.keepExistingValue" : "admin.value")}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              onChange={({ value }) => change(row().id, "value", value)}
            />
            <IconButton
              size="sm"
              icon="trash"
              accessibilityLabel={t("admin.deleteConfigEntry")}
              onPress={() => props.onChange(props.rows.filter((item) => item.id !== row().id))}
            />
          </View>
        )}
      </Each>
      <View class="items-start">
        <Button
          size="sm"
          variant="ghost"
          icon="plus"
          label={t("admin.addEntry")}
          onPress={() => props.onChange([...props.rows, { id: props.newId(), name: "", value: "", retained: false }])}
        />
      </View>
    </View>
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function importConfig(text: string): Partial<MCPServer> {
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) throw new Error(t("admin.noMCPConfig"));
  const map = isObject(parsed.mcpServers) ? parsed.mcpServers : parsed;
  const [name, first] = Object.entries(map)[0] ?? [];
  const entry = typeof parsed.command === "string" || typeof parsed.url === "string" ? parsed : first;
  if (!isObject(entry)) throw new Error(t("admin.noMCPConfig"));
  const command = typeof entry.command === "string" ? entry.command : "";
  const url = typeof entry.url === "string" ? entry.url : "";
  if (!command && !url) throw new Error(t("admin.noMCPConfig"));
  const strings = (value: unknown): Record<string, string> =>
    Object.fromEntries(
      Object.entries(isObject(value) ? value : {}).filter(
        (item): item is [string, string] => typeof item[1] === "string",
      ),
    );
  return {
    name: typeof entry.name === "string" ? entry.name : entry === first ? name : "",
    transport: url ? "http" : "stdio",
    command,
    url,
    enabled: true,
    args: Array.isArray(entry.args) ? entry.args.filter((item): item is string => typeof item === "string") : [],
    env: strings(entry.env),
    headers: strings(entry.headers),
  };
}

export function McpAdmin(props: { owner: (id: string) => string | undefined; onChange: () => void }) {
  const servers = adminComponents<MCPServer>("mcp");
  const editor = signal<Partial<MCPServer> | null>(null);
  const existing = signal<MCPServer | null>(null);
  const headers = signal<Secret[]>([]);
  const env = signal<Secret[]>([]);
  const args = signal<{ id: number; value: string }[]>([]);
  const importing = signal(false);
  const json = signal("");
  const deleting = signal<MCPServer | null>(null);
  const openRows = signal<ReadonlySet<string>>(new Set());
  const expandedTool = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const formError = signal<string | null>(null);
  const importError = signal<string | null>(null);
  const deleteError = signal<string | null>(null);
  let rowId = 0;
  const nextId = () => rowId++;
  const patch = (next: Partial<MCPServer>) => editor.set({ ...editor(), ...next });
  const changed = async () => {
    props.onChange();
    await servers.reload();
  };
  const edit = (record?: MCPServer, imported?: Partial<MCPServer>) => {
    if (busy()) return;
    const next = record ?? imported ?? { name: "", enabled: true, transport: "stdio" as const };
    const rows = (names: string[] = [], values: Record<string, string> = {}) =>
      [...new Set([...names, ...Object.keys(values)])].map((name) => ({
        id: nextId(),
        name,
        value: values[name] ?? "",
        retained: names.includes(name),
      }));
    existing.set(record ?? null);
    headers.set(rows(record?.header_keys, imported?.headers));
    env.set(rows(record?.env_keys, imported?.env));
    args.set((next.args ?? []).map((value) => ({ id: nextId(), value })));
    formError.set(null);
    editor.set({
      name: next.name,
      enabled: next.enabled,
      transport: next.transport,
      command: next.command,
      url: next.url,
    });
  };
  const closeImport = () => {
    json.set("");
    importing.set(false);
  };
  const loadImport = () => {
    try {
      edit(undefined, importConfig(json()));
      closeImport();
    } catch (reason) {
      importError.set(reason instanceof SyntaxError ? t("admin.invalidJSON") : errorText(reason));
    }
  };
  const canSave = () =>
    Boolean(editor()?.name?.trim()) &&
    (editor()?.transport === "http"
      ? /^https?:\/\//.test(editor()?.url?.trim() ?? "")
      : Boolean(editor()?.command?.trim()));
  const save = async () => {
    const draft = editor();
    if (!draft || !canSave() || busy()) return;
    const current = existing();
    const values = (rows: Secret[]) =>
      Object.fromEntries(
        rows.filter((item) => item.name.trim() && item.value !== "").map((item) => [item.name.trim(), item.value]),
      );
    const removed = (names: string[] | undefined, rows: Secret[]) =>
      (names ?? []).filter((name) => !rows.some((item) => item.name === name));
    const body = {
      name: draft.name?.trim(),
      transport: draft.transport,
      enabled: draft.enabled,
      url: draft.url?.trim(),
      command: draft.command?.trim(),
      args: args().map((arg) => arg.value),
      headers: values(headers()),
      env: values(env()),
      clear_headers: removed(current?.header_keys, headers()),
      clear_env: removed(current?.env_keys, env()),
    };
    const saved = await attempt({ busy, error: formError }, () =>
      current
        ? transport.patch<MCPServer>(`${path}/${enc(current.id)}`, body)
        : transport.post<MCPServer>(path, body),
    );
    if (saved) {
      editor.set(null);
      headers.set([]);
      env.set([]);
      notice.set(t("admin.saved"));
      await changed();
    }
  };
  const test = async (server: MCPServer) => {
    if (busy()) return;
    notice.set(null);
    const tested = await attempt({ busy, error }, async () => {
      const result = await transport.post<{ ok: boolean; tools?: Tool[]; error?: string }>(
        `${path}/${enc(server.id)}/test`,
        {},
      );
      if (!result.ok) throw new Error(result.error ?? t("admin.connectionFailed"));
      return result.tools ?? [];
    });
    if (tested) {
      notice.set(t("admin.connectedTools", { count: tested.length }));
      openRows.set(new Set([...openRows(), server.id]));
      servers.set((servers.data() ?? []).map((item) => (item.id === server.id ? { ...item, tools: tested } : item)));
      await servers.reload();
    }
  };
  const remove = async () => {
    const server = deleting();
    if (!server || busy() || props.owner(server.id)) return;
    const ok = await attempt({ busy, error: deleteError }, async () => {
      await transport.delete(`${path}/${enc(server.id)}`);
      return true;
    });
    if (ok) {
      deleting.set(null);
      await changed();
    }
  };
  const toggle = (id: string) => {
    const next = new Set(openRows());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    openRows.set(next);
  };

  return (
    <>
      <Section
        title={t("admin.mcpComponents")}
        description={t("admin.mcpCardHint", { count: servers.data()?.length ?? 0 })}
        trailing={
          <View class="flex-row flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon="link"
              label={t("admin.importJSON")}
              disabled={busy()}
              onPress={() => {
                importError.set(null);
                importing.set(true);
              }}
            />
            <Button
              size="sm"
              variant="primary"
              icon="plus"
              label={t("admin.addMCP")}
              disabled={busy() || !servers.data()}
              onPress={() => edit()}
            />
          </View>
        }
      >
        <Banner text={error()} />
        <Banner text={notice()} tone="success" />
        <AsyncView loader={servers} rows={2}>
          {(items) => (
            <If when={items().length} else={<EmptyState icon="plug" title={t("admin.noMCP")} />}>
              <Each of={items()} key={(item) => item.id}>
                {(server) => (
                  <>
                    <AdminItem
                      icon="plug"
                      title={server().name}
                      subtitle={server().transport === "http" ? server().url : server().command}
                      onPress={() => edit(server())}
                      badges={
                        <>
                          <Badge tone="neutral" label={server().transport === "http" ? "HTTP" : "Stdio"} />
                          <Badge
                            tone={!server().enabled ? "neutral" : server().error ? "danger" : "success"}
                            label={t(
                              !server().enabled
                                ? "common.disabled"
                                : server().error
                                  ? "admin.connectionFailed"
                                  : server().status === "connected"
                                    ? "admin.connected"
                                    : "common.enabled",
                            )}
                          />
                        </>
                      }
                      actions={
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={openRows().has(server().id) ? "chevron-down" : "chevron-right"}
                            label={t("admin.toolsCount", { count: server().tools?.length ?? 0 })}
                            onPress={() => toggle(server().id)}
                          />
                          <OchiMenu
                            align="end"
                            trigger={
                              <IconButton
                                size="sm"
                                icon="more-horizontal"
                                accessibilityLabel={t("admin.mcpActions")}
                                disabled={busy()}
                              />
                            }
                            entries={[
                              { label: t("admin.editMCP"), icon: "edit", onSelect: () => edit(server()) },
                              {
                                label: t("admin.testConnection"),
                                icon: "check",
                                onSelect: () => void test(server()),
                              },
                              {
                                label: t("common.delete"),
                                icon: "trash",
                                disabled: Boolean(props.owner(server().id)),
                                destructive: true,
                                onSelect: () => {
                                  deleteError.set(null);
                                  deleting.set(server());
                                },
                              },
                            ]}
                          />
                        </>
                      }
                    />
                    <If when={openRows().has(server().id)}>
                      <Pad>
                        <If when={server().tools?.length} else={<Hint text={server().error || t("admin.noTools")} />}>
                          <Each of={(server().tools ?? []) as Tool[]} key={(tool) => tool.name ?? ""}>
                            {(tool) => {
                              const key = () => `${server().id}:${tool().name ?? ""}`;
                              return (
                                <View class="gap-1">
                                  <View class="items-start">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      icon={expandedTool() === key() ? "chevron-down" : "chevron-right"}
                                      label={tool().name ?? t("admin.details")}
                                      onPress={() => expandedTool.set(expandedTool() === key() ? null : key())}
                                    />
                                  </View>
                                  <If when={expandedTool() === key()}>
                                    <Hint text={tool().description} />
                                    <If when={tool().inputSchema}>
                                      <View class="h-[120px]">
                                        <CodeViewer
                                          code={JSON.stringify(tool().inputSchema, null, 2)}
                                          language="json"
                                          softWrap
                                        />
                                      </View>
                                    </If>
                                  </If>
                                </View>
                              );
                            }}
                          </Each>
                        </If>
                      </Pad>
                    </If>
                  </>
                )}
              </Each>
            </If>
          )}
        </AsyncView>
      </Section>
      <FormDialog
        open={editor() !== null}
        title={t(existing() ? "admin.editMCP" : "admin.addMCP")}
        saving={busy()}
        saveDisabled={!canSave()}
        error={formError()}
        onSave={() => void save()}
        onClose={() => {
          if (!busy()) {
            editor.set(null);
            headers.set([]);
            env.set([]);
          }
        }}
      >
        <InputField
          label={t("admin.name")}
          value={editor()?.name ?? ""}
          autoFocus
          onChange={({ value }) => patch({ name: value })}
          onSubmit={() => void save()}
        />
        <SelectControl
          label={t("admin.transport")}
          value={editor()?.transport ?? "stdio"}
          items={[
            { value: "stdio", title: "Stdio" },
            { value: "http", title: "HTTP" },
          ]}
          onChange={(value) => patch({ transport: value === "http" ? "http" : "stdio" })}
        />
        <If
          when={editor()?.transport === "http"}
          else={
            <>
              <InputField
                label={t("admin.command")}
                value={editor()?.command ?? ""}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) => patch({ command: value })}
                onSubmit={() => void save()}
              />
              <Text class="text-xs font-medium text-foreground">{t("admin.arguments")}</Text>
              <Each of={args()} key={(arg) => arg.id}>
                {(arg, index) => (
                  <View class="flex-row items-center gap-2">
                    <InputField
                      class="flex-1"
                      value={arg().value}
                      accessibilityLabel={t("admin.argumentNumber", { number: index() + 1 })}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        args.set(args().map((item) => (item.id === arg().id ? { ...item, value } : item)))
                      }
                    />
                    <IconButton
                      size="sm"
                      icon="trash"
                      accessibilityLabel={t("admin.deleteArgument")}
                      onPress={() => args.set(args().filter((item) => item.id !== arg().id))}
                    />
                  </View>
                )}
              </Each>
              <View class="items-start">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="plus"
                  label={t("admin.addArgument")}
                  onPress={() => args.set([...args(), { id: nextId(), value: "" }])}
                />
              </View>
              <Hint text={t("admin.stdioRuntimeHint")} />
              <SecretEntries label={t("admin.environmentVariables")} rows={env()} onChange={env.set} newId={nextId} />
            </>
          }
        >
          <InputField
            label="URL"
            value={editor()?.url ?? ""}
            keyboardType="url"
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => patch({ url: value })}
            onSubmit={() => void save()}
          />
          <SecretEntries label={t("admin.requestHeaders")} rows={headers()} onChange={headers.set} newId={nextId} />
        </If>
        <SwitchControl
          checked={editor()?.enabled ?? true}
          label={t("common.enabled")}
          onChange={(enabled) => patch({ enabled })}
        />
      </FormDialog>
      <FormDialog
        open={importing()}
        title={t("admin.importMCPJSON")}
        saveLabel={t("admin.import")}
        saveDisabled={!json().trim()}
        error={importError()}
        onSave={loadImport}
        onClose={closeImport}
      >
        <InputField
          label="JSON"
          multiline
          value={json()}
          inputClass="min-h-[180px] font-mono"
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => json.set(value)}
        />
      </FormDialog>
      <ConfirmDialog
        open={deleting() !== null}
        destructive
        loading={busy()}
        title={t("admin.deleteMCPQuestion")}
        description={deleteError() ?? t("admin.deleteNamed", { name: deleting()?.name ?? "" })}
        confirmLabel={t("common.delete")}
        onConfirm={() => void remove()}
        onClose={() => {
          if (!busy()) deleting.set(null);
        }}
      />
    </>
  );
}
