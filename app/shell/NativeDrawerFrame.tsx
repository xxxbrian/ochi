import {
  AnimatedValue,
  Keyboard,
  View,
  batch,
  computed,
  effect,
  platform,
  safeArea,
  signal,
  untracked,
  windowSize,
  type JSX,
  type PanEvent,
  type ViewRef,
} from "nsh";
import { Button as Pressable } from "nsh/base";
import { t } from "nsh/i18n";
import { BackHandler } from "nsh/mobile";
import { activeLook, lookMetrics } from "../lib/state";
import { legacyPalette } from "../theme/looks";
import { nativeHairline, nativeReducedMotion, withAlpha } from "./NativeSidebarChrome";

/** Matches Expo `ChatScreen.tsx`: `Math.min(320 + insets.left, viewport.width * 0.84)`. */
export const nativeDrawerWidth = () => Math.min(320 + safeArea().left, windowSize().width * 0.84);

export interface NativeDrawerFrameProps {
  compact: boolean;
  enabled: boolean;
  open: boolean;
  wideWidth: number;
  onOpenChange: (open: boolean) => void;
  drawer: JSX.Element;
  children: JSX.Element;
}

interface ActiveDrag {
  startedOpen: boolean;
  origin: number;
}

/**
 * Native drawer & wide-rail shell matching Expo `ChatScreen.tsx`:
 * - Compact (`< 720pt`): reveals the drawer under one retained chat card; UI-thread `pan`
 *   shifts `base + drag` clamped to `[0, drawerWidth]` with Expo's exact offsets, velocity,
 *   cancellation, card shadow, continuous radius, hairline reveal border, and keyboard dismissal.
 * - Wide (`>= 720pt`): renders a persistent sidebar/rail beside the chat card and animates
 *   collapse/expand width changes natively with `animateLayout`.
 */
