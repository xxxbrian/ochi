import { Text, View, computed, createMotion, effect, signal, token } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { formatListTime } from "../lib/chatTime";
import { lookMetrics } from "../lib/state";
import type { AppRoute, SidebarBotEntry } from "../pages/routeTypes";
import { BotAvatar, GroupAvatar, Icon } from "../ui";
import { sidebarDensity, sidebarFocus, sidebarFont, sidebarMotion, sidebarRowHeight, sidebarTouch } from "./WebSidebarChrome";

const VISIBLE = 6;

function plainPreview(text?: string | null) {
  return (text ?? "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```+|`|\*\*|__|~~|^#+\s*|^>\s*|^[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function waitingText(kind?: string | null) {
  if (kind === "approval") return t("bots.needsApproval");
  if (kind === "question") return t("bots.waitingAnswer");
  if (kind === "computer_permission") return t("bots.needsComputer");
  if (kind === "uncertain") return t("bots.checkAction");
  return t("bots.needsAttention");
}

export function webSidebarRunning(status?: string | null): boolean {
  return status === "running" || status === "queued" || status === "waiting_resource" || status === "waiting_user" || status === "cancelling";
}

function WebSidebarWaveDot(props: { index: number }) {
  const motion = createMotion({ initial: { opacity: 0.8 } });
  effect(() => {
    if (!sidebarMotion("base")) return;
    void motion.play({
      duration: 1100, delay: props.index * 140, iterations: "infinite", easing: "easeInOut",
      keyframes: [
        { opacity: 0.45, translateY: 1, offset: 0 },
        { opacity: 1, translateY: -2.5, offset: 0.3 },
        { opacity: 0.45, translateY: 1, offset: 0.6 },
        { opacity: 0.45, translateY: 1, offset: 1 },
      ],
    });
    return () => { motion.stop(); motion.opacity.set(0.8); motion.translateY.set(0); };
  });
  return <View class="w-[3px] h-[3px] rounded-full bg-primary" style={motion.style} />;
}

export function WebSidebarWave() {
  return <View class="flex-row items-center gap-0.5 h-3.5 shrink-0" importantForAccessibility="no-hide-descendants">
    <WebSidebarWaveDot index={0} /><WebSidebarWaveDot index={1} /><WebSidebarWaveDot index={2} />
  </View>;
}

export function WebSidebarBots(props: {
  bots: readonly SidebarBotEntry[];
  route: AppRoute;
  hidden: boolean;
  onNavigate: (route: AppRoute) => void;
  onCreate: () => void;
}) {
  const hovering = signal(false);
  const byId = computed(() => new Map(props.bots.filter((bot) => bot.kind === "bot").map((bot) => [bot.id, bot])));
  const activeId = () => props.route.page === "bot_chat" ? props.route.botId : props.route.page === "bot_group" ? props.route.groupId : null;
  const entries = computed(() => {
    const stamp = (value?: string | null) => Math.max(0, Date.parse(value ?? "") || 0);
    return props.bots.filter((entry) => !entry.archived)
      .sort((a, b) => stamp(b.updatedAt) - stamp(a.updatedAt) || a.name.localeCompare(b.name));
  });
  const shown = computed(() => {
    const all = entries();
    const out = all.slice(0, VISIBLE);
    const active = activeId();
    if (active && !out.some((entry) => entry.id === active)) {
      const selected = all.find((entry) => entry.id === active);
      if (selected) out[out.length - 1] = selected;
    }
    return out;
  });

  return (
    <View web={{ element: "section" }} accessibilityLabel={t("bots.title")} onMouseEnter={() => hovering.set(true)} onMouseLeave={() => hovering.set(false)}>
      <View class="flex-row items-center justify-between" style={{ paddingTop: 14, paddingBottom: 5, paddingLeft: 10, paddingRight: 4 }}>
        <Text class="text-subtle" style={{ ...sidebarFont("xs"), fontWeight: "500" }}>{t("bots.title")}</Text>
        <Button onPress={props.onCreate} accessibilityLabel={t("bots.new")}
          focusable={!props.hidden} focusVisibleStyle={{ ...sidebarFocus(), opacity: 1 }}
          class="items-center justify-center w-[22px] h-[22px] rounded-(--radius-sm) hover:bg-hover"
          style={{ opacity: hovering() || sidebarTouch() || !entries().length ? 1 : 0, transitionProperty: "opacity", transitionDuration: sidebarMotion("fast") }}>
          <Icon name="plus" size={14} tone="subtle" />
        </Button>
      </View>
      <Each of={shown()} key={(item) => `${item.kind}:${item.id}`}>
        {(entry) => {
          const memberBots = () => (entry().members ?? []).flatMap((member) => {
            const bot = byId().get(member.id);
            return bot ? [{ id: bot.id, name: bot.name, avatar: bot.avatar }] : [];
          });
          const preview = () => {
            const item = entry();
            if (item.liveStatus === "waiting") return waitingText(item.waitingKind);
            if (item.liveStatus === "running") return t("bots.working");
            const excerpt = plainPreview(item.lastMessage);
            if (item.kind === "bot") return excerpt;
            if (!excerpt) return memberBots().map((member) => member.name).join(", ");
            return item.excerptBotName ? `${item.excerptBotName}: ${excerpt}` : excerpt;
          };
          return (
            <Button selected={activeId() === entry().id} focusable={!props.hidden}
              accessibilityLabel={entry().name} accessibilityDescription={preview()} focusVisibleStyle={sidebarFocus()}
              onPress={() => props.onNavigate(entry().kind === "group" ? { page: "bot_group", groupId: entry().id } : { page: "bot_chat", botId: entry().id })}
              class="w-full flex-row items-center gap-2.5 px-2 py-1.5 rounded-(--radius-item) hover:bg-hover selected:bg-active"
              style={{ minHeight: 50 * sidebarDensity() }}>
              <View class="relative shrink-0 w-8 h-8">
                <If when={entry().kind === "group"} else={<BotAvatar botId={entry().id} avatar={entry().avatar} size={32} mood="static" />}>
                  <If when={memberBots().length} else={<View class="w-8 h-8 rounded-full bg-hover border border-border" />}>
                    <GroupAvatar members={memberBots()} size={32} />
                  </If>
                </If>
                <If when={entry().liveStatus === "waiting"}>
                  <View class="absolute -top-px -right-0.5 w-[7px] h-[7px] rounded-full bg-primary" style={{
                    boxShadow: `0 0 0 2px ${token(lookMetrics().sidebarFlat ? "canvas" : "sidebar")}`,
                  }} />
                </If>
              </View>
              <View class="flex-1 min-w-0" style={{ gap: 1 }}>
                <View class="flex-row items-baseline gap-2 min-w-0">
                  <Text class="flex-1 min-w-0 truncate text-foreground" style={{ ...sidebarFont(), fontWeight: "550" }}>{entry().name}</Text>
                  <Text web={{ element: "time" }} class="text-subtle shrink-0" style={{ ...sidebarFont("xs"), fontVariant: "tabular-nums" }}>{formatListTime(entry().updatedAt, "short")}</Text>
                </View>
                <If when={preview()}>
                  <View class="flex-row items-center min-w-0 gap-1.5">
                    <If when={entry().liveStatus === "running"}><WebSidebarWave /></If>
                    <Text class="flex-1 min-w-0 truncate" style={{ ...sidebarFont("sm"),
                      fontWeight: entry().liveStatus === "waiting" ? "500" : "400",
                      color: token(entry().liveStatus === "waiting" ? "ink-2" : entry().liveStatus === "running" ? "primary" : "muted-foreground"),
                    }}>{preview()}</Text>
                  </View>
                </If>
              </View>
            </Button>
          );
        }}
      </Each>
      <If when={entries().length > VISIBLE}>
        <Button focusable={!props.hidden} onPress={() => props.onNavigate({ page: "bots" })}
          class="w-full justify-center px-2.5 rounded-(--radius-item) hover:bg-hover" focusVisibleStyle={sidebarFocus()} style={{ height: sidebarRowHeight() }}>
          <Text class="text-muted-foreground" style={{ ...sidebarFont("sm") }}>{t("bots.allBots")}</Text>
        </Button>
      </If>
    </View>
  );
}
