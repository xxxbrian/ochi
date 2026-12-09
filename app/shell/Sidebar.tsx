import { Image, PanResponder, Scroll, Text, View, computed, effect, keymap, signal, token, windowSize, type ViewRef, type ViewStyle } from "nsh";
import { Button, Menu, MenuSeparator, Tooltip } from "nsh/base";
import { t } from "nsh/i18n";
import { logout, sessionUser, lookMetrics } from "../lib/state";
import type { AppRoute, SidebarBotEntry, SidebarThreadSummary } from "../pages/routeTypes";
import { Icon, type IconName } from "../ui";
import brand from "../../web/public/favicon-48.png";
import { WebSidebarBots } from "./WebSidebarBots";
import { WebSidebarHistory } from "./WebSidebarHistory";
import { WebSidebarGlyph, WebSidebarKey, WebSidebarMenuAction, sidebarDensity, sidebarEase, sidebarFocus, sidebarFont, sidebarMotion, sidebarPopupOffset, sidebarPopupStyle, sidebarRowHeight, sidebarTouch, type WebSidebarGlyphName } from "./WebSidebarChrome";

export interface SidebarProps {
  route: AppRoute;
  collapsed: boolean;
  compact: boolean;
  drawerHidden?: boolean;
  paper?: boolean;
  width: number;
  threads: readonly SidebarThreadSummary[];
  bots: readonly SidebarBotEntry[];
  loadingThreads?: boolean;
  searchActive?: boolean;
  computerActive?: boolean;
  disabled?: boolean;
  moreAvailable?: boolean;
  moreLoading?: boolean;
  onLoadMore?: () => void;
  onCreateBot?: () => void;
  onToggleCollapse: () => void;
  onResize: (nextWidth: number) => void;
  onResetWidth: () => void;
  onNavigate: (route: AppRoute) => void;
  onNewChat: () => void;
  onOpenSearch: () => void;
  onOpenComputer: () => void;
  onOpenDownloads: () => void;
  onRefreshThreads: () => void | Promise<void>;
  onCloseDrawer?: () => void;
  style?: ViewStyle;
}

export const DEFAULT_SIDEBAR_WIDTH = 264;
export const RAIL_SIDEBAR_WIDTH = 56;

const WIDTH_MIN = 220;
const WIDTH_MAX = 340;
const clampWidth = (width: number) => Math.round(Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, width)));

