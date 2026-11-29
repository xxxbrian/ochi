import { localizedError, errorText, type DisplayError } from "../lib/errors";
import { useI18n } from "../lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { Image } from "expo-image";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import Animated, {
  Easing,
  cancelAnimation,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import type { Artifact } from "../lib/types";
import { imageSource } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { resolveTheme } from "../lib/theme";
import { useTheme } from "../providers/AppProvider";

/** Above this scale a drag pans the image; at or below it drags page or dismiss. */
const FIT_SCALE = 1.02;
const MAX_SCALE = 5;

/**
 * Owner of the shared loading placeholder: a token-coloured wash that pulses in place.
 * Static under reduced motion. Never rotates or spins.
 */
export function Skeleton({ style, dark }: { style?: StyleProp<ViewStyle>; dark?: boolean }) {
  const { colors, dark: appDark } = useTheme();
  const theme = resolveTheme({ dark: dark ?? appDark, look: colors.look });
  const reducedMotion = useReducedMotion();
  const pulse = useSharedValue(reducedMotion ? 0.7 : 0.4);
  const { slower, easeInOut } = theme.motion;
  useEffect(() => {
    cancelAnimation(pulse);
    if (reducedMotion) {
      pulse.value = 0.7;
      return;
    }
    pulse.value = 0.4;
    pulse.value = withRepeat(withTiming(1, { duration: slower, easing: Easing.bezier(easeInOut[0], easeInOut[1], easeInOut[2], easeInOut[3]) }), -1, true);
    return () => cancelAnimation(pulse);
  }, [reducedMotion, slower, easeInOut, pulse]);
  const animated = useAnimatedStyle(() => ({ opacity: pulse.value }));
  return <Animated.View pointerEvents="none" style={[{ backgroundColor: theme.colors.line }, style, animated]} />;
}

/** The viewer-owned pager: `frac` is the track offset in pages (0 first page, -1 second ...). */
export type ZoomPaging = {
  frac: SharedValue<number>;
  index: number;
  count: number;
  onSettle: (index: number) => void;
};

