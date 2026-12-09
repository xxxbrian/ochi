import { Image, Scroll, Text, View, safeArea, signal, windowSize, type JSX } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import { t } from "nsh/i18n";
import mark from "../../web/public/favicon-48.png";
import { sessionUser } from "../lib/state";
import { Badge, EmptyState, Icon, IconButton, OchiMenu, type IconName } from "../ui";
import type { UpdateStateDto } from "./admin/api";
import { ADMIN_PREFIX, type AdminLayout } from "./admin/common";
import { SearchAdmin, SpeechAdmin } from "./admin/IntegrationsAdmin";
import { PluginsAdmin } from "./admin/PluginsAdmin";
import { ProvidersAdmin } from "./admin/ProvidersAdmin";
import { RunsAdmin, TracesAdmin } from "./admin/TelemetryAdmin";
import { SystemAdmin } from "./admin/SystemAdmin";
import { UsersAdmin } from "./admin/UsersAdmin";
import { WorkspacesAdmin } from "./admin/WorkspacesAdmin";
import { transport } from "./settings/api";
import { createLoader, nativeSettings, settingsDensity, settingsMotionReduced } from "./settings/kit";
import type { AppRoute, PageComponentProps } from "./routeTypes";

export type AdminRoute = Extract<AppRoute, { page: "admin" }>;
export type AdminPageProps = PageComponentProps<AdminRoute>;

export const ADMIN_SECTIONS = ["providers", "search", "speech", "plugins", "users", "workspaces", "runs", "debug", "settings"] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];

interface Entry { id: AdminSection; label: string; description: string; icon: IconName }
interface Group { id: string; label: string; entries: Entry[] }

function groups(): Group[] {
  return [
    { id: "models", label: t("admin.adminGroupModels"), entries: [
      { id: "providers", label: t("admin.modelProviders"), description: t("admin.adminDesc.providers"), icon: "sparkles" },
      { id: "search", label: t("admin.webSearch"), description: t("admin.adminDesc.search"), icon: "globe" },
      { id: "speech", label: t("admin.speech.title"), description: t("admin.speech.description"), icon: "mic" },
      { id: "plugins", label: t("admin.plugins"), description: t("admin.adminDesc.plugins"), icon: "puzzle" },
    ] },
    { id: "organization", label: t("admin.adminGroupOrganization"), entries: [
      { id: "users", label: t("admin.users"), description: t("admin.adminDesc.users"), icon: "users" },
      { id: "workspaces", label: t("admin.workspaces"), description: t("admin.adminDesc.workspaces"), icon: "server" },
    ] },
    { id: "operations", label: t("admin.adminGroupOperations"), entries: [
      { id: "runs", label: t("admin.runRecords"), description: t("admin.adminDesc.runs"), icon: "clock" },
      { id: "debug", label: t("admin.requestDiagnostics"), description: t("admin.adminDesc.debug"), icon: "code" },
      { id: "settings", label: t("admin.system"), description: t("admin.adminDesc.system"), icon: "settings" },
    ] },
  ];
}

export function AdminPage(props: AdminPageProps) {
  return (
    <If when={sessionUser()?.role === "admin"} else={<EmptyState icon="lock" title={t("admin.adminLoginRequired")} />}>
      <AdminConsole {...props} />
    </If>
  );
}