export function Sidebar(props: SidebarProps) {
  const rail = () => !props.compact && props.collapsed;
  const dragWidth = signal<number | null>(null);
  const topHover = signal(false);
  const toggleFocus = signal(false);
  const historyFocus = signal(false);
  const historyHeight = signal(0);
  const accountOpen = signal(false);
  const historyHidden = () => rail() || Boolean(props.drawerHidden);
  let sidebarRef: ViewRef | undefined;
  let handleRef: ViewRef | undefined;
  let toggleRef: ViewRef | undefined;
  let dragStart = 0;
  let lastTap = 0;
  let moved = false;

  const expandedWidth = () => props.compact ? Math.min(300, windowSize().width * 0.86) : clampWidth(props.width);
  const innerWidth = () => dragWidth() ?? expandedWidth();
  const width = () => rail() ? RAIL_SIDEBAR_WIDTH : innerWidth();
  const toggleSize = () => sidebarTouch() ? 44 : sidebarRowHeight();
  const toggleLabel = () => t(rail() ? "nav.sidebar.expand" : "nav.sidebar.collapse");
  const focusToggle = () => toggleRef?.focus();
  let wasRail = rail();
  effect(() => {
    const collapsed = rail();
    if (wasRail === collapsed) return;
    wasRail = collapsed;
    if (collapsed) dragWidth.set(null);
    const duration = sidebarMotion("slower");
    if (duration) sidebarRef?.animateLayout({ type: "bezier", bezier: lookMetrics().motion.easeOut, duration });
  });
  effect(() => { if (rail() && historyFocus()) focusToggle(); });
  effect(() => { if (props.drawerHidden) accountOpen.set(false); });
  const close = () => props.onCloseDrawer?.();
  const navigate = (route: AppRoute) => { props.onNavigate(route); close(); };

  const finishResize = () => {
    const next = dragWidth();
    if (next !== null && moved) props.onResize(next);
    dragWidth.set(null);
  };
  const resize = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      // The responder takes the pointer from the focus transfer: focus the handle so keys work right after a drag.
      handleRef?.focus();
      dragStart = innerWidth();
      moved = false;
      dragWidth.set(dragStart);
    },
    onPanResponderMove: (_event, gesture) => {
      if (Math.abs(gesture.dx) >= 2) moved = true;
      if (moved) dragWidth.set(clampWidth(dragStart + gesture.dx));
    },
    onPanResponderRelease: () => {
      finishResize();
      const now = Date.now();
      if (!moved && now - lastTap < 320) {
        props.onResetWidth();
        lastTap = 0;
      } else lastTap = moved ? 0 : now;
    },
    onPanResponderTerminate: finishResize,
  });

  const nav = () => [
    { id: "new", glyph: "compose" as const, label: t("chat.newConversation"), action: () => { props.onNewChat(); close(); } },
    { id: "search", icon: "search", label: t("nav.sidebar.search"), action: props.onOpenSearch },
    { id: "bots", glyph: "bot" as const, label: t("bots.title"), action: () => navigate({ page: "bots" }) },
    { id: "projects", icon: "folder", label: t("projects.title"), action: () => navigate({ page: "projects" }) },
    { id: "computer", icon: "monitor", label: t("computer.title"), action: () => { props.onOpenComputer(); close(); } },
    { id: "tasks", glyph: "schedule" as const, label: t("tasks.title"), action: () => navigate({ page: "routines" }) },
  ];
  const active = computed(() => {
    if (props.searchActive) return "search";
    const route = props.route;
    if (props.computerActive || route.page === "computer") return "computer";
    if (route.page === "bots" || route.page === "projects") return route.page;
    if (route.page === "routines") return "tasks";
    return route.page === "chat" && !route.threadId ? "new" : null;
  });
  const activeIndex = () => nav().findIndex((item) => item.id === active());
  const name = () => sessionUser()?.display_name || sessionUser()?.username || "Ochi";
  const isAdmin = () => sessionUser()?.role === "admin";
  const showToggle = () => !rail() || topHover() || toggleFocus();
  const paper = () => Boolean(props.paper && !props.compact);
  const labelFade = () => ({ opacity: rail() ? 0 : 1, transitionProperty: "opacity", transitionDuration: sidebarMotion("base") });

  return (
    <View ref={(node) => { sidebarRef = node; }} web={{ element: "aside" }} accessibilityElementsHidden={props.drawerHidden}
      importantForAccessibility={props.drawerHidden ? "no-hide-descendants" : "auto"} class={`h-full shrink-0 relative overflow-hidden ${paper() ? "rounded-(--radius-lg)" : "border-r border-border"}`} style={{
      backgroundColor: paper() ? "transparent" : token(props.compact || !lookMetrics().sidebarFlat ? "sidebar" : "canvas"),
      width: width(), ...props.style,
    }}>
      <View class="h-full min-h-0 shrink-0" style={{ width: innerWidth() }}>
        <View class="relative flex-row items-center shrink-0" onMouseEnter={() => topHover.set(true)} onMouseLeave={() => topHover.set(false)}
          onFocusIn={() => toggleFocus.set(true)} onFocusOut={() => toggleFocus.set(false)} style={{
          height: 52 * sidebarDensity(), paddingTop: 12, paddingBottom: 6, paddingLeft: 17, gap: 8,
        }}>
          <Image src={brand} class="shrink-0" style={{ width: 22, height: 22, borderRadius: 6,
            opacity: rail() && showToggle() ? 0 : 1, transitionProperty: "opacity", transitionDuration: sidebarMotion("base"),
          }} />
          <Text class="text-foreground" style={{ fontFamily: token("font-ui"), fontSize: 15, fontWeight: "650", letterSpacing: -0.3, ...labelFade() }}>Ochi</Text>
          <Button ref={(node) => { toggleRef = node; }} accessibilityLabel={toggleLabel()} focusable={!props.drawerHidden}
            onPress={() => props.compact ? (props.onCloseDrawer ?? props.onToggleCollapse)() : props.onToggleCollapse()}
            class="absolute items-center justify-center rounded-(--radius-item) hover:bg-hover" focusVisibleStyle={sidebarFocus()}
            tooltip={rail() ? <Tooltip placement="right" class="bg-popover rounded-(--radius-sm) p-1.5"><Text class="text-xs text-foreground">{toggleLabel()}</Text></Tooltip> : undefined}
            style={{
              top: (52 * sidebarDensity() - toggleSize()) / 2 + 3, right: 12,
              height: toggleSize(), width: toggleSize(), opacity: showToggle() ? 1 : 0,
              transform: [{ translateX: rail() ? RAIL_SIDEBAR_WIDTH - innerWidth() : 0 }],
              transitionProperty: "transform, opacity", transitionDuration: sidebarMotion("slower"), transitionTimingFunction: sidebarEase(),
            }}>
            <Icon name="sidebar" tone="muted" strokeWidth={1.7} />
          </Button>
        </View>

        <View role="navigation" class="relative shrink-0 px-2 pt-0.5 pb-1.5" style={{ gap: 1 }}>
          <View class="absolute left-2 top-0.5 rounded-(--radius-item) bg-active" style={{
            width: width() - 16, height: sidebarRowHeight(), opacity: active() ? 1 : 0, pointerEvents: "none",
            transform: [{ translateY: Math.max(0, activeIndex()) * (sidebarRowHeight() + 1) }],
            transitionProperty: "transform, opacity", transitionDuration: dragWidth() === null ? sidebarMotion("slow") : 0,
            transitionTimingFunction: sidebarEase(),
          }} />
          <Each of={nav()} key={(item) => item.id}>
            {(item) => <WebSidebarNavRow item={item()} active={active() === item().id} rail={rail()} width={width() - 16} focusable={!props.drawerHidden}
              disabled={item().id === "new" && props.disabled} />}
          </Each>
        </View>

        <Scroll class="flex-1 min-h-0" role="navigation" accessibilityLabel={t("chat.conversations")}
          accessibilityElementsHidden={historyHidden()} importantForAccessibility={historyHidden() ? "no-hide-descendants" : "auto"}
          onFocusIn={() => { historyFocus.set(true); }} onFocusOut={() => historyFocus.set(false)}
          onLayout={({ bounds }) => historyHeight.set(bounds.size.height)} contentClass="px-2 pt-1 pb-2.5" style={{
            ...labelFade(), pointerEvents: historyHidden() ? "none" : "auto",
            maskImage: historyHeight() > 26 ? `linear-gradient(to bottom, transparent, black 10px, black ${historyHeight() - 16}px, transparent)` : undefined,
          }}>
          <WebSidebarBots bots={props.bots} route={props.route} hidden={historyHidden()} onNavigate={navigate}
            onCreate={() => { if (props.onCreateBot) { props.onCreateBot(); close(); } else navigate({ page: "bots", create: true }); }} />
          <WebSidebarHistory {...props} hidden={historyHidden()} onNavigate={navigate} />
        </Scroll>

        <View web={{ element: "footer" }} class="shrink-0 px-2 py-1.5 border-t" style={{ borderColor: rail() ? "transparent" : token("border"),
          transitionProperty: "border-color", transitionDuration: sidebarMotion("base"),
        }}>
          <Menu open={accountOpen()} onOpenChange={({ open }) => accountOpen.set(open)} placement="top" align="start" offset={4} margin={8} popupClass="min-w-[236px] rounded-(--radius-panel) p-[5px] gap-px"
            popupStyle={sidebarPopupStyle()} popupStartingStyle={sidebarPopupOffset(true)}
            popupEndingStyle={{ ...sidebarPopupOffset(true), transitionDuration: sidebarMotion("fast") }}
            trigger={
              <Button accessibilityLabel={t("nav.sidebar.accountMenu")} focusable={!props.drawerHidden} class="px-2 items-start justify-center overflow-hidden rounded-(--radius-item) hover:bg-hover aria-expanded:bg-hover"
                focusVisibleStyle={sidebarFocus()} style={{ width: width() - 16, height: 40 }}>
                <View class="flex-row items-center gap-2.5 shrink-0" style={{ width: innerWidth() - 32 }}>
                  <View class="w-6 h-6 rounded-full items-center justify-center shrink-0" style={{
                    backgroundImage: "linear-gradient(140deg, oklch(0.7 0.15 262), oklch(0.5 0.2 302))",
                    boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.2)",
                  }}>
                    <Text class="text-white" style={{ fontFamily: token("font-ui"), fontSize: 11, fontWeight: "600" }}>{name().slice(0, 1).toUpperCase()}</Text>
                  </View>
                  <View class="flex-1 min-w-0 flex-row items-baseline gap-2 overflow-hidden"
                    accessibilityElementsHidden={rail()} importantForAccessibility={rail() ? "no-hide-descendants" : "auto"} style={labelFade()}>
                    <Text testID="sidebar-account-name" class="min-w-0 shrink truncate text-foreground" style={{ ...sidebarFont(), fontWeight: "550" }}>{name()}</Text>
                    <Text class="shrink-0 truncate text-muted-foreground" style={{ ...sidebarFont("xs") }}>{t(isAdmin() ? "nav.sidebar.role.admin" : "nav.sidebar.role.user")}</Text>
                  </View>
                  <View class="shrink-0" style={labelFade()}><WebSidebarGlyph name="chevrons" /></View>
                </View>
              </Button>
            }>
            <Text class="text-muted-foreground" style={{ ...sidebarFont("xs"), paddingHorizontal: 9, paddingTop: 6, paddingBottom: 3 }}>{sessionUser()?.username ?? ""}</Text>
            <WebSidebarMenuAction icon="settings" label={t("settings.title")} onSelect={() => props.onNavigate({ page: "settings" })} />
            <If when={isAdmin()}>
              <WebSidebarMenuAction glyph="shieldCheck" label={t("nav.sidebar.admin")} onSelect={() => navigate({ page: "admin", section: "providers" })} />
            </If>
            <WebSidebarMenuAction glyph="language" label={t("settings.language")} onSelect={() => props.onNavigate({ page: "settings" })} />
            <WebSidebarMenuAction icon="download" label={t("updates.downloads.title")} onSelect={props.onOpenDownloads} />
            <MenuSeparator class="h-px m-1 bg-border" />
            <WebSidebarMenuAction icon="log-out" label={t("auth.signOut")} onSelect={() => void logout()} />
          </Menu>
        </View>
      </View>

      <If when={!props.compact && !rail()}>
        <View {...resize.panHandlers} ref={(node) => { handleRef = node; }} class="group absolute right-0 top-0 bottom-0 w-[6px] items-end z-10"
          style={{ cursor: "col-resize" }} focusable accessible role="adjustable"
          accessibilityLabel={t("nav.sidebar.resize")} accessibilityValue={{ min: WIDTH_MIN, max: WIDTH_MAX, now: width() }}
          captureKeys={["ArrowLeft", "ArrowRight", "Home", "End", "Enter"]}
          onKeyDown={({ key, modifiers }) => {
            const step = modifiers.shift ? 48 : 16;
            if (key === "ArrowLeft") props.onResize(clampWidth(innerWidth() - step));
            if (key === "ArrowRight") props.onResize(clampWidth(innerWidth() + step));
            if (key === "Home") props.onResize(WIDTH_MIN);
            if (key === "End") props.onResize(WIDTH_MAX);
            if (key === "Enter") props.onResetWidth();
          }}>
          <View class={`w-0.5 h-full rounded-full bg-primary group-hover:opacity-[.55] group-focus-visible:opacity-[.55] ${dragWidth() === null ? "opacity-0" : "opacity-[.55]"}`} />
        </View>
      </If>
    </View>
  );
}

