import {
  AnimatedValue,
  Overlay,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  platform,
  safeArea,
  setAccessibilityFocus,
  signal,
  token,
  untracked,
  windowSize,
  type OverlayPosition,
  type ViewRef,
} from "nsh";
import { Button as Pressable } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLook, lookMetrics } from "../lib/state";
import { legacyPalette } from "../theme/looks";
import { Icon, type IconName } from "../ui";
import {
  NativeGlassSurface,
  NativeIcon,
  nativeHairline,
  nativeReducedMotion,
  nativeTextStyle,
  withAlpha,
  type NativeGlyphName,
} from "./NativeSidebarChrome";

export interface NativeAnchoredMenuItem {
  key: string;
  label: string;
  subtitle?: string;
  icon?: IconName;
  glyph?: NativeGlyphName;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  onPress: () => void;
}

export interface NativeAnchoredMenuProps {
  open: boolean;
  anchor: ViewRef | null;
  items: readonly NativeAnchoredMenuItem[];
  width?: number;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  accessibilityLabel?: string;
  testID?: string;
  onClose: () => void;
}

/**
 * Matches Expo `mobile/src/ui/AnchoredMenu.tsx` + `useModalTransition.ts`:
 * - Renders a subtle full-screen scrim backdrop overlay and an anchored Liquid Glass
 *   (iOS 26+) / UIBlurEffect (pre-iOS 26) / raised opaque (Android) menu overlay.
 * - Keeps the iOS glass surface's ancestor opacity at 1 while springing in and collapsing
 *   back to the anchor center on close; Android fades opacity cleanly.
 * - Defers chosen item actions until after the close transition and overlay unmount finish
 *   so navigation pushes and system AlertDialog presentations never collide with the closing menu.
 * - Invalidates and closes cleanly on rotation, split-view resize, or safe-area edge shifts.
 * - Moves VoiceOver / TalkBack focus into the menu on open and restores it to the trigger on dismiss.
 */