export function ZoomImage({ file, imageRatio, transitionProgress, dragX, dragY, onDismiss, paging, zoom, onTap, interactive = true }: {
  file: Artifact;
  imageRatio?: number;
  transitionProgress?: SharedValue<number>;
  dragX?: SharedValue<number>;
  dragY?: SharedValue<number>;
  onDismiss?: () => void;
  /** Present on the active page of a gallery: horizontal drags at fit scale move the pager. */
  paging?: ZoomPaging;
  /** Mirrors the live zoom scale for the viewer chrome. */
  zoom?: SharedValue<number>;
  onTap?: () => void;
  /** Neighbouring gallery pages render without gestures. */
  interactive?: boolean;
}) {
  useI18n();
  const { colors } = useTheme();
  const viewer = resolveTheme({ dark: true, look: colors.look });
  const reducedMotion = useReducedMotion();
  const viewport = useWindowDimensions();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayError>("");
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [ratio, setRatio] = useState(
    file.generation?.width && file.generation.height
      ? file.generation.width / file.generation.height
      : 1,
  );
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const dismiss = useCallback(() => onDismissRef.current?.(), []);
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  const tap = useCallback(() => onTapRef.current?.(), []);
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const dismissing = useSharedValue(false);
  const rawActive = useSharedValue(false);
  const rawStartX = useSharedValue(0);
  const rawStartY = useSharedValue(0);
  const rawLastX = useSharedValue(0);
  const rawLastY = useSharedValue(0);
  const rawLastTime = useSharedValue(0);
  const rawVelocityX = useSharedValue(0);
  const rawVelocityY = useSharedValue(0);
  // 0 undecided, 1 horizontal (pager), 2 vertical (dismiss drag) for the current one-finger drag at fit scale.
  const axis = useSharedValue(0);
  const pageBase = useSharedValue(0);
  const fitRatio = imageRatio ?? ratio;
  const fitWidth = Math.min(size.width, size.height * fitRatio);
  const fitHeight = Math.min(size.height, size.width / fitRatio);
  const pagerFrac = paging?.frac;
  const pageIndex = paging?.index ?? 0;
  const pageCount = paging?.count ?? 1;
  const settlePage = paging?.onSettle;
  const { fast } = viewer.motion;
  const { settle: settleSpring } = viewer.motion.springs;
  useEffect(() => {
    cancelAnimation(scale); cancelAnimation(x); cancelAnimation(y);
    scale.value = 1; savedScale.value = 1;
    x.value = 0; y.value = 0; savedX.value = 0; savedY.value = 0;
    rawActive.value = false; dismissing.value = false; axis.value = 0;
    if (dragX) { cancelAnimation(dragX); dragX.value = 0; }
    if (dragY) { cancelAnimation(dragY); dragY.value = 0; }
  }, [viewport.width, viewport.height, scale, savedScale, x, y, savedX, savedY, rawActive, dismissing, axis, dragX, dragY]);
  useAnimatedReaction(
    () => scale.value,
    (value) => { if (zoom) zoom.value = value; },
    [zoom],
  );
  function bounded(
    value: number,
    extent: number,
    viewport: number,
    zoom: number,
  ) {
    "worklet";
    const limit = Math.max(0, (extent * zoom - viewport) / 2);
    return Math.min(limit, Math.max(-limit, value));
  }
  const gestures = useMemo(() => {
  function settleTo(target: number) {
    "worklet";
    if (!pagerFrac) return;
    pagerFrac.value = reducedMotion ? withTiming(-target, { duration: fast }) : withSpring(-target, settleSpring);
  }
  function updatePan(dx: number, dy: number) {
    "worklet";
    if (transitionProgress && transitionProgress.value < 0.98) return;
    if (scale.value <= FIT_SCALE) {
      if (pagerFrac && pageCount > 1 && axis.value === 0) {
        const nextAxis = Math.abs(dx) > Math.abs(dy) ? 1 : 2;
        axis.value = nextAxis;
        if (nextAxis === 1) {
          pageBase.value = pagerFrac.value;
          cancelAnimation(pagerFrac);
        }
      }
      if (axis.value === 1 && pagerFrac) {
        const raw = pageBase.value + dx / Math.max(1, size.width);
        const last = -(pageCount - 1);
        // Rubber-band past the first and last page.
        pagerFrac.value = raw > 0 ? raw * 0.3 : raw < last ? last + (raw - last) * 0.3 : raw;
      } else {
        if (dragX) dragX.value = dx * 0.65;
        if (dragY) dragY.value = Math.max(0, dy);
      }
    } else {
      x.value = bounded(savedX.value + dx, fitWidth, size.width, scale.value);
      y.value = bounded(savedY.value + dy, fitHeight, size.height, scale.value);
    }
  }
  function endPan(velocityX: number, velocityY: number) {
    "worklet";
    if (scale.value <= FIT_SCALE) {
      if (axis.value === 1 && pagerFrac && settlePage) {
        const moved = pagerFrac.value - pageBase.value;
        let target = pageIndex;
        if (moved < -0.18 || velocityX < -520) target = pageIndex + 1;
        else if (moved > 0.18 || velocityX > 520) target = pageIndex - 1;
        target = Math.max(0, Math.min(pageCount - 1, target));
        axis.value = 0;
        settleTo(target);
        if (target !== pageIndex) runOnJS(settlePage)(target);
      } else if (dragY && (dragY.value > 90 || (dragY.value > 20 && velocityY > 800))) {
        dismissing.value = true;
        runOnJS(dismiss)();
      }
    }
    savedX.value = x.value;
    savedY.value = y.value;
  }
  function resetPan() {
    "worklet";
    // A drag cancelled mid-page (second finger, system gesture) must not strand the pager between pages.
    if (axis.value === 1) settleTo(pageIndex);
    axis.value = 0;
    rawActive.value = false;
    rawStartX.value = 0;
    rawStartY.value = 0;
    rawLastX.value = 0;
    rawLastY.value = 0;
    rawLastTime.value = 0;
    rawVelocityX.value = 0;
    rawVelocityY.value = 0;
    savedX.value = x.value;
    savedY.value = y.value;
    if (!dismissing.value) {
      if (dragX) dragX.value = reducedMotion ? withTiming(0, { duration: fast }) : withSpring(0, settleSpring);
      if (dragY) dragY.value = reducedMotion ? withTiming(0, { duration: fast }) : withSpring(0, settleSpring);
    }
  }
  const pinch = Gesture.Pinch()
    .onStart(() => {
      if (dragX) dragX.value = 0;
      if (dragY) dragY.value = 0;
    })
    .onUpdate((event) => {
      const next = Math.max(1, Math.min(MAX_SCALE, savedScale.value * event.scale));
      scale.value = next;
      x.value = bounded(x.value, fitWidth, size.width, next);
      y.value = bounded(y.value, fitHeight, size.height, next);
    })
    .onEnd(() => {
      savedScale.value = scale.value;
      savedX.value = x.value;
      savedY.value = y.value;
    });
  const pan = Gesture.Pan()
    .minDistance(6)
    .enableTrackpadTwoFingerGesture(true)
    .maxPointers(1)
    .onStart(() => { dismissing.value = false; })
    .onUpdate((event) => updatePan(event.translationX, event.translationY))
    .onEnd((event, success) => { if (success) endPan(event.velocityX, event.velocityY); })
    .onFinalize(resetPan);
  // Raw coordinates keep dragging responsive when the tested iOS Simulator omits Pan updates.
  const iosPan = Gesture.Manual()
    .onTouchesDown((event, manager) => {
      const point = event.allTouches[0];
      if (event.numberOfTouches !== 1 || !point) { manager.fail(); return; }
      dismissing.value = false;
      rawActive.value = false;
      rawStartX.value = point.absoluteX;
      rawStartY.value = point.absoluteY;
      rawLastX.value = point.absoluteX;
      rawLastY.value = point.absoluteY;
      rawLastTime.value = Date.now();
      rawVelocityX.value = 0;
      rawVelocityY.value = 0;
    })
    .onTouchesMove((event, manager) => {
      const point = event.allTouches[0];
      if (event.numberOfTouches !== 1 || !point) { manager.fail(); return; }
      const dx = point.absoluteX - rawStartX.value;
      const dy = point.absoluteY - rawStartY.value;
      const now = Date.now();
      const elapsed = now - rawLastTime.value;
      if (elapsed > 0) {
        rawVelocityX.value = (point.absoluteX - rawLastX.value) * 1000 / elapsed;
        rawVelocityY.value = (point.absoluteY - rawLastY.value) * 1000 / elapsed;
      }
      rawLastX.value = point.absoluteX;
      rawLastY.value = point.absoluteY;
      rawLastTime.value = now;
      if (!rawActive.value && dx * dx + dy * dy >= 36) {
        rawActive.value = true;
        manager.activate();
      }
      if (rawActive.value) updatePan(dx, dy);
    })
    .onTouchesUp((_event, manager) => {
      if (!rawActive.value) { manager.fail(); return; }
      const fresh = Date.now() - rawLastTime.value < 150;
      const vx = fresh && Number.isFinite(rawVelocityX.value) ? rawVelocityX.value : 0;
      const vy = fresh && Number.isFinite(rawVelocityY.value) ? rawVelocityY.value : 0;
      endPan(vx, vy);
      manager.end();
    })
    .onTouchesCancelled((_event, manager) => { manager.fail(); })
    .onFinalize(resetPan);
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((event, success) => {
      if (!success) return;
      const next = scale.value > 1.2 ? 1 : 2.5;
      savedScale.value = next;
      savedX.value =
        next === 1
          ? 0
          : bounded(
              (size.width / 2 - event.x) * (next - 1),
              fitWidth,
              size.width,
              next,
            );
      savedY.value =
        next === 1
          ? 0
          : bounded(
              (size.height / 2 - event.y) * (next - 1),
              fitHeight,
              size.height,
              next,
            );
      scale.value = reducedMotion ? withTiming(next, { duration: fast }) : withSpring(next, settleSpring);
      x.value = reducedMotion ? withTiming(savedX.value, { duration: fast }) : withSpring(savedX.value, settleSpring);
      y.value = reducedMotion ? withTiming(savedY.value, { duration: fast }) : withSpring(savedY.value, settleSpring);
      runOnJS(haptics.select)();
    });
  const singleTap = Gesture.Tap()
    .numberOfTaps(1)
    .maxDuration(250)
    .onEnd((_event, success) => {
      if (success) runOnJS(tap)();
    });
  return Gesture.Simultaneous(pinch, Platform.OS === "ios" ? iosPan : pan, Gesture.Exclusive(doubleTap, singleTap));
  }, [dragX, dragY, transitionProgress, dismiss, tap, reducedMotion, fast, settleSpring, pagerFrac, pageIndex, pageCount, settlePage, fitWidth, fitHeight, size.width, size.height, scale, savedScale, x, y, savedX, savedY, dismissing, rawActive, rawStartX, rawStartY, rawLastX, rawLastY, rawLastTime, rawVelocityX, rawVelocityY, axis, pageBase]);
  const transform = useAnimatedStyle(() => ({
    transform: [
      { translateX: x.value * (transitionProgress?.value ?? 1) },
      { translateY: y.value * (transitionProgress?.value ?? 1) },
      { scale: 1 + (scale.value - 1) * (transitionProgress?.value ?? 1) },
    ],
  }));
  const label = file.generation?.prompt || file.name;
  const image = (
    <Animated.View pointerEvents="none" style={[styles.fill, transform]}>
      <Image
        accessibilityLabel={label}
        source={imageSource(file)}
        contentFit="contain"
        transition={reducedMotion ? 0 : fast}
        onLoad={(event) => {
          const { width, height } = event.source;
          if (width > 0 && height > 0) setRatio(width / height);
          setLoading(false);
        }}
        onError={(event) => {
          setLoading(false);
          setError(localizedError("error.imageLoad"));
          console.warn("Ochi image preview load failed", event.error);
        }}
        style={styles.fill}
      />
    </Animated.View>
  );
  return (
    <GestureHandlerRootView style={styles.fill}>
      <View
        style={styles.viewport}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setSize((current) => current.width === width && current.height === height ? current : { width, height });
        }}
      >
        {interactive ? (
          // Keep the gesture target interactive and untransformed on iOS.
          <GestureDetector gesture={gestures}>
            <View collapsable={false} style={styles.fill}>{image}</View>
          </GestureDetector>
        ) : image}
        {loading && !error && (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
            <Skeleton dark style={{ width: fitWidth, height: fitHeight, borderRadius: viewer.radius.md }} />
          </View>
        )}
        {error && (
          <View style={[StyleSheet.absoluteFill, { justifyContent: "center" }]}>
            <Text accessibilityRole="alert" style={{ color: viewer.colors.danger, fontFamily: viewer.fonts.regular, fontSize: viewer.type.ui, textAlign: "center" }}>{errorText(error)}</Text>
          </View>
        )}
      </View>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, width: "100%", height: "100%" },
  viewport: { flex: 1, overflow: "hidden" },
  center: { alignItems: "center", justifyContent: "center" },
});