function WebSidebarNavRow(props: {
  item: { id: string; icon?: IconName; glyph?: WebSidebarGlyphName; label: string; action: () => void };
  active: boolean; rail: boolean; width: number; focusable: boolean; disabled?: boolean;
}) {
  const hovered = signal(false);
  const primary = () => props.item.id === "new";
  const ink = () => primary() || props.active || hovered();
  return (
    <Button selected={props.active} disabled={props.disabled} focusable={props.focusable} accessibilityLabel={props.item.label} onPress={() => props.item.action()}
      class="relative flex-row items-center px-3 rounded-(--radius-item) shrink-0 gap-2.5 disabled:opacity-50"
      hoverStyle={props.active ? undefined : { backgroundColor: token("hover") }} focusVisibleStyle={sidebarFocus()}
      onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
      tooltip={props.rail ? <Tooltip placement="right" class="bg-popover rounded-(--radius-sm) p-1.5"><Text class="text-xs text-foreground">{props.item.label}</Text></Tooltip> : undefined}
      style={{ width: props.width, height: sidebarRowHeight(), transitionProperty: "background-color", transitionDuration: sidebarMotion("fast") }}>
      <If when={props.item.glyph} else={<Icon name={props.item.icon ?? "search"} size={16} strokeWidth={1.7} tone={ink() ? "foreground" : "muted"} />}>
        {(glyph) => <WebSidebarGlyph name={glyph()} color={token(primary() ? "primary" : ink() ? "foreground" : "muted-foreground")} />}
      </If>
      <Text class={`flex-1 min-w-0 truncate ${ink() ? "text-foreground" : "text-ink-2"}`} style={{
        ...sidebarFont(), fontWeight: primary() ? "550" : "450", opacity: props.rail ? 0 : 1,
        transitionProperty: "opacity", transitionDuration: sidebarMotion("base"),
      }}>{props.item.label}</Text>
      <If when={props.item.id === "search"}>
        <WebSidebarKey style={{ opacity: !props.rail && hovered() ? 1 : 0, transitionProperty: "opacity", transitionDuration: sidebarMotion("base") }}>
          {keymap.label("mod+k").replace("+", "")}
        </WebSidebarKey>
      </If>
    </Button>
  );
}

