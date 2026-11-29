import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type ScrollViewInstance, type ViewInstance } from "react-native";
import { Image } from "expo-image";
import * as Clipboard from "expo-clipboard";
import * as FileSystem from "expo-file-system/legacy";
import { Copy, Info, Share2, X } from "lucide-react-native";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { Easing, cancelAnimation, runOnJS, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { SafeAreaListener, useSafeAreaInsets, type Metrics } from "react-native-safe-area-context";
import { imageSource } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { resolveTheme } from "../lib/theme";
import type { Artifact } from "../lib/types";
import { useTheme } from "../providers/AppProvider";
import { GlassSurface } from "../ui/GlassSurface";
import { IconButton } from "../ui/IconButton";
import { downloadArtifact, fileSize, shareArtifact } from "./artifactFiles";
import { ZoomImage } from "./ZoomImage";
import { modalOrientations } from "../ui/overlayGeometry";

export type ImageRect = { x: number; y: number; width: number; height: number; radius: number };
export type ImageOrigin = {
  rect: ImageRect;
  aspectRatio?: number;
  measure?: (done: (rect: ImageRect | null) => void) => void;
  /** Gallery origins: measure the thumbnail of another image so a swiped viewer closes onto the right tile. */
  measureAt?: (index: number, done: (rect: ImageRect | null) => void) => void;
};

function visibleRect(rect: ImageRect | null | undefined, width: number, height: number): rect is ImageRect {
  return Boolean(rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 0 && rect.height > 0 && rect.x < width && rect.y < height
    && rect.x + rect.width > 0 && rect.y + rect.height > 0);
}

export function measureImageOrigin(view: ViewInstance | null, radius: number, done: (origin?: ImageOrigin) => void, aspectRatio?: number) {
  if (!view) { done(); return; }
  const measure = (callback: (rect: ImageRect | null) => void) => {
    view.measureInWindow((x, y, width, height) => callback(width > 0 && height > 0 ? { x, y, width, height, radius } : null));
  };
  measure((rect) => done(rect ? { rect, aspectRatio, measure } : undefined));
}

const CHROME_HIDE_MS = 2500;
const COPY_MAX_BYTES = 24 * 1024 * 1024;
const STRIP_TILE = 44;
const STRIP_GAP = 8;
const ACTION_HEIGHT = 48;

export function ImageViewer({ file, origin, onClose, onTransitionActive, images, initialIndex, onIndexChange }: {
  file: Artifact; origin?: ImageOrigin; onClose: () => void; onTransitionActive?: (active: boolean) => void;
  /** Gallery: every raster image of the message; `file` remains the one that was opened. */
  images?: Artifact[]; initialIndex?: number; onIndexChange?: (index: number) => void;
}) {
  useI18n();
  const viewport = useWindowDimensions();
  const parentInsets = useSafeAreaInsets();
  const geometry = `${viewport.width}:${viewport.height}`;
  const modalGeometry = useRef(geometry);
  modalGeometry.current = geometry;
  const [modalMetrics, setModalMetrics] = useState(() => ({ geometry, frame: { x: 0, y: 0, width: viewport.width, height: viewport.height }, insets: parentInsets }));
  const insets = modalMetrics.geometry === geometry ? modalMetrics.insets : parentInsets;
  const canvas = modalMetrics.geometry === geometry ? modalMetrics.frame : viewport;
  const updateModalMetrics = useCallback(({ frame, insets }: Metrics) => {
    if (modalGeometry.current !== geometry || frame.width <= 0 || frame.height <= 0) return;
    // Android's fullscreen Dialog includes system bars excluded by the Activity.
    setModalMetrics((current) => current.geometry === geometry && current.frame.width === frame.width && current.frame.height === frame.height
      && current.insets.top === insets.top && current.insets.bottom === insets.bottom && current.insets.left === insets.left && current.insets.right === insets.right
      ? current : { geometry, frame, insets });
  }, [geometry]);
  const { colors } = useTheme();
  // The viewer is always a dark surface; only the active look changes its tokens.
  const viewer = resolveTheme({ dark: true, look: colors.look });
  const reducedMotion = useReducedMotion();
  const list = images?.length ? images : [file];
  const opened = Math.max(0, Math.min(list.length - 1, initialIndex ?? list.findIndex((item) => item.id === file.id)));
  const [index, setIndex] = useState(opened);
  const indexRef = useRef(index);
  indexRef.current = index;
  const current = list[index] ?? file;
  const gallery = list.length > 1;
  const openedFile = list[opened] ?? file;
  const ratio = openedFile.generation?.width && openedFile.generation.height ? openedFile.generation.width / openedFile.generation.height : origin?.aspectRatio;
  const [showInfo, setShowInfo] = useState(false);
  const [busy, setBusy] = useState<"" | "copy" | "share">("");
  const [error, setError] = useState<DisplayError>("");
  const [notice, setNotice] = useState("");
  const [presented, setPresented] = useState(Platform.OS !== "android");
  const [chromeShown, setChromeShown] = useState(true);
  const [zoomed, setZoomed] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [stripBusy, setStripBusy] = useState(false);
  const [screenReader, setScreenReader] = useState(false);
  const [activity, setActivity] = useState(0);
  const initialViewport = useRef({ width: viewport.width, height: viewport.height });
  const previousViewport = useRef({ width: viewport.width, height: viewport.height });
  const currentViewport = useRef({ width: viewport.width, height: viewport.height });
  currentViewport.current = { width: viewport.width, height: viewport.height };
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onTransitionActiveRef = useRef(onTransitionActive);
  onTransitionActiveRef.current = onTransitionActive;
  const onIndexChangeRef = useRef(onIndexChange);
  onIndexChangeRef.current = onIndexChange;
  const revealFrame = useRef(0);
  const closeFrame = useRef(0);
  const completeClose = useCallback(() => {
    onTransitionActiveRef.current?.(false);
    // Commit the aligned thumbnail before removing the native modal surface.
    revealFrame.current = requestAnimationFrame(() => {
      closeFrame.current = requestAnimationFrame(() => onCloseRef.current());
    });
  }, []);
  const closing = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const operation = useRef<AbortController | null>(null);
  const strip = useRef<ScrollViewInstance>(null);
  const progress = useSharedValue(0);
  const dragX = useSharedValue(0);
  const dragY = useSharedValue(0);
  const pagerFrac = useSharedValue(-opened);
  const zoom = useSharedValue(1);
  const chromeOpacity = useSharedValue(1);
  const bottomReserve = gallery ? 72 + STRIP_TILE + STRIP_GAP + 8 : 72;
  const target = {
    x: insets.left, y: insets.top + 64,
    width: Math.max(1, canvas.width - insets.left - insets.right),
    height: Math.max(1, canvas.height - insets.top - insets.bottom - bottomReserve), radius: 0,
  };
  const sourceRect = useSharedValue<ImageRect>(visibleRect(origin?.rect, viewport.width, viewport.height) ? origin.rect : target);
  const morph = useSharedValue(visibleRect(origin?.rect, viewport.width, viewport.height));
  useEffect(() => {
    // The underlying thumbnail and active gesture coordinates reflow on rotation.
    if (previousViewport.current.width === viewport.width && previousViewport.current.height === viewport.height) return;
    previousViewport.current = { width: viewport.width, height: viewport.height };
    morph.value = false;
    cancelAnimation(dragX); cancelAnimation(dragY);
    dragX.value = 0; dragY.value = 0;
    if (!closing.current) { cancelAnimation(progress); progress.value = 1; }
  }, [viewport.width, viewport.height, morph, dragX, dragY, progress]);

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    operation.current?.abort();
    cancelAnimationFrame(revealFrame.current);
    cancelAnimationFrame(closeFrame.current);
    onTransitionActiveRef.current?.(false);
  }, []);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    // Android's Dialog copies Activity status-bar appearance when it is shown.
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => setPresented(true));
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
    };
  }, []);
  useEffect(() => {
    // Auto-hiding chrome would strand VoiceOver/TalkBack users away from its controls.
    let active = true;
    void AccessibilityInfo.isScreenReaderEnabled().then((enabled) => { if (active) setScreenReader(enabled); }).catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", setScreenReader);
    return () => { active = false; subscription.remove(); };
  }, []);
  useEffect(() => {
    chromeOpacity.value = withTiming(chromeShown ? 1 : 0, { duration: reducedMotion ? 0 : viewer.motion.base });
  }, [chromeShown, reducedMotion, viewer.motion.base, chromeOpacity]);
  useEffect(() => {
    // Controls stay while the reader is zoomed, scrubbing thumbnails, reading info or using a screen reader.
    if (!chromeShown || zoomed || stripBusy || showInfo || screenReader) return;
    const timer = setTimeout(() => setChromeShown(false), CHROME_HIDE_MS);
    return () => clearTimeout(timer);
  }, [chromeShown, zoomed, stripBusy, showInfo, screenReader, index, activity]);
  useAnimatedReaction(
    () => Math.round(zoom.value * 20) / 20,
    (value, previous) => {
      if (value === previous) return;
      runOnJS(setZoomPercent)(Math.round(value * 100));
      runOnJS(setZoomed)(value > 1.05);
    },
  );
  useEffect(() => {
    if (!gallery) return;
    strip.current?.scrollTo({ x: Math.max(0, index * (STRIP_TILE + STRIP_GAP) - (canvas.width - STRIP_TILE) / 2 + STRIP_GAP), animated: !reducedMotion });
  }, [index, gallery, canvas.width, reducedMotion]);

  const open = () => {
    onTransitionActiveRef.current?.(true);
    Keyboard.dismiss();
    progress.value = withTiming(1, { duration: reducedMotion ? 120 : 240, easing: Easing.out(Easing.cubic) });
  };
  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const closeViewport = { width: viewport.width, height: viewport.height };
    let started = false;
    const animate = (rect?: ImageRect | null) => {
      if (started) return;
      started = true;
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = null;
      const sameViewport = currentViewport.current.width === closeViewport.width && currentViewport.current.height === closeViewport.height;
      morph.value = sameViewport && visibleRect(rect, viewport.width, viewport.height);
      if (morph.value && rect) sourceRect.value = rect;
      progress.value = withTiming(0, { duration: reducedMotion ? 120 : 220, easing: Easing.out(Easing.cubic) }, (finished) => {
        if (finished) runOnJS(completeClose)();
      });
    };
    const measure = origin?.measureAt
      ? (done: (rect: ImageRect | null) => void) => origin.measureAt!(indexRef.current, done)
      : indexRef.current === opened ? origin?.measure : undefined;
    if (measure) {
      // A finished run can replace the originating native view before its measurement returns.
      closeTimer.current = setTimeout(() => animate(null), 80);
      try { measure(animate); } catch { animate(null); }
    } else animate(initialViewport.current.width === viewport.width && initialViewport.current.height === viewport.height && indexRef.current === opened ? origin?.rect : null);
  }, [origin, opened, completeClose, reducedMotion, progress, sourceRect, morph, viewport.width, viewport.height]);

  const setPage = useCallback((next: number) => {
    if (next === indexRef.current) return;
    setIndex(next);
    setActivity((value) => value + 1);
    onIndexChangeRef.current?.(next);
    void haptics.select();
  }, []);
  const goTo = useCallback((next: number) => {
    if (next === indexRef.current) return;
    cancelAnimation(pagerFrac);
    // Only the neighbouring pages are mounted, so a longer jump cuts instead of sweeping across blank pages.
    if (Math.abs(next - indexRef.current) > 1 || reducedMotion) pagerFrac.value = -next;
    else pagerFrac.value = withSpring(-next, viewer.motion.springs.settle);
    setPage(next);
  }, [pagerFrac, reducedMotion, setPage, viewer.motion.springs.settle]);
  const toggleChrome = useCallback(() => setChromeShown((value) => !value), []);

  const backdrop = useAnimatedStyle(() => ({
    opacity: progress.value * (1 - Math.min(dragY.value / (viewport.height * 0.6), 0.7)),
  }));
  const image = useAnimatedStyle(() => {
    const p = reducedMotion ? 1 : progress.value;
    const start = morph.value ? sourceRect.value : target;
    const shrink = 1 - Math.min(dragY.value / viewport.height, 0.4) * 0.65 * progress.value;
    return {
      left: start.x + (target.x - start.x) * p,
      top: start.y + (target.y - start.y) * p,
      width: start.width + (target.width - start.width) * p,
      height: start.height + (target.height - start.height) * p,
      borderRadius: start.radius * (1 - p),
      opacity: !morph.value || reducedMotion ? progress.value : 1,
      transform: [{ translateX: dragX.value * progress.value }, { translateY: dragY.value * progress.value }, { scale: shrink }],
    };
  });
  const track = useAnimatedStyle(() => ({
    transform: [{ translateX: `${pagerFrac.value * 100}%` }],
  }));
  const chrome = useAnimatedStyle(() => ({
    opacity: progress.value * (1 - Math.min(dragY.value / 100, 1)) * chromeOpacity.value,
  }));
  const zoomPill = useAnimatedStyle(() => ({
    opacity: withTiming(zoom.value > 1.05 ? 1 : 0, { duration: reducedMotion ? 0 : viewer.motion.fast }),
  }));
  const chromePointer = chromeShown ? "box-none" : "none";

  function flash(message: string) {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 1800);
  }
  async function share() {
    if (busy) return;
    setBusy("share"); setError(""); setActivity((value) => value + 1);
    const controller = new AbortController();
    operation.current = controller;
    try { await shareArtifact(current, undefined, controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(errorForDisplay(reason, "error.download")); }
    finally { if (operation.current === controller) operation.current = null; if (!controller.signal.aborted) setBusy(""); }
  }
  async function copy() {
    if (busy) return;
    setBusy("copy"); setError(""); setActivity((value) => value + 1);
    const controller = new AbortController();
    operation.current = controller;
    let local: Awaited<ReturnType<typeof downloadArtifact>> | undefined;
    try {
      // The clipboard needs bytes, so reuse the private per-open download rather than a credentialed URL.
      local = await downloadArtifact(current, controller.signal, { maxBytes: COPY_MAX_BYTES });
      const base64 = await FileSystem.readAsStringAsync(local.uri, { encoding: FileSystem.EncodingType.Base64 });
      if (controller.signal.aborted) return;
      await Clipboard.setImageAsync(base64);
      void haptics.success();
      flash(t("file.copied"));
    } catch (reason) {
      if (!controller.signal.aborted) { void haptics.error(); setError(errorForDisplay(reason, "error.download")); }
    } finally {
      await local?.dispose().catch(() => undefined);
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) setBusy("");
    }
  }

  const generation = current.generation;
  const pill = [styles.pill, { borderRadius: viewer.radius.pill }];
  const mono = { fontFamily: viewer.fonts.monoMedium, fontSize: viewer.type.sm, color: viewer.colors.ink };
  return (
    <>
      <StatusBar style="light" />
      <Modal visible={presented} transparent animationType="none" presentationStyle="overFullScreen" onShow={open} onRequestClose={close} statusBarTranslucent navigationBarTranslucent supportedOrientations={modalOrientations}>
      <SafeAreaListener style={styles.root} onChange={updateModalMetrics} accessibilityViewIsModal onAccessibilityEscape={close}>
      <GestureHandlerRootView style={styles.root}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: viewer.colors.backdrop }, backdrop]} />
        <Animated.View style={[styles.image, image]}>
          <Animated.View style={[StyleSheet.absoluteFill, track]}>
            {list.map((item, position) => Math.abs(position - index) > 1 ? null : (
              <View key={item.id} style={[styles.page, { left: `${position * 100}%` }]}>
                {position === index ? (
                  <ZoomImage
                    file={item} imageRatio={position === opened ? ratio : undefined} transitionProgress={progress} dragX={dragX} dragY={dragY} onDismiss={close}
                    paging={gallery ? { frac: pagerFrac, index, count: list.length, onSettle: setPage } : undefined}
                    zoom={zoom} onTap={toggleChrome}
                  />
                ) : <ZoomImage file={item} interactive={false} />}
              </View>
            ))}
          </Animated.View>
        </Animated.View>
        <Animated.View pointerEvents={chromePointer} style={[styles.toolbar, { top: insets.top + 8, left: insets.left + 14, right: insets.right + 14 }, chrome]}>
          <IconButton icon={X} label={t("image.close")} onPress={close} variant="glass" colorScheme="dark" size={44} />
          {gallery && (
            <GlassSurface colorScheme="dark" pointerEvents="none" accessible accessibilityLabel={t("image.position", { index: index + 1, total: list.length })} style={pill}>
              <Text style={mono}>{index + 1} / {list.length}</Text>
            </GlassSurface>
          )}
          <Animated.View pointerEvents="none" style={zoomPill}>
            <GlassSurface colorScheme="dark" accessible accessibilityLabel={t("image.zoomLevel", { percent: zoomPercent })} style={pill}>
              <Text style={mono}>{zoomPercent}%</Text>
            </GlassSurface>
          </Animated.View>
          <View style={{ flex: 1 }} />
          <IconButton icon={Info} label={t("image.info")} selected={showInfo} onPress={() => { setShowInfo(!showInfo); setActivity((value) => value + 1); }} variant={showInfo ? "filled" : "glass"} colorScheme="dark" size={44} />
        </Animated.View>
        {showInfo && (
          <Animated.View style={[styles.info, { top: insets.top + 64, left: insets.left + 14, right: insets.right + 14, maxHeight: Math.min(canvas.height * 0.36, target.height), borderRadius: viewer.radius.xl, backgroundColor: viewer.colors.raised, borderColor: viewer.colors.lineStrong }, chrome]}>
            <ScrollView contentContainerStyle={styles.infoContent}>
              <Text style={[styles.infoTitle, { fontFamily: viewer.uiFonts.medium, color: viewer.colors.ink, fontSize: viewer.scaledType.ui }]}>{generation ? t("image.generationInfo") : current.name}</Text>
              {generation && <Text selectable style={[styles.prompt, { fontFamily: viewer.fonts.regular, fontSize: viewer.scaledType.ui, lineHeight: Math.round(viewer.scaledType.ui * 1.45), color: viewer.colors.ink2 }]}>{generation.prompt}</Text>}
              {generation?.revised_prompt && generation.revised_prompt !== generation.prompt && <Text selectable style={[styles.meta, { fontFamily: viewer.fonts.regular, fontSize: viewer.scaledType.sm, lineHeight: Math.round(viewer.scaledType.sm * 1.45), color: viewer.colors.muted }]}>{generation.revised_prompt}</Text>}
              <Text style={[styles.meta, { fontFamily: viewer.fonts.monoRegular, fontSize: viewer.scaledType.xs, lineHeight: Math.round(viewer.scaledType.xs * 1.45), color: viewer.colors.muted }]}>{[generation?.model_name || generation?.model_id, generation?.size, generation?.quality, generation?.output_format, fileSize(current.size)].filter(Boolean).join(" · ")}</Text>
            </ScrollView>
          </Animated.View>
        )}
        <Animated.View pointerEvents={chromePointer} style={[styles.bottom, { bottom: insets.bottom + 8, left: insets.left + 14, right: insets.right + 14 }, chrome]}>
          {gallery && (
            <ScrollView ref={strip} horizontal showsHorizontalScrollIndicator={false} style={styles.strip} contentContainerStyle={styles.stripContent}
              onScrollBeginDrag={() => setStripBusy(true)} onScrollEndDrag={() => setStripBusy(false)} onMomentumScrollEnd={() => setStripBusy(false)}>
              {list.map((item, position) => (
                <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={t("image.showNumbered", { index: position + 1 })} accessibilityState={{ selected: position === index }}
                  onPress={() => goTo(position)}
                  style={{ width: STRIP_TILE, height: STRIP_TILE, borderRadius: viewer.radius.md, overflow: "hidden", borderWidth: 1.5, borderColor: position === index ? viewer.colors.ink : viewer.colors.line, opacity: position === index ? 1 : 0.62 }}>
                  <Image source={imageSource(item)} contentFit="cover" recyclingKey={item.id} transition={reducedMotion ? 0 : viewer.motion.fast} style={StyleSheet.absoluteFill} />
                </Pressable>
              ))}
            </ScrollView>
          )}
          <GlassSurface colorScheme="dark" interactive style={[styles.actions, { borderRadius: viewer.radius.pill }]}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("file.copyImage")} accessibilityState={{ disabled: Boolean(busy), busy: busy === "copy" }} disabled={Boolean(busy)} onPress={() => void copy()} style={[styles.action, { opacity: busy && busy !== "copy" ? 0.4 : 1 }]}>
              <Copy size={18} color={viewer.colors.ink} strokeWidth={1.7} />
              <Text style={mono}>{t("file.copyImage")}</Text>
            </Pressable>
            <View style={[styles.divider, { backgroundColor: viewer.colors.line }]} />
            <Pressable accessibilityRole="button" accessibilityLabel={t("file.share")} accessibilityState={{ disabled: Boolean(busy), busy: busy === "share" }} disabled={Boolean(busy)} onPress={() => void share()} style={[styles.action, { opacity: busy && busy !== "share" ? 0.4 : 1 }]}>
              <Share2 size={18} color={viewer.colors.ink} strokeWidth={1.7} />
              <Text style={mono}>{t("file.share")}</Text>
            </Pressable>
          </GlassSurface>
        </Animated.View>
        {Boolean(notice) && (
          <GlassSurface colorScheme="dark" pointerEvents="none" accessibilityRole="alert" style={[styles.notice, pill, { top: insets.top + 64 }]}>
            <Text style={mono}>{notice}</Text>
          </GlassSurface>
        )}
        {Boolean(error) && (
          <GlassSurface colorScheme="dark" accessibilityRole="alert" style={[styles.notice, pill, { top: insets.top + 64, maxWidth: Math.max(200, canvas.width - insets.left - insets.right - 40) }]}>
            <Text numberOfLines={2} style={{ fontFamily: viewer.uiFonts.regular, fontSize: viewer.scaledType.sm, color: viewer.colors.danger, textAlign: "center" }}>
              {errorText(error)}
            </Text>
          </GlassSurface>
        )}
      </GestureHandlerRootView>
      </SafeAreaListener>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  image: { position: "absolute", overflow: "hidden" },
  page: { position: "absolute", top: 0, width: "100%", height: "100%" },
  toolbar: { position: "absolute", flexDirection: "row", alignItems: "center", gap: 10 },
  pill: { height: 32, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  info: { position: "absolute", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  infoContent: { padding: 16, gap: 9 }, infoTitle: {}, prompt: { fontSize: 14, lineHeight: 21 }, meta: { fontSize: 12, lineHeight: 18 },
  bottom: { position: "absolute", alignItems: "center", gap: STRIP_GAP },
  strip: { alignSelf: "stretch", flexGrow: 0 },
  stripContent: { gap: STRIP_GAP, paddingHorizontal: 2, minWidth: "100%", justifyContent: "center" },
  actions: { flexDirection: "row", alignItems: "center", height: ACTION_HEIGHT, overflow: "hidden" },
  action: { height: ACTION_HEIGHT, minWidth: 44, paddingHorizontal: 18, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  divider: { width: StyleSheet.hairlineWidth, height: 20 },
  notice: { position: "absolute", alignSelf: "center" },
  error: { position: "absolute", textAlign: "center" },
});
