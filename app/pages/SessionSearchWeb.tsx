import { Scroll, Text, View, computed, createMotion, effect, keymap, platform, signal, token, untracked, windowSize, type InputRef, type JSX, type ScrollRef, type ViewRef } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLocale, lookMetrics, sessionUser, transport } from "../lib/state";
import { Icon, LoadingDots, Skeleton } from "../ui";
import { WebSidebarGlyph, WebSidebarKey, sidebarFont, sidebarMenuHeight, sidebarMotion, sidebarShadow } from "../shell/WebSidebarChrome";
import type { SidebarThreadSummary } from "./routeTypes";
import type { SessionSearchModalProps } from "./SessionSearchModal";

export const SEARCH_DEBOUNCE_MS = 180;
const PAGE_SIZE = 25;

export interface SearchThread extends SidebarThreadSummary {
  excerpt?: string;
  project_name?: string;
}

export interface SearchPage {
  items: SearchThread[];
  next_cursor?: string | null;
}

export function normalizeSearchExcerpt(excerpt?: string | null): string {
  return excerpt ? excerpt.replace(/\s+/g, " ").trim() : "";
}

export function loadThreadSearchPage(query: string, cursor: string | null, signal: AbortSignal): Promise<SearchPage> {
  const path = `/api/v1/threads?kind=direct&limit=${PAGE_SIZE}`;
  return transport.get(`${path}${query ? `&q=${encodeURIComponent(query)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, signal);
}

function Highlight(props: { text: string; query: string }) {
  const index = () => props.query ? props.text.toLocaleLowerCase().indexOf(props.query.toLocaleLowerCase()) : -1;
  return <If when={index() >= 0} else={props.text}>
    {props.text.slice(0, index())}
    <Text style={{ backgroundColor: token("accent-soft-2"), borderRadius: 2 }}>{props.text.slice(index(), index() + props.query.length)}</Text>
    {props.text.slice(index() + props.query.length)}
  </If>;
}

function SectionTitle(props: { children: string; intro: boolean }) {
  return <SessionSearchRise intro={props.intro} index={0}>
    <Text class="text-subtle" style={{ ...sidebarFont("xs"), fontWeight: "500", paddingHorizontal: 9, paddingTop: 6, paddingBottom: 3 }}>{props.children}</Text>
  </SessionSearchRise>;
}

function SessionSearchRise(props: { intro: boolean; index: number; children?: JSX.Element }) {
  const intro = untracked(() => props.intro);
  const duration = untracked(() => sidebarMotion("slow"));
  const motion = createMotion(intro && duration ? { enter: {
    duration, delay: Math.min(untracked(() => props.index), 8) * 22 + 40, easing: lookMetrics().motion.easeOut,
    keyframes: [{ opacity: 0, translateY: 6 }, { opacity: 1, translateY: 0 }],
  } } : undefined);
  return <View class="shrink-0" style={motion.style}>{props.children}</View>;
}

function SessionSearchSkeleton() {
  return <View accessibilityLabel={t("process.status.loading")} accessibilityLiveRegion="polite">
    <Each of={[[58, 34], [72, 40], [46, 30]]} key="index">
      {(widths) => <View class="flex-row items-center gap-2.5" style={{ paddingHorizontal: 9, paddingVertical: 8 }}>
        <Skeleton width={16} height={16} rounded="pill" />
        <View class="flex-1 min-w-0 gap-1.5">
          <Skeleton width={`${widths()[0]}%`} height={10} />
          <Skeleton width={`${widths()[1]}%`} height={10} />
        </View>
      </View>}
    </Each>
  </View>;
}

export function SessionSearchWeb(props: SessionSearchModalProps) {
  const present = signal(false);
  const panel = createMotion();
  const scrim = createMotion();
  const input = signal<InputRef | null>(null);
  let afterClose: (() => void) | undefined;

  const dismiss = (action?: () => void) => {
    if (!props.open) return;
    if (platform.os === "web") afterClose = action;
    props.onClose();
    if (platform.os !== "web") action?.();
  };
  effect(() => {
    const open = props.open;
    const duration = sidebarMotion(open ? "slower" : "base");
    if (open) {
      afterClose = undefined;
      panel.opacity.set(duration ? 0 : 1);
      panel.scale.set(duration ? 0.96 : 1);
      panel.translateY.set(duration ? 10 : 0);
      present.set(true);
      scrim.opacity.set(duration ? 0 : 1);
      if (duration) {
        void scrim.play({ duration: sidebarMotion("slow"), easing: lookMetrics().motion.easeOut, keyframes: { opacity: [0, 1] } });
        void panel.play({ duration, easing: lookMetrics().motion.easeOut, keyframes: {
          opacity: [{ value: 0, offset: 0 }, { value: 1, offset: sidebarMotion("slow") / duration }, { value: 1, offset: 1 }],
          scale: [0.96, 1], translateY: [10, 0],
        } });
      }
    } else if (untracked(present)) {
      if (!duration) { present.set(false); return; }
      void scrim.play({ duration, easing: lookMetrics().motion.easeOut, keyframes: { opacity: [1, 0] } });
      void panel.play({ duration, easing: lookMetrics().motion.easeOut, keyframes: [
        { opacity: 1, scale: 1, translateY: 0 }, { opacity: 0, scale: 0.97, translateY: 6 },
      ] })
        .then(({ finished }) => { if (finished && !props.open) present.set(false); });
    }
  });
  effect(() => {
    if (present()) return keymap.bind("escape", () => dismiss(), { when: "always" });
  });

  return <Dialog open={present()} animation="none" role="dialog"
    class="flex-1 items-center justify-start" style={{ paddingTop: windowSize().height * 0.12 + 24, pointerEvents: "box-none" }}
    backdropClass="bg-scrim" backdropStyle={{ opacity: scrim.opacity }} accessibilityLabel={t("nav.search.conversations")}
    closeOnEscape={false} closeOnBackdropPress={false} closeOnSwipe={false}
    onOpen={() => { if (platform.os === "web" && props.open) input()?.focus(); }}
    onCancel={() => dismiss()}
    onClose={() => {
      // The Web runner starts removing the dialog's history entry before onClose
      // and queues URL writes until that traversal lands.
      const action = afterClose;
      afterClose = undefined;
      if (!props.open) {
        input.set(null);
        action?.();
      }
    }}>
    <If when={present()}>
      <View class="overflow-hidden shrink-0 rounded-(--radius-xl) bg-raised" style={{
        width: windowSize().width <= 760 ? windowSize().width - 24 : Math.min(560, windowSize().width - 32),
        maxHeight: Math.min(520, windowSize().height * 0.8), pointerEvents: props.open ? "auto" : "none",
        boxShadow: sidebarShadow("modal"), ...panel.style,
      }}>
        <SessionSearchResults {...props} inputRef={input.set} onSelect={dismiss} />
      </View>
    </If>
  </Dialog>;
}

function SessionSearchResults(props: SessionSearchModalProps & {
  inputRef: (ref: InputRef) => void;
  onSelect: (action: () => void) => void;
}) {
  const query = signal("");
  const search = computed(() => query().trim());
  const resultQuery = signal("");
  const source = signal<SearchThread[]>([]);
  const cursor = signal<string | null>(null);
  const error = signal("");
  const intro = signal(true);
  const initialLoading = signal(true);
  const loadingMore = signal(false);
  const active = signal(0);
  const focused = signal(false);
  const rowRefs = signal(new Map<string, ViewRef>());
  const list = signal<ScrollRef | null>(null);
  let request: AbortController | undefined;
  let wasClosed = false;

  effect(() => {
    const timer = setTimeout(() => intro.set(false), 700);
    return () => clearTimeout(timer);
  });
  effect(() => {
    if (!props.open) { wasClosed = true; return; }
    if (wasClosed) {
      wasClosed = false;
      query.set("");
    }
    const value = search();
    const controller = new AbortController();
    request = controller;
    active.set(0);
    initialLoading.set(true);
    loadingMore.set(false);
    error.set("");
    untracked(list)?.scrollTo({ y: 0, animated: false });
    const timer = setTimeout(() => {
      void loadThreadSearchPage(value, null, controller.signal)
        .then((page) => {
          if (controller.signal.aborted) return;
          source.set(page.items);
          cursor.set(page.next_cursor ?? null);
          resultQuery.set(value);
        })
        .catch((reason: unknown) => {
          if (controller.signal.aborted) return;
          error.set(reason instanceof Error ? reason.message : t("error.search"));
          cursor.set(null);
          resultQuery.set(value);
        })
        .finally(() => { if (!controller.signal.aborted) initialLoading.set(false); });
    }, value ? SEARCH_DEBOUNCE_MS : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  async function showMore() {
    const after = cursor();
    const controller = request;
    if (!after || !controller || loadingMore() || initialLoading() || resultQuery() !== search()) return;
    loadingMore.set(true);
    error.set("");
    try {
      const page = await loadThreadSearchPage(search(), after, controller.signal);
      if (controller.signal.aborted) return;
      source.update((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...page.items.filter((item) => !seen.has(item.id))];
      });
      cursor.set(page.next_cursor ?? null);
    } catch (reason: unknown) {
      if (!controller.signal.aborted) error.set(reason instanceof Error ? reason.message : t("error.load"));
    } finally {
      if (!controller.signal.aborted) loadingMore.set(false);
    }
  }

  const commands = computed(() => {
    const actions = [
      { id: "new", icon: "compose", label: t("chat.newConversation"), run: props.onNewChat },
      { id: "settings", icon: "settings", label: t("settings.title"), run: () => props.onNavigate({ page: "settings" }) },
      { id: "sidebar", icon: "sidebar", label: t(props.sidebarExpanded === false ? "nav.sidebar.expand" : "nav.sidebar.collapse"), hint: keymap.label("mod+b").replace("+", ""), run: props.onToggleSidebar },
    ];
    if (sessionUser()?.role === "admin") actions.push({ id: "admin", icon: "check", label: t("nav.sidebar.admin"), run: () => props.onNavigate({ page: "admin", section: "providers" }) });
    const term = search().toLocaleLowerCase();
    return actions.filter((action) => !term || action.label.toLocaleLowerCase().includes(term));
  });
  const loading = () => initialLoading() || resultQuery() !== search();
  const items = computed(() => loading() || error() ? [] : source());
  const resultIds = () => [...commands().map((item) => `cmd-${item.id}`), ...items().map((item) => `search-${item.id}`)];
  const highlighted = () => resultIds()[active()];
  const selectThread = (threadId: string) => props.onSelect(() => props.onNavigate({ page: "chat", threadId }));
  const selectActive = () => {
    const index = active();
    const command = commands()[index];
    if (command) { props.onSelect(command.run); return; }
    const item = items()[index - commands().length];
    if (item) selectThread(item.id);
  };
  const bindRow = (id: string, node: ViewRef) => rowRefs.update((current) => new Map(current).set(id, node));
  const move = (change: number) => {
    const ids = resultIds();
    const index = Math.max(0, Math.min(ids.length - 1, active() + change));
    active.set(index);
    rowRefs().get(ids[index])?.reveal({ vertical: "nearest", animated: false });
  };
  effect(() => {
    if (!props.open || !focused()) return;
    return keymap.bind({ down: () => move(1), up: () => move(-1) }, { when: "always", overFocused: true, repeat: true });
  });
  const rowClass = (selected: boolean) => `w-full rounded-(--radius-sm) flex-row items-center hover:bg-hover ${selected ? "bg-hover" : ""}`;

  return <>
    <View class="h-[52px] shrink-0 flex-row items-center gap-2.5 px-4 border-b border-border">
      <Icon name="search" size={16} strokeWidth={1.7} tone="muted" />
      <Input ref={props.inputRef} autoFocus maxLength={200} value={query()} onChange={({ value }) => query.set(value)} placeholder={t("nav.palette.placeholder")}
        onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
        role="combobox" accessibilityLabel={t("nav.search.allConversations")} accessibilityState={{ expanded: Boolean(resultIds().length) }}
        accessibilityControls={list()} accessibilityActiveDescendant={rowRefs().get(highlighted()) ?? null}
        submitBehavior="submit" onSubmit={selectActive}
        class="flex-1 h-full min-w-0 bg-transparent text-foreground" style={{ ...sidebarFont("ui", 1), placeholderColor: token("subtle") }} />
      <WebSidebarKey>Esc</WebSidebarKey>
    </View>
    <Scroll ref={(node) => list.set(node)} class="shrink" contentClass="p-1.5" contentStyle={{ gap: 1 }}
      role="listbox" accessibilityLabel={t("nav.search.results")} accessibilityState={{ busy: loading() }}
      style={{ minHeight: 80, maxHeight: Math.min(440, windowSize().height * 0.6, windowSize().height * 0.8 - 52) }}>
      <If when={commands().length}><SectionTitle intro={intro()}>{t("nav.palette.commands")}</SectionTitle></If>
      <Each of={commands()} key={(command) => command.id}>
        {(command, index) => <SessionSearchRise intro={intro()} index={index()}>
          <Button ref={(node) => bindRow(`cmd-${command().id}`, node)} focusable={false} role="option"
            selected={active() === index()} onMouseEnter={() => active.set(index())} onPress={() => props.onSelect(command().run)}
            class={rowClass(active() === index())} style={{ minHeight: sidebarMenuHeight(), paddingHorizontal: 9, gap: 9 }}>
            <If when={command().icon === "compose"} else={<Icon name={command().icon} size={15} tone="muted" strokeWidth={1.7} />}>
              <WebSidebarGlyph name="compose" size={15} />
            </If>
            <Text class="flex-1 min-w-0 truncate text-foreground" style={{ ...sidebarFont() }}>{command().label}</Text>
            <If when={command().hint}>{(hint) => <WebSidebarKey>{hint()}</WebSidebarKey>}</If>
          </Button>
        </SessionSearchRise>}
      </Each>
      <If when={error() || !loading() && !items().length && !commands().length}>
        <Text accessibilityLiveRegion="polite" class={`text-center ${error() ? "text-destructive" : "text-muted-foreground"}`} style={{
          paddingVertical: 28, paddingHorizontal: 12, ...sidebarFont("sm"),
        }}>{error() || t("nav.search.noConversations")}</Text>
      </If>
      <If when={loading()}><SessionSearchSkeleton /></If>
      <If when={items().length}><SectionTitle intro={intro()}>{t("nav.palette.conversations")}</SectionTitle></If>
      <Each of={items()} key={(item) => item.id}>
        {(item, index) => {
          const position = () => commands().length + index();
          const selected = () => active() === position();
          return <SessionSearchRise intro={intro()} index={position()}>
            <Button ref={(node) => bindRow(`search-${item().id}`, node)} role="option" focusable={false}
              selected={selected()} onMouseEnter={() => active.set(position())} onPress={() => selectThread(item().id)}
              class={`${rowClass(selected())} items-start`} style={{ paddingHorizontal: 9, paddingVertical: 7, gap: 9 }}>
              <View class="mt-0.5"><WebSidebarGlyph name="message" size={15} /></View>
              <View class="flex-1 min-w-0" style={{ gap: 1 }}>
                <Text class="truncate text-foreground" style={{ ...sidebarFont(), fontWeight: "500" }}>
                  <Highlight text={item().title || t("chat.newConversation")} query={search()} />
                </Text>
                <If when={item().excerpt}>
                  {(excerpt) => <Text class="truncate text-muted-foreground" style={{ ...sidebarFont("xs") }}>
                    <Highlight text={normalizeSearchExcerpt(excerpt())} query={search()} />
                  </Text>}
                </If>
                <Text class="truncate text-muted-foreground" style={{ ...sidebarFont("xs") }}>
                  {`${item().project_name ? `${item().project_name} · ` : ""}${new Date(item().updated_at).toLocaleDateString(activeLocale(), { month: "short", day: "numeric", year: "numeric" })}`}
                </Text>
              </View>
              <If when={selected()}><WebSidebarGlyph name="enter" size={15} /></If>
            </Button>
          </SessionSearchRise>;
        }}
      </Each>
      <If when={!loading() && cursor()}>
        <Button onPress={() => void showMore()} disabled={loadingMore()} class="w-full rounded-(--radius-sm) items-center justify-center hover:bg-hover" style={{ minHeight: sidebarMenuHeight() }}>
          <If when={loadingMore()} else={<Text class="text-muted-foreground" style={{ ...sidebarFont() }}>{t("common.loadMore")}</Text>}>
            <LoadingDots label={t("process.status.loading")} />
          </If>
        </Button>
      </If>
    </Scroll>
  </>;
}