export function NativeDrawerFrame(props: NativeDrawerFrameProps) {
  const base = new AnimatedValue(0);
  const drag = new AnimatedValue(0);
  const totalShift = base.add(drag);
  const gesture = signal<ActiveDrag | null>(null);
  const revealed = signal(false);
  let motionId = 0;
  let sidebarSlotRef: ViewRef | undefined;
  let prevCompact = untracked(() => props.compact);
  let prevWideWidth = untracked(() => props.wideWidth);
  let prevCompactOpen = false;
  let prevDragging = false;

  const width = computed(nativeDrawerWidth);
  const duration = computed(() => (nativeReducedMotion() ? 0 : lookMetrics().motion.base));
  const easeOut = computed(() => lookMetrics().motion.easeOut);
  const easeOutCss = computed(() => `cubic-bezier(${easeOut().join(",")})` as `cubic-bezier(${string})`);

  const frameShift = computed(() => {
    const limit = Math.max(1, width());
    return totalShift.interpolate({
      inputRange: [0, limit],
      outputRange: props.open ? [-limit, 0] : [0, limit],
      extrapolate: "clamp",
    });
  });

  const frameLine = computed(() => {
    const line = legacyPalette(activeLook()).colors.line;
    const clear = withAlpha(line, 0);
    return totalShift.interpolate({
      inputRange: [0, Math.max(1, width())],
      outputRange: [clear, line],
      extrapolate: "clamp",
    });
  });

  const settle = (open: boolean, distance: number, time: number) => {
    const id = ++motionId;
    if (open) revealed.set(true);
    if (!time) {
      base.set(distance);
      drag.set(0);
      revealed.set(open);
      return;
    }
    void base
      .timing(distance, { duration: time, easing: easeOut() })
      .then(({ finished }) => {
        if (finished && id === motionId) revealed.set(open);
      });
  };

  // Drive compact open/close animation and retire compact drawer state when crossing into wide mode.
  effect(() => {
    const compact = props.compact;
    const open = compact && props.open;
    const limit = width();
    const time = compact ? duration() : 0;
    const activeDrag = gesture();

    if (!compact) {
      ++motionId;
      drag.set(0);
      base.set(0);
      if (activeDrag) gesture.set(null);
      revealed.set(false);
      prevCompactOpen = false;
      prevDragging = false;
      if (props.open) untracked(() => props.onOpenChange(false));
      return;
    }

    if (activeDrag) {
      prevDragging = true;
      return;
    }
    const wasDragging = prevDragging;
    const stateChanged = open !== prevCompactOpen;
    prevDragging = false;
    prevCompactOpen = open;
    if (open && stateChanged) Keyboard.dismiss();
    // Snap immediately when only width changed (rotation/resize while already open),
    // while keeping smooth settle transitions for open/close toggles and drag releases.
    settle(open, open ? limit : 0, stateChanged || wasDragging ? time : 0);
  });

  // If input is disabled mid-drag (e.g., route push or modal opens), cancel the drag cleanly.
  effect(() => {
    if (!props.enabled && gesture()) {
      drag.set(0);
      gesture.set(null);
    }
  });

  // Wide mode: animate sidebar <-> rail width changes natively, matching Expo `ChatScreen.tsx`.
  effect(() => {
    const compact = props.compact;
    const wideWidth = props.wideWidth;
    const animate = !compact && !prevCompact && wideWidth !== prevWideWidth;
    prevCompact = compact;
    prevWideWidth = wideWidth;
    if (!animate) return;
    const time = duration();
    if (time > 0) {
      sidebarSlotRef?.animateLayout({
        type: "bezier",
        bezier: easeOut(),
        duration: time,
      });
    }
  });

  // Android 14+ predictive back: follow system back progress while the compact drawer is open.
  effect(() => {
    if (platform.os !== "android" || !props.compact || !props.open || !props.enabled) return;
    const stop = BackHandler.on("progress", (event) => {
      if (gesture()) return;
      const limit = width();
      if (event.phase === "start" || event.phase === "move") {
        ++motionId;
        const p = Math.max(0, Math.min(1, event.progress));
        base.set(limit * (1 - p));
      } else if (event.phase === "cancel") {
        settle(true, limit, duration());
      }
    });
    return () => stop();
  });

  const startPan = () => {
    if (!props.enabled || !props.compact) return;
    const dragId = ++motionId;
    const startedOpen = props.open;
    const fallbackOrigin = startedOpen ? width() : 0;
    const record: ActiveDrag = { startedOpen, origin: fallbackOrigin };
    gesture.set(record);
    revealed.set(true);
    if (!startedOpen) Keyboard.dismiss();
    // Freeze any in-flight open/close animation where it is and record its exact origin.
    void base.stop().then(({ value }) => {
      if (dragId === motionId && Number.isFinite(value)) {
        record.origin = Math.min(width(), Math.max(0, value));
      }
    });
  };

  const endPan = (event: PanEvent) => {
    const active = gesture();
    if (!active) return;
    const limit = Math.max(1, width());
    const current = Math.min(limit, Math.max(0, active.origin + event.translation.x));
    const tx = event.translation.x;
    const vx = event.velocity.x;
    // Exact Expo ChatScreen release thresholds: -45pt / -500pt/s to close, +55pt / +500pt/s to open.
    const nextOpen =
      event.cancelled || !props.enabled
        ? active.startedOpen
        : active.startedOpen
          ? !(tx < -45 || vx < -500)
          : tx > 55 || vx > 500;
    const targetOpen = props.compact && nextOpen;

    // Fold drag translation into `base` synchronously before clearing `drag` so there is no 1-frame jump.
    base.set(current);
    drag.set(0);
    batch(() => {
      gesture.set(null);
      if (targetOpen !== props.open) props.onOpenChange(targetOpen);
    });
  };

  const drawerVisible = () => !props.compact || revealed();
  const drawerInteractive = () => props.enabled && (!props.compact || props.open);
  const chatObscured = () => props.compact && props.open;
  const chatTouchBlocked = () => props.compact && (props.open || gesture() !== null);
  const revealedFrame = () => props.compact && revealed();
  const capture = () => props.compact && props.enabled;
  const cardRadius = () =>
    revealedFrame() && (props.open || gesture() !== null) ? lookMetrics().radius.xl : 0;
  const isIOS = platform.os === "ios";

  return (
    <View class="flex-1 flex-row min-w-0 overflow-hidden bg-sidebar">
      {/* Slot 0: persistent wide sidebar/rail, or compact drawer revealed underneath the chat card. */}
      <View
        ref={(node) => {
          sidebarSlotRef = node;
        }}
        class={
          props.compact
            ? "absolute top-0 bottom-0 left-0 overflow-hidden"
            : "h-full shrink-0 overflow-hidden"
        }
        style={{
          width: props.compact ? width() : props.wideWidth,
          visibility: drawerVisible() ? "visible" : "hidden",
          pointerEvents: drawerInteractive() ? "auto" : "none",
        }}
        accessibilityElementsHidden={!drawerInteractive()}
        importantForAccessibility={drawerInteractive() ? "auto" : "no-hide-descendants"}
      >
        {props.drawer}
      </View>

      {/* Slot 1 outer mainFrame: owns translateX, radius and unclipped card shadow (matches Expo). */}
      <View
        class="flex-1 min-w-0 bg-background"
        style={{
          left: props.compact && props.open ? width() : 0,
          transform: props.compact ? [{ translateX: frameShift() }] : undefined,
          borderRadius: cardRadius(),
          borderCurve: isIOS ? "continuous" : undefined,
          transitionProperty: "border-radius",
          transitionDuration: duration(),
          transitionTimingFunction: easeOutCss(),
          boxShadow: revealedFrame() ? legacyPalette(activeLook()).shadow.card : undefined,
        }}
        pan={capture() ? { x: drag } : undefined}
        panActivation={
          drawerInteractive()
            ? { activeOffsetX: 25, failOffsetY: 20 }
            : { direction: "right", edge: "left", activeOffsetX: 25, failOffsetY: 20 }
        }
        onPanStart={capture() ? startPan : undefined}
        onPanEnd={capture() ? endPan : undefined}
      >
        {/* Slot 1 inner main: clips chat content to cardRadius without clipping mainFrame's shadow. */}
        <View
          class="flex-1 min-w-0 overflow-hidden bg-background"
          style={{
            borderRadius: cardRadius(),
            borderCurve: isIOS ? "continuous" : undefined,
            transitionProperty: "border-radius",
            transitionDuration: duration(),
            transitionTimingFunction: easeOutCss(),
          }}
        >
          <View
            class="flex-1 min-w-0"
            style={{ pointerEvents: chatTouchBlocked() ? "none" : "auto" }}
            accessibilityElementsHidden={chatObscured()}
            importantForAccessibility={chatObscured() ? "no-hide-descendants" : "auto"}
          >
            {props.children}
          </View>

          {/* Hairline reveal border drawn over the card edges without shifting child layout. */}
          <If when={revealedFrame()}>
            <View
              class="absolute inset-0"
              style={{
                borderWidth: nativeHairline(),
                borderColor: frameLine(),
                borderRadius: cardRadius(),
                borderCurve: isIOS ? "continuous" : undefined,
                transitionProperty: "border-radius",
                transitionDuration: duration(),
                transitionTimingFunction: easeOutCss(),
                pointerEvents: "none",
              }}
            />
          </If>

          {/* Exposed chat edge tap-to-close scrim while the compact drawer is open. */}
          <If when={chatObscured()}>
            <Pressable
              class="absolute inset-0"
              disabled={!props.enabled}
              accessibilityLabel={t("chat.closeSidebar")}
              accessibilityElementsHidden={!props.enabled}
              importantForAccessibility={props.enabled ? "auto" : "no-hide-descendants"}
              onPress={() => {
                if (props.enabled) props.onOpenChange(false);
              }}
            />
          </If>
        </View>
      </View>
    </View>
  );
}
