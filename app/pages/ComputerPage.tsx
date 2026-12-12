import {
  Animated, AnimatedValue, Easing, Scroll, Text, View, WebView, cleanup, colorScheme,
  computed, effect, platform, reduceMotion, safeAreaInsets, signal, token,
  untracked, type NativeComponentRef, type WebViewRef,
} from "nsh";
import { currentWindow, isAvailable as desktopAvailable, type WindowMode } from "nsh/desktop";
import { Dialog } from "nsh/base";
import { t } from "nsh/i18n";
import { SecureAuth } from "ochi/core";
import { activeLocale, mainAssistantId, transport } from "../lib/state";
import { logFailure } from "../lib/log";
import { OchiApiError, enc, query } from "../lib/transport";
import { Button, EmptyState, Icon, IconButton, StatusPill, type BadgeTone } from "../ui";
import { ResourceQueueCard } from "../ui/ProcessView";
import type { AppRoute, PageComponentProps } from "./routeTypes";
import type { ComputerStateDto } from "./settings/api";
import { errorText, poll } from "./settings/kit";
import {
  BrowserComputerFrame, computerFrameBridge, configureComputerView, focusComputerKeyboard,
  hasComputerViewControls, localizeComputerFrame, type ComputerFrameMessage,
} from "./ComputerFrame";

export type ComputerRoute = Extract<AppRoute, { page: "computer" }>;

const STATE_POLL_MS = 3000;
const QUEUE_POLL_MS = 700;
const CONNECTION_TIMEOUT_MS = 50_000;
const browser = platform.os === "web";
const nativeMobile = platform.os === "ios" || platform.os === "android";

type Mode = "ai" | "manual" | "idle";
type Phase = "connecting" | "live" | "lost";
type ActivityKey = "computer.logConnected" | "computer.logDisconnected" | "computer.logTookOver"
  | "computer.logReleased" | "computer.logOchiStarted" | "computer.logOchiStopped";

interface ComputerScope {
  origin: string;
  assistantId: string | null;
}

interface FrameSource {
  id: number;
  target: URL;
  bootstrap?: { src: string; headers: Record<string, string> };
}

interface TakeoverWait {
  request_id: string;
  waiting_ahead: number;
  active_wait_ms: number;
  observed_at: string;
}

function parseOrigin(base: string): string {
  try {
    const url = new URL(base);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.origin;
  } catch { /* Server setup has no configured origin yet. */ }
  return "";
}

// ── Connecting scan-line ─────────────────────────────────────────────────────

function ScanLine(props: { label: string }) {
  const progress = new AnimatedValue(0);
  effect(() => {
    if (reduceMotion()) {
      progress.set(0.5);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(progress, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.sin) }),
        Animated.timing(progress, { toValue: 0, duration: 1100, easing: Easing.inOut(Easing.sin) }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  });
  const top = progress.interpolate({ inputRange: [0, 1], outputRange: [0, 62] });

  return (
    <View class="items-center gap-3">
      <View class="w-[96px] h-[64px] rounded-(--radius-panel) border border-border bg-sunken overflow-hidden items-center justify-center">
        <Icon name="monitor" size={28} tone="muted" />
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            height: 2,
            backgroundColor: token("primary"),
            transform: reduceMotion() ? undefined : [{ translateY: top }],
          }}
        />
      </View>
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
    </View>
  );
}

// ── AI-in-control frame glow ─────────────────────────────────────────────────

function AiGlow() {
  const pulse = new AnimatedValue(1);
  effect(() => {
    if (reduceMotion()) {
      pulse.set(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.35, duration: 1100, easing: Easing.inOut(Easing.sin) }),
        Animated.timing(pulse, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.sin) }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  });
  return (
    <View
      class="absolute inset-0 rounded-(--radius-panel) border-2 border-primary pointer-events-none"
      style={{ opacity: pulse }}
    />
  );
}

// ── Viewer ───────────────────────────────────────────────────────────────────

export interface ComputerViewerProps {
  /** Assistant or Bot whose Computer to show; the main assistant's when omitted. */
  computerId?: string | null;
  /**
   * A top-level modal is open. WebView2 on Windows paints above overlays, so the viewer collapses
   * its WebView meanwhile; other platforms composite overlays correctly and ignore it.
   */
  obscured?: boolean;
  /** Docked in another surface: no outer border, the host provides the chrome around it. */
  embedded?: boolean;
  /** Desktop only: moves the viewer into its own window. The button is shown when a callback is given. */
  onPopOut?: () => void;
  onClose?: () => void;
  /** The viewer owns this entire secondary window and can use its native full-screen mode. */
  standaloneWindow?: boolean;
  standalonePage?: boolean;
}