function AdminConsole(props: AdminPageProps) {
  const build = createLoader((signal) => transport.get<UpdateStateDto>(`${ADMIN_PREFIX}/updates`, signal));
  const refreshKey = signal(0);

  const width = () => windowSize().width - (nativeSettings ? safeArea().left + safeArea().right : 0);
  const compact = () => width() <= 720;
  const entries = () => groups().flatMap((group) => group.entries);
  const current = () => {
    const section = props.route.section;
    const id = section === "system" || section === "bots" ? "settings"
      : section === "traces" ? "debug"
      : section === "skills" || section === "mcp" ? "plugins" : section;
    return entries().find((entry) => entry.id === id) ?? entries()[0];
  };
  const navigate = (id: AdminSection) => props.onNavigate({ page: "admin", section: id });
  const close = () => (props.onCloseAdmin ?? (() => props.onNavigate({ page: "chat" })))();
  const mainWidth = () => width() - (compact() ? 0 : 236);
  const margin = () => Math.max(16, Math.min(40, width() * 0.04));
  const heading: AdminLayout["heading"] = (actions, toolbar) => (
    <View class="gap-3 bg-canvas border-b border-border" style={{ paddingHorizontal: compact() ? 16 : margin() + Math.max(0, (mainWidth() - 1080) / 2), paddingTop: compact() ? 12 : 16, paddingBottom: 12 }}>
      <View class={compact() ? "gap-3" : "flex-row flex-wrap items-center justify-between gap-3"}>
        <View class="flex-1 min-w-[200px] gap-0.5">
          <Text role="header" accessibilityLevel={1} class={`font-semibold text-foreground ${compact() ? "text-[17px]" : "text-[19px]"}`}>{current().label}</Text>
          <Text class="text-xs text-muted-foreground">{current().description}</Text>
        </View>
        {actions}
      </View>
      {toolbar}
    </View>
  );
  const content = (children: JSX.Element) => (
    <Scroll class="flex-1" contentStyle={{ width: "100%", maxWidth: 1080, alignSelf: "center", paddingHorizontal: compact() ? 12 : margin(), paddingTop: compact() ? 16 : 20, paddingBottom: compact() ? 48 : 64, gap: 16 }} keyboardShouldPersistTaps="handled">
      {children}
    </Scroll>
  );
  const renderPage = (id: AdminSection) => {
    switch (id) {
      case "search": return <SearchAdmin heading={heading} body={content} />;
      case "speech": return <SpeechAdmin heading={heading} body={content} />;
      case "plugins": return <PluginsAdmin />;
      case "users": return <UsersAdmin heading={heading} body={content} />;
      case "workspaces": return <WorkspacesAdmin heading={heading} body={content} />;
      case "runs": return <RunsAdmin heading={heading} body={content} onOpenThread={(threadId) => props.onNavigate({ page: "chat", threadId })} />;
      case "debug": return <TracesAdmin heading={heading} body={content} />;
      default: return <SystemAdmin heading={heading} body={content} />;
    }
  };
  return (
    <View class="flex-1 bg-canvas" style={nativeSettings ? { paddingTop: safeArea().top, paddingBottom: safeArea().bottom, paddingLeft: safeArea().left, paddingRight: safeArea().right } : {}}>
      <If when={nativeSettings}>
        <View class="h-12 px-4 flex-row border-b border-border items-center justify-between bg-background">
          <IconButton icon="chevron-left" accessibilityLabel={t("common.back")} onPress={close} />
          <Text class="text-[17px] font-semibold text-foreground">{t("admin.title")}</Text>
          <IconButton icon="refresh" accessibilityLabel={t("computer.reconnect")} onPress={() => { void build.reload(); refreshKey.set(refreshKey() + 1); }} />
        </View>
      </If>
      <View class="flex-1 flex-row">
        <If when={!compact()}>
          <View class="w-[236px] border-r border-border bg-sidebar px-3 pt-4 pb-3 gap-3">
            <View class="flex-row items-center px-1.5 pt-0.5 pb-2 gap-2.5">
              <Image src={mark} class="size-6 rounded-(--radius-lg)" accessible={false} />
              <View class="gap-0.5">
                <Text class="text-[13px] font-semibold text-foreground">Ochi</Text>
                <Text class="text-[11px] text-muted-foreground">{t("admin.adminConsole")}</Text>
              </View>
            </View>
            <BaseButton
              accessibilityLabel={t("admin.backToChat")}
              class="flex-row items-center gap-2 px-2.5 h-8 bg-raised rounded-(--radius-md) shadow-sm active:bg-active"
              onPress={close}
            >
              <Icon name="arrow-left" size={15} tone="muted" />
              <Text class="text-[13px] font-medium text-ink-2">{t("admin.backToChat")}</Text>
            </BaseButton>
            <Scroll class="flex-1">
              <Tabs
                orientation="vertical"
                accessibilityLabel={t("admin.adminNavigation")}
                indicatorClass={settingsMotionReduced() ? undefined : "inset-x-0 rounded-(--radius-md) bg-raised shadow-sm"}
              >
                <Each of={groups()} key={(group) => group.id}>
                  {(group, index) => (
                    <View class="gap-0.5">
                      <Text class={`px-2.5 pb-1 text-[11px] font-medium text-subtle ${index() === 0 ? "pt-0.5" : "pt-3"}`}>{group().label}</Text>
                      <Each of={group().entries} key={(entry) => entry.id}>
                        {(entry) => (
                          <Tab
                            selected={current().id === entry().id}
                            accessibilityLabel={entry().label}
                            class={`flex-row items-center px-2.5 gap-2.5 rounded-(--radius-md) hover:bg-hover active:bg-active ${settingsMotionReduced() && current().id === entry().id ? "bg-raised shadow-sm" : ""}`}
                            style={{ height: 32 * settingsDensity() }}
                            onPress={() => navigate(entry().id)}
                          >
                            <Icon name={entry().icon} size={16} tone={current().id === entry().id ? "primary" : "muted"} />
                            <Text class={`text-[13px] font-medium truncate ${current().id === entry().id ? "text-foreground" : "text-muted-foreground"}`}>{entry().label}</Text>
                          </Tab>
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </Tabs>
            </Scroll>
            <If when={build.data()?.current.version}>
              {(version) => (
                <View class="flex-row items-center justify-between px-1.5 pt-2 border-t border-border">
                  <Text class="text-[11px] font-mono text-muted-foreground" accessibilityLabel={t("admin.adminVersion")}>{`v${version().replace(/^v/, "")}`}</Text>
                  <If when={build.data()?.available}><Badge label={t("admin.adminUpdateAvailable")} tone="accent" /></If>
                </View>
              )}
            </If>
          </View>
        </If>
        <View class="flex-1 min-w-0">
          <If when={compact()}>
            <View class="flex-row gap-2 items-center bg-sidebar border-b border-border px-3 py-2">
              <IconButton icon="arrow-left" size="sm" accessibilityLabel={t("admin.backToChat")} onPress={close} />
              <View class="flex-1 min-w-0">
                <OchiMenu align="start" trigger={
                  <BaseButton accessibilityLabel={t("admin.adminSwitchSection")} class="w-full flex-row items-center gap-2 px-3 h-8 bg-raised border border-border rounded-(--radius-md) hover:bg-hover active:bg-active">
                    <Icon name={current().icon} size={15} tone="muted" />
                    <Text class="flex-1 min-w-0 text-[13px] font-semibold text-foreground truncate">{current().label}</Text>
                    <Icon name="chevron-down" size={14} tone="muted" />
                  </BaseButton>
                } entries={entries().map((entry) => ({ label: entry.label, icon: entry.icon, checked: current().id === entry.id, onSelect: () => navigate(entry.id) }))} />
              </View>
            </View>
          </If>
          <Each of={[`${current().id}:${refreshKey()}`]} key={(key) => key}>
            {(key) => {
              const id = key().split(":")[0] as AdminSection;
              return id === "providers" ? (
                <ProvidersAdmin
                  heading={heading}
                  body={content}
                  openOrder={props.route.section === "models"}
                />
              ) : id === "plugins" ? <>{heading()}{content(renderPage(id))}</> : renderPage(id);
            }}
          </Each>
        </View>
      </View>
    </View>
  );
}