export function NativeAnchoredMenu(props: NativeAnchoredMenuProps) {
  const isIOS = platform.os === "ios";
  const mounted = signal(false);
  const availableHeight = signal<number | null>(null);

  const progress = new AnimatedValue(0);
  const collapse = new AnimatedValue(0);
  const collapseX = new AnimatedValue(0);
  const collapseY = new AnimatedValue(0);

  const oneMinusProgress = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0],
    extrapolate: "clamp",
  });
  const oneMinusCollapse = collapse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0],
    extrapolate: "clamp",
  });
  const openScale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0.97, 1],
    extrapolate: "clamp",
  });

  // Exact Expo `useModalTransition` transforms:
  // iOS: collapse back into anchor center without animating glass opacity.
  const iosTranslateX = collapseX.mul(collapse);
  const iosTranslateY = oneMinusProgress
    .mul(18)
    .mul(oneMinusCollapse)
    .add(collapseY.mul(collapse));
  const iosScale = openScale.mul(oneMinusCollapse).add(collapse.mul(0.01));
  const androidTranslateY = oneMinusProgress.mul(18);

  let alive = true;
  let presentationOwner = 0;
  let motionGeneration = 0;
  let prevOpen = false;
  let openedGeometry = "";
  let openedAnchor: ViewRef | null = null;
  let pendingAction: { owner: number; callback: () => void } | null = null;
  let dismissTimer: number | null = null;
  let postUnmountFrame: number | null = null;
  let focusFrame: number | null = null;
  let firstItemRef: ViewRef | null = null;

  const clearTimers = () => {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (postUnmountFrame !== null) {
      cancelAnimationFrame(postUnmountFrame);
      postUnmountFrame = null;
    }
    if (focusFrame !== null) {
      cancelAnimationFrame(focusFrame);
      focusFrame = null;
    }
  };

  const resetImmediately = () => {
    ++motionGeneration;
    pendingAction = null;
    firstItemRef = null;
    openedAnchor = null;
    clearTimers();
    void progress.stop();
    void collapse.stop();
    progress.set(0);
    collapse.set(0);
    availableHeight.set(null);
    mounted.set(false);
  };

  // Matches Expo `overlayGeometry.ts` `anchorGeometryKey`: width and horizontal/top safe area.
  const geometryKey = computed(() => {
    const insets = safeArea();
    return `${windowSize().width}:${insets.left}:${insets.right}:${insets.top}`;
  });

  const safeWidth = computed(() => {
    const insets = safeArea();
    return Math.max(0, windowSize().width - Math.max(0, insets.left) - Math.max(0, insets.right) - 24);
  });

  const safeHeight = computed(() => {
    const insets = safeArea();
    return Math.max(0, windowSize().height - Math.max(0, insets.top) - Math.max(0, insets.bottom) - 16);
  });

  const menuWidth = computed(() => Math.min(props.width ?? 260, safeWidth()));

  const maxHeight = computed(() => {
    const avail = availableHeight();
    const limit = safeHeight();
    const bounded = avail !== null && avail > 0 ? Math.min(avail, limit) : limit;
    return Math.max(80, bounded);
  });

  const completeUnmount = (generation: number, closedOwner: number) => {
    if (!alive || generation !== motionGeneration || untracked(() => props.open)) return;
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    firstItemRef = null;
    openedAnchor = null;
    openedGeometry = "";
    availableHeight.set(null);
    mounted.set(false);
    if (postUnmountFrame !== null) cancelAnimationFrame(postUnmountFrame);
    postUnmountFrame = requestAnimationFrame(() => {
      postUnmountFrame = null;
      if (
        !alive ||
        untracked(() => props.open) ||
        untracked(mounted) ||
        presentationOwner !== closedOwner
      ) {
        return;
      }
      const action = pendingAction;
      if (action && action.owner === closedOwner) {
        pendingAction = null;
        action.callback();
        return;
      }
      pendingAction = null;
      const trigger = untracked(() => props.anchor);
      if (trigger) setAccessibilityFocus(trigger);
    });
  };

  const handleCancel = () => {
    if (!alive || !untracked(() => props.open)) return;
    pendingAction = null;
    props.onClose();
  };

  const handleSelect = (item: NativeAnchoredMenuItem) => {
    if (!alive || !untracked(() => props.open) || item.disabled || pendingAction !== null) return;
    pendingAction = { owner: presentationOwner, callback: item.onPress };
    props.onClose();
  };

  const handlePosition = (pos: OverlayPosition) => {
    if (!alive || !untracked(() => props.open)) return;
    availableHeight.set(pos.available.height);
    if (!isIOS) return;
    const trigger = untracked(() => props.anchor);
    if (!trigger) return;
    const owner = presentationOwner;
    void trigger.measure().then((measured) => {
      if (!alive || !measured || owner !== presentationOwner || !untracked(() => props.open)) return;
      const anchorCx = measured.pagePosition.x + measured.bounds.size.width / 2;
      const anchorCy = measured.pagePosition.y + measured.bounds.size.height / 2;
      const menuCx = pos.bounds.origin.x + pos.bounds.size.width / 2;
      const menuCy = pos.bounds.origin.y + pos.bounds.size.height / 2;
      collapseX.set(anchorCx - menuCx);
      collapseY.set(anchorCy - menuCy);
    });
  };

  // Close and unmount immediately on rotation, split-view resize, safe-area edge changes,
  // or anchor swap/unmount (e.g. rail <-> expanded toggle) so the overlay never jumps to a stale origin.
  effect(() => {
    const current = geometryKey();
    const anchor = props.anchor;
    if (!untracked(mounted) && !props.open) return;
    const geometryInvalid = Boolean(openedGeometry) && current !== openedGeometry;
    const anchorInvalid = openedAnchor !== null && anchor !== openedAnchor;
    if (!geometryInvalid && !anchorInvalid) return;
    resetImmediately();
    if (props.open) untracked(() => props.onClose());
  });

  // Drive open/close transition and unmount timing.
  effect(() => {
    const open = props.open;
    const reduced = nativeReducedMotion();
    const motion = lookMetrics().motion;
    if (open === prevOpen) return;
    prevOpen = open;

    if (open) {
      const anchor = untracked(() => props.anchor);
      if (!anchor) {
        untracked(() => props.onClose());
        return;
      }
      presentationOwner += 1;
      const owner = presentationOwner;
      const wasMounted = untracked(mounted);
      ++motionGeneration;
      pendingAction = null;
      clearTimers();
      openedGeometry = untracked(geometryKey);
      openedAnchor = anchor;
      collapseX.set(0);
      collapseY.set(0);
      mounted.set(true);

      focusFrame = requestAnimationFrame(() => {
        focusFrame = null;
        if (alive && owner === presentationOwner && untracked(() => props.open) && firstItemRef) {
          setAccessibilityFocus(firstItemRef);
        }
      });

      if (reduced) {
        collapse.set(0);
        progress.set(1);
      } else {
        if (isIOS && wasMounted) {
          void collapse.timing(0, { duration: motion.fast, easing: motion.easeOut });
        } else {
          collapse.set(0);
        }
        void progress.spring(1, motion.menuSpring);
      }
      return;
    }

    const closedOwner = presentationOwner;
    const generation = ++motionGeneration;
    if (focusFrame !== null) {
      cancelAnimationFrame(focusFrame);
      focusFrame = null;
    }
    if (!untracked(mounted)) {
      progress.set(0);
      collapse.set(0);
      return;
    }
    if (reduced) {
      progress.set(0);
      collapse.set(0);
      completeUnmount(generation, closedOwner);
      return;
    }
    if (isIOS) {
      const closeDuration = motion.base;
      void progress.timing(0, { duration: closeDuration, easing: motion.easeOut });
      void collapse
        .timing(1, { duration: closeDuration, easing: motion.easeOut })
        .then(({ finished }) => {
          if (finished) completeUnmount(generation, closedOwner);
        });
      dismissTimer = setTimeout(() => completeUnmount(generation, closedOwner), closeDuration + 80);
      return;
    }
    const closeDuration = motion.fast;
    void progress
      .timing(0, { duration: closeDuration, easing: motion.easeOut })
      .then(({ finished }) => {
        if (finished) completeUnmount(generation, closedOwner);
      });
    dismissTimer = setTimeout(() => completeUnmount(generation, closedOwner), closeDuration + 80);
  });

  cleanup(() => {
    alive = false;
    pendingAction = null;
    firstItemRef = null;
    clearTimers();
    void progress.stop();
    void collapse.stop();
  });

  const firstFocusableKey = computed(() => props.items.find((item) => !item.disabled)?.key ?? null);

  return (
    <If when={mounted()}>
      {/* Subtle scrim backdrop overlay capturing outside taps on touch devices. */}
      <Overlay
        class="inset-0"
        focusable={false}
        style={{ pointerEvents: props.open ? "auto" : "none" }}
      >
        <Pressable
          testID={props.testID ? `${props.testID}-backdrop` : undefined}
          class="flex-1"
          accessibilityLabel={t("common.close")}
          onPress={handleCancel}
          style={{
            backgroundColor: withAlpha(legacyPalette(activeLook()).colors.scrim, 0.16),
            opacity: progress,
          }}
        />
      </Overlay>

      {/* Anchored glass menu overlay positioned within safe area and tracking anchor movement. */}
      <Overlay
        anchor={props.anchor}
        placement={props.placement ?? "bottom"}
        align={props.align ?? "start"}
        offset={6}
        margin={12}
        onCancel={handleCancel}
        onPosition={handlePosition}
        style={{ pointerEvents: props.open ? "auto" : "none" }}
      >
        <View
          testID={props.testID}
          role="menu"
          accessibilityLabel={props.accessibilityLabel ?? t("nav.sidebar.accountMenu")}
          style={{
            width: menuWidth(),
            borderRadius: lookMetrics().radius.lg,
            borderCurve: isIOS ? "continuous" : undefined,
            boxShadow: legacyPalette(activeLook()).shadow.pop,
            opacity: isIOS || nativeReducedMotion() ? undefined : progress,
            transform: nativeReducedMotion()
              ? undefined
              : isIOS
                ? [
                    { translateX: iosTranslateX },
                    { translateY: iosTranslateY },
                    { scale: iosScale },
                  ]
                : [{ translateY: androidTranslateY }, { scale: openScale }],
          }}
        >
          <NativeGlassSurface
            testID={props.testID ? `${props.testID}-surface` : undefined}
            style={{
              borderRadius: lookMetrics().radius.lg,
              maxHeight: maxHeight(),
              overflow: "hidden",
              boxShadow: undefined,
            }}
          >
            <Scroll
              bounces={false}
              scrollbar={false}
              keyboardShouldPersistTaps="always"
              contentStyle={{ padding: 6 }}
            >
              <Each of={props.items} key={(item) => item.key}>
                {(item) => {
                  const toneColor = () =>
                    token(item().danger ? "destructive" : "foreground") as string;
                  return (
                    <View>
                      <If when={item().separatorBefore}>
                        <View
                          style={{
                            height: nativeHairline(),
                            backgroundColor: token("border") as string,
                            marginHorizontal: 10,
                            marginVertical: 5,
                          }}
                        />
                      </If>
                      <Pressable
                        ref={(node) => {
                          if (item().key === firstFocusableKey()) firstItemRef = node;
                        }}
                        role="menuitem"
                        accessibilityLabel={item().label}
                        selected={item().selected}
                        disabled={item().disabled}
                        activeStyle={{ backgroundColor: token("hover") }}
                        selectedStyle={{ backgroundColor: token("hover") }}
                        onPress={() => handleSelect(item())}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 12,
                          paddingHorizontal: 12,
                          paddingVertical: 9,
                          minHeight: item().subtitle ? 62 : 46,
                          borderRadius: lookMetrics().radius.md,
                          opacity: item().disabled ? 0.35 : 1,
                        }}
                      >
                        <If when={item().icon || item().glyph}>
                          <NativeIcon
                            icon={item().icon}
                            glyph={item().glyph}
                            size={22}
                            color={toneColor()}
                            strokeWidth={1.8}
                          />
                        </If>
                        <View class="flex-1 min-w-0">
                          <Text
                            class="truncate"
                            style={{
                              ...nativeTextStyle(legacyPalette(activeLook()).type.prose, "medium"),
                              color: toneColor(),
                            }}
                          >
                            {item().label}
                          </Text>
                          <If when={item().subtitle}>
                            {(subtitle) => (
                              <Text
                                class="text-muted-foreground truncate"
                                style={{
                                  ...nativeTextStyle(legacyPalette(activeLook()).type.sm, "regular"),
                                  marginTop: 3,
                                }}
                              >
                                {subtitle()}
                              </Text>
                            )}
                          </If>
                        </View>
                        <If when={item().selected}>
                          <Icon name="check" size={20} strokeWidth={1.8} tone="foreground" />
                        </If>
                      </Pressable>
                    </View>
                  );
                }}
              </Each>
            </Scroll>
          </NativeGlassSurface>
        </View>
      </Overlay>
    </If>
  );
}