/** Both the normal route and dock share one target-scoped viewer. */
export function ComputerViewer(props: ComputerViewerProps) {
  const scope = computed<ComputerScope>(() => ({
    origin: parseOrigin(transport.effectiveOrigin),
    assistantId: props.computerId ?? mainAssistantId(),
  }));
  return (
    <Each of={[scope()]} key={(target) => JSON.stringify(target)}>
      {(target) => <ComputerSession {...props} scope={target()} />}
    </Each>
  );
}

function ComputerSession(props: ComputerViewerProps & { scope: ComputerScope }) {
  const { origin, assistantId } = props.scope;
  const state = signal<ComputerStateDto | null>(null);
  const stateError = signal<string | null>(null);
  const switching = signal(false);
  const controlAttempt = signal<string | null>(null);
  const queue = signal<TakeoverWait | null>(null);
  const cancellingWait = signal(false);
  const controlError = signal<string | null>(null);
  const phase = signal<Phase>("connecting");
  const frameError = signal<string | null>(null);
  const frame = signal<FrameSource | null>(null);
  const viewReady = signal(false);
  const fit = signal(true);
  const pan = signal(false);
  const activity = signal<{ key: ActivityKey; at: number }[]>([]);
  const activityOpen = signal(false);
  const fullscreen = signal(false);
  const viewport = props.standaloneWindow && desktopAvailable ? currentWindow() : null;
  let priorWindowMode: WindowMode = "normal";
  let stateRequest: AbortController | undefined;
  let controlRequest: AbortController | undefined;
  let cancelWaitRequest: AbortController | undefined;
  let authRequest: AbortController | undefined;
  let liveTimer: number | undefined;
  let nextFrame = 0;
  let ref: WebViewRef | undefined;
  let browserRef: NativeComponentRef | undefined;
  let mounted = true;

  cleanup(() => {
    mounted = false;
    stateRequest?.abort();
    controlRequest?.abort();
    cancelWaitRequest?.abort();
    authRequest?.abort();
    clearTimeout(liveTimer);
  });

  const mode = (): Mode => state()?.control_enabled ? "manual" : state()?.owner_run_id ? "ai" : "idle";
  const setPhase = (next: Phase) => {
    const previous = phase();
    if (previous === next) return;
    phase.set(next);
    if (next === "live") record("computer.logConnected");
    if (next === "lost") record("computer.logDisconnected");
  };
  const record = (key: ActivityKey) => activity.update((items) => [{ key, at: Date.now() }, ...items].slice(0, 40));
  const updateState = (next: ComputerStateDto) => {
    const previous = state();
    if (previous?.control_enabled !== next.control_enabled) {
      if (next.control_enabled) record("computer.logTookOver");
      else if (previous?.control_enabled) record("computer.logReleased");
    }
    if (Boolean(previous?.owner_run_id) !== Boolean(next.owner_run_id)) {
      record(next.owner_run_id ? "computer.logOchiStarted" : "computer.logOchiStopped");
    }
    state.set(next);
  };
  const refreshState = async () => {
    if (!origin || switching() || stateRequest) return;
    const request = new AbortController();
    stateRequest = request;
    try {
      const next = await transport.get<ComputerStateDto>(`/api/v1/computer/state${query({ assistant_id: assistantId })}`, request.signal);
      if (request.signal.aborted) return;
      updateState(next);
      stateError.set(null);
    } catch (reason) {
      if (!request.signal.aborted) stateError.set(errorText(reason));
    } finally {
      if (stateRequest === request) stateRequest = undefined;
    }
  };
  void refreshState();
  poll(refreshState, STATE_POLL_MS);

  effect(() => {
    const controlId = controlAttempt();
    if (!controlId) return;
    const request = new AbortController();
    const path = `/api/v1/computer/state${query({ assistant_id: assistantId, control_id: controlId })}`;
    let timer: ReturnType<typeof setTimeout>;
    const sampleQueue = async () => {
      try {
        const latest = await transport.get<ComputerStateDto & { queue?: TakeoverWait }>(path, request.signal);
        if (!request.signal.aborted) queue.set(latest.queue ?? null);
      } catch (reason) {
        // The foreground control request surfaces the operation's final error.
        if (!request.signal.aborted) logFailure("Reading the takeover queue")(reason);
      } finally {
        if (!request.signal.aborted) timer = setTimeout(() => void sampleQueue(), QUEUE_POLL_MS);
      }
    };
    void sampleQueue();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  });

  const frameTarget = (manual: boolean) => new URL(`/computer-frame${query({
    assistant_id: assistantId,
    locale: activeLocale(),
    theme: colorScheme(),
    control: manual ? "1" : undefined,
  })}`, origin);
  const failFrame = (message: string) => {
    clearTimeout(liveTimer);
    frameError.set(message);
    viewReady.set(false);
    setPhase("lost");
  };
  const load = async (manual: boolean) => {
    authRequest?.abort();
    clearTimeout(liveTimer);
    ref = undefined;
    browserRef = undefined;
    frame.set(null);
    frameError.set(null);
    viewReady.set(false);
    setPhase("connecting");
    if (!origin) {
      failFrame(t("pages.computer.noServer"));
      return;
    }
    const target = frameTarget(manual);
    const request = new AbortController();
    authRequest = request;
    const id = ++nextFrame;
    try {
      if (browser) {
        // The fixed same-origin route receives the browser's existing session cookie.
        frame.set({ id, target });
      } else if (SecureAuth.usesCookies()) {
        await transport.send("POST", "/api/v1/auth/webview", undefined, request.signal);
        if (!request.signal.aborted) frame.set({ id, target });
      } else {
        const token = SecureAuth.getToken(transport.origin);
        if (!token) {
          failFrame(t("computer.connectError"));
          return;
        }
        frame.set({ id, target, bootstrap: {
          src: `${origin}/api/v1/auth/webview?next=${enc(target.pathname + target.search)}`,
          headers: { Authorization: `Bearer ${token}` },
        } });
      }
      if (!request.signal.aborted) liveTimer = setTimeout(() => {
        if (phase() === "connecting") failFrame(t("computer.disconnectedHint"));
      }, CONNECTION_TIMEOUT_MS);
    } catch (reason) {
      if (!request.signal.aborted) failFrame(errorText(reason));
    }
  };
  const manual = computed(() => mode() === "manual");
  const collapsed = () => Boolean(props.obscured) && platform.os === "windows";
  effect(() => {
    const controls = manual();
    const hidden = collapsed();
    const expanded = fullscreen();
    // The in-app full-screen dialog has a separate native surface. Reattach its viewer to the same lease.
    if (!expanded && hidden) {
      authRequest?.abort();
      clearTimeout(liveTimer);
      frame.set(null);
      return;
    }
    untracked(() => { void load(controls); });
  });

  const setControl = async (enabled: boolean) => {
    if (switching()) return;
    stateRequest?.abort();
    stateRequest = undefined;
    const request = new AbortController();
    const attempt = enabled ? crypto.randomUUID() : null;
    controlRequest = request;
    switching.set(true);
    controlError.set(null);
    controlAttempt.set(attempt);
    try {
      const next = await transport.post<ComputerStateDto>("/api/v1/computer/control", {
        enabled, assistant_id: assistantId, control_id: attempt,
      }, request.signal);
      if (!request.signal.aborted) updateState(next);
    } catch (reason) {
      if (!request.signal.aborted && !(cancellingWait() && reason instanceof OchiApiError && reason.code === "computer_wait_cancelled")) {
        controlError.set(errorText(reason));
      }
    } finally {
      if (mounted && controlRequest === request) {
        controlRequest = undefined;
        controlAttempt.set(null);
        queue.set(null);
        switching.set(false);
        void refreshState();
      }
    }
  };
  const cancelTakeoverWait = async () => {
    const attempt = controlAttempt();
    const waiting = queue();
    if (!attempt || !waiting || cancellingWait()) return;
    const request = new AbortController();
    const takeover = controlRequest;
    cancelWaitRequest = request;
    cancellingWait.set(true);
    controlError.set(null);
    try {
      await transport.send("POST", "/api/v1/computer/control/cancel", {
        assistant_id: assistantId, control_id: attempt, request_id: waiting.request_id,
      }, request.signal);
      if (controlRequest === takeover) {
        queue.set(null);
        takeover?.abort();
      }
    } catch (reason) {
      if (!request.signal.aborted && controlRequest === takeover) {
        if (reason instanceof OchiApiError && reason.code === "computer_wait_cancelled") queue.set(null);
        else controlError.set(errorText(reason));
      }
    } finally {
      if (mounted && cancelWaitRequest === request) {
        cancelWaitRequest = undefined;
        cancellingWait.set(false);
      }
    }
  };
  const reconnect = () => {
    void refreshState();
    void load(manual());
  };
  const applyView = (script: string, source: FrameSource) => {
    if (frame()?.id === source.id) return ref?.evaluate(script, { timeout: 2000 });
  };
  const prepareView = async (source: FrameSource) => {
    try {
      const result = await applyView(hasComputerViewControls(source.target), source);
      if (mounted && frame()?.id === source.id) viewReady.set(result?.value === true);
    } catch (reason) {
      // A newer frame may have replaced this navigation.
      logFailure("Preparing the Computer view")(reason);
    }
  };
  const expanded = () => viewport ? viewport.state()?.mode === "fullScreen" : fullscreen();
  const toggleFullscreen = () => {
    if (viewport) {
      const current = viewport.state()?.mode ?? "normal";
      if (current === "fullScreen") viewport.setMode(priorWindowMode);
      else {
        priorWindowMode = current;
        viewport.setMode("fullScreen");
      }
    } else fullscreen.set(!fullscreen());
  };
  const onFrameMessage = (source: FrameSource, message: ComputerFrameMessage) => {
    if (!mounted || frame()?.id !== source.id) return;
    if (!message || message.source !== "ochi-computer-frame") return;
    if (message.type === "connected" && message.control === (source.target.searchParams.get("control") === "1")) {
      clearTimeout(liveTimer);
      frameError.set(null);
      setPhase("live");
      if (browser) viewReady.set(true);
      else void prepareView(source);
    } else if (message.type === "exit-fullscreen") {
      if (expanded()) toggleFullscreen();
    } else if (message.type === "disconnected" || message.type === "error") {
      failFrame(t("computer.disconnectedHint"));
    }
  };
  effect(() => {
    if (browser) return;
    const source = frame();
    const theme = colorScheme();
    const locale = activeLocale();
    if (source && viewReady()) ref?.injectJavaScript(localizeComputerFrame(source.target, theme, locale));
  });
  effect(() => {
    if (browser) return;
    const source = frame();
    const scale = fit();
    const drag = pan();
    const full = expanded();
    if (source && viewReady()) ref?.injectJavaScript(configureComputerView(source.target, scale, drag, full));
  });

  const status = (): { label: string; tone: BadgeTone; pulsing: boolean } => {
    if (!state()) return stateError()
      ? { label: t("computer.unavailable"), tone: "warning", pulsing: false }
      : { label: t("computer.connecting"), tone: "neutral", pulsing: true };
    if (!state()?.available) return { label: t("computer.unavailable"), tone: "warning", pulsing: false };
    if (queue()) return { label: t("computer.queuedPill"), tone: "warning", pulsing: true };
    if (mode() === "ai") return { label: t("computer.aiControlling"), tone: "accent", pulsing: true };
    if (manual()) return { label: t("computer.youControlling"), tone: "success", pulsing: false };
    if (phase() === "lost") return { label: t("computer.disconnectedTitle"), tone: "warning", pulsing: false };
    if (phase() === "connecting") return { label: t("computer.connecting"), tone: "neutral", pulsing: true };
    return { label: t("computer.watching"), tone: "neutral", pulsing: false };
  };

  // Windows composites the desktop WebView over sibling views.
  const queueOverlay = () => phase() === "live" && platform.os !== "windows";
  const renderQueue = (waiting: TakeoverWait) => (
    <ResourceQueueCard
      progress={{ ...waiting, resource: "desktop", status: "waiting" }}
      manual
      cancelling={cancellingWait()}
      onCancel={() => void cancelTakeoverWait()}
    />
  );

  const renderViewer = (modal = false) => (
    <ComputerViewport
      safeArea={
        modal || (props.standalonePage && nativeMobile)
          ? "all"
          : nativeMobile && !props.standaloneWindow
            ? "dock"
            : "none"
      }
    >
      <View class="px-3 py-1 border-b border-border bg-raised">
        <View class="min-h-9 flex-row flex-wrap items-center gap-1.5">
          <Icon name="monitor" size={15} tone="ink2" />
          <Text class="text-[13px] font-medium text-foreground">{t("computer.title")}</Text>
          <StatusPill label={status().label} tone={status().tone} pulsing={status().pulsing} />
          <View class="flex-1" />
          <If when={viewReady()}>
            <IconButton icon={fit() ? "zoom-in" : "zoom-out"} size="sm" selected={!fit()} accessibilityLabel={t(fit() ? "computer.actualSize" : "computer.fit")} onPress={() => {
              if (!fit()) pan.set(false);
              fit.set(!fit());
            }} />
            <If when={!fit()}>
              <IconButton icon="sliders" size="sm" selected={pan()} accessibilityLabel={t("computer.dragView")} onPress={() => pan.set(!pan())} />
            </If>
          </If>
          <IconButton icon="maximize" size="sm" selected={expanded()} accessibilityLabel={t(expanded() ? "common.exitFullscreen" : "common.fullscreen")} onPress={toggleFullscreen} />
          <IconButton icon="refresh" size="sm" accessibilityLabel={t("computer.reconnect")} onPress={reconnect} />
          <If when={!modal && props.onPopOut && platform.desktop && desktopAvailable}>
            <IconButton icon="external-link" size="sm" accessibilityLabel={t("pages.computer.popOut")} onPress={() => props.onPopOut?.()} />
          </If>
          <If when={!modal && props.onClose}>
            <IconButton icon="x" size="sm" accessibilityLabel={t("common.close")} onPress={() => props.onClose?.()} />
          </If>
        </View>
      </View>
      <If when={controlError()}>
        <Text class="px-3 py-1.5 border-b border-border bg-danger-soft text-xs text-destructive" accessibilityLiveRegion="polite">{controlError()}</Text>
      </If>
      <If when={!queueOverlay() ? queue() : null}>
        {(waiting) => <View class="px-2 pt-2">{renderQueue(waiting())}</View>}
      </If>
      <View class="flex-1 min-h-0 p-1.5">
        <View class="flex-1 rounded-(--radius-panel) overflow-hidden bg-sunken border border-border">
          <If when={modal || !collapsed()} else={
            <View class="flex-1 items-center justify-center p-6">
              <Text class="text-xs text-muted-foreground text-center">{t("pages.computer.obscured")}</Text>
            </View>
          }>
            <Each of={frame() ? [frame()!] : []} key={(source) => source.id}>
              {(item) => {
                const source = item();
                if (browser) return (
                  <BrowserComputerFrame
                    ref={(node) => { browserRef = node; }}
                    class="flex-1"
                    target={source.target.href}
                    title={t("computer.title")}
                    presentation={{ theme: colorScheme(), locale: activeLocale(), fit: fit(), pan: pan(), fullscreen: expanded() }}
                    onStatus={(message) => onFrameMessage(source, message)}
                  />
                );
                return (
                  <WebView
                    ref={(node) => {
                      ref = node;
                      if (source.bootstrap) node.load(source.bootstrap);
                    }}
                    class="flex-1"
                    src={source.bootstrap ? undefined : source.target.href}
                    incognito={false}
                    focusable={manual() && platform.desktop}
                    javaScriptEnabled
                    scrollable={false}
                    zoomable={false}
                    allowOrigin={source.target.origin}
                    allowNavigation={[source.target.hostname]}
                    injectedJavaScriptBeforeContentLoaded={computerFrameBridge(source.target)}
                    onLoad={({ url }) => {
                      if (frame()?.id !== source.id) return;
                      if (url !== source.target.href && url !== source.bootstrap?.src && url !== "about:blank") {
                        ref?.stopLoading();
                        failFrame(t("computer.connectError"));
                      }
                    }}
                    onMessage={({ data }) => {
                      let message: ComputerFrameMessage;
                      try { message = JSON.parse(data); } catch { return; }
                      onFrameMessage(source, message);
                    }}
                    onError={() => {
                      if (frame()?.id === source.id) failFrame(t("computer.connectError"));
                    }}
                  />
                );
              }}
            </Each>
            <If when={mode() === "ai" && phase() === "live"}><AiGlow /></If>
            <If when={phase() !== "live"}>
              <View class="absolute inset-0 items-center justify-center bg-sunken p-4">
                <If when={phase() === "connecting"} else={
                  <EmptyState
                    icon="alert-circle"
                    title={t("computer.disconnectedTitle")}
                    description={frameError() ?? t("computer.disconnectedHint")}
                    action={<Button icon="refresh" label={t("computer.reconnect")} onPress={reconnect} />}
                  />
                }>
                  <ScanLine label={t("computer.connecting")} />
                </If>
              </View>
            </If>
            <If when={queueOverlay() ? queue() : null}>
              {(waiting) => (
                <View class="absolute inset-0 items-center justify-center p-3" style={{ pointerEvents: "box-none" }}>
                  <View class="w-full max-w-[440px]">{renderQueue(waiting())}</View>
                </View>
              )}
            </If>
          </If>
        </View>
      </View>
      <View class="flex-row flex-wrap items-center gap-2 px-3 py-1.5 border-t border-border bg-raised">
        <If when={state()?.available || manual()}>
          <If when={queue()} else={
            <Button
              size="sm"
              variant={manual() ? "secondary" : "primary"}
              icon={manual() ? "bot" : "user"}
              label={t(manual() ? "computer.returnToOchi" : "computer.takeover")}
              loading={switching()}
              onPress={() => void setControl(!manual())}
            />
          }>
            <Button size="sm" variant="secondary" label={t("computer.cancelWait")} loading={cancellingWait()} onPress={() => void cancelTakeoverWait()} />
          </If>
        </If>
        <If when={viewReady() && manual() && platform.desktop && !pan()}>
          <Button size="sm" variant="ghost" label={t("computer.keyboard")} onPress={() => {
            const source = frame();
            if (!source || !manual()) return;
            if (browser) {
              browserRef?.command("focusKeyboard");
              return;
            }
            ref?.focus();
            void applyView(focusComputerKeyboard(source.target), source)?.catch(logFailure("Focusing the Computer keyboard"));
          }} />
        </If>
        <View class="flex-1" />
        <Button size="sm" variant="ghost" selected={activityOpen()} label={t("computer.log")} trailingIcon="chevron-down" onPress={() => activityOpen.set(!activityOpen())} />
      </View>
      <If when={activityOpen()}>
        <Scroll class="max-h-[112px] border-t border-border" contentClass="gap-1 px-3 py-2" style={{ flexShrink: 0 }}>
          <If when={activity().length > 0} else={<Text class="text-xs text-muted-foreground">{t("computer.logEmpty")}</Text>}>
            {activity().map((event) => (
              <View class="flex-row gap-2 items-center justify-between">
                <Text class="text-xs text-foreground">{t(event.key)}</Text>
                <Text class="text-xs font-mono text-muted-foreground">{new Date(event.at).toLocaleTimeString(activeLocale())}</Text>
              </View>
            ))}
          </If>
        </Scroll>
      </If>
    </ComputerViewport>
  );

  return (
    <View class={`flex-1 bg-background ${props.embedded ? "" : "border-l border-border"}`}>
      <If when={fullscreen()} else={renderViewer()}>
        <Dialog open presentation="fullScreen" animation="none" style={{ width: "100%", height: "100%" }}
          accessibilityLabel={t("computer.title")} ios={{ supportedOrientations: ["portrait", "landscape-left", "landscape-right"] }}
          android={{ statusBarTranslucent: true }}
          onOpenChange={({ open }) => { if (!open) fullscreen.set(false); }}
        >
          {renderViewer(true)}
        </Dialog>
      </If>
    </View>
  );
}

type ComputerSafeAreaMode = "none" | "dock" | "all";

function ComputerViewport(props: { safeArea: ComputerSafeAreaMode; children?: import("nsh").JSX.Element }) {
  const safe = safeAreaInsets();
  const padding = () => {
    if (props.safeArea === "none") return undefined;
    const insets = safe();
    return {
      paddingTop: insets.top,
      paddingBottom: insets.bottom,
      paddingLeft: props.safeArea === "all" ? insets.left : 0,
      paddingRight: insets.right,
    };
  };
  return (
    <View class="flex-1 bg-background" style={padding()}>
      {props.children}
    </View>
  );
}

export function ComputerPage(
  props: PageComponentProps<ComputerRoute> & Pick<ComputerViewerProps, "obscured" | "onPopOut" | "embedded">,
) {
  return (
    <ComputerViewer
      computerId={props.route.assistantId ?? null}
      obscured={props.obscured}
      embedded={props.embedded}
      onPopOut={props.onPopOut}
      standalonePage
      onClose={nativeMobile ? props.onToggleSidebar : () => props.onNavigate({ page: "chat" })}
    />
  );
}
