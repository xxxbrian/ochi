import {
  Animated, AnimatedValue, Clipboard, Easing, Keyboard, PanResponder, Scroll, Text, View,
  cleanup, computed, effect, platform, reduceMotion, safeArea, safeAreaInsets, screenReaderEnabled,
  signal, windowSize, type Bounds, type Edges, type Point, type Size, type ViewRef,
} from "nsh";
import { Button as BaseButton, Dialog } from "nsh/base";
import { t } from "nsh/i18n";
import { activeLook, lookMetrics } from "../lib/state";
import { MONO_THEME, QUIET_THEME } from "../theme/looks";
import { Icon, type IconName } from "./Icon";
import {
  MediaImage,
  canExportMedia,
  canShareMedia,
  exportMedia,
  imageClipboardUrl,
  isAbortError,
} from "./MediaSource";

export interface MediaPhoto {
  id: string;
  url: string;
  name?: string;
}

export interface PhotoGridProps {
  photos: readonly MediaPhoto[];
  maxWidth?: number;
  onPressPhoto?: (index: number, photo: MediaPhoto) => void;
  class?: string;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const STRIP_TILE = 44;
const STRIP_GAP = 8;
const GALLERY_HIDE_MS = 2500;
export const MEDIA_ORIENTATIONS = ["portrait", "landscape-left", "landscape-right"] as const;
const darkColor = (key: string) => String((activeLook() === "quiet" ? QUIET_THEME : MONO_THEME).cssVars.dark?.[key] ?? "transparent");

type GalleryRect = Point & Size;

interface GalleryOrigin {
  photo: MediaPhoto;
  at: number;
  measure: (photo: MediaPhoto) => Promise<GalleryRect | null>;
}

// Chat opens the viewer through the existing index callback. Hand off the pressed tile's native ref once.
let pressedOrigin: GalleryOrigin | undefined;

export function PhotoGrid(props: PhotoGridProps) {
  const shown = () => props.photos.slice(0, 4);
  const count = () => shown().length;
  const overflow = () => Math.max(0, props.photos.length - 4);
  const tiles: (ViewRef | undefined)[] = [];
  const natural = signal<{ url: string; ratio: number } | null>(null);
  const ratio = () => {
    if (count() === 2) return 2 / 1.05;
    if (count() > 2) return 1.4;
    const loaded = natural();
    return clamp(loaded && loaded.url === shown()[0]?.url ? loaded.ratio : 4 / 3, 0.75, 1.6);
  };
  const measure = async (photo: MediaPhoto) => {
    const index = props.photos.findIndex((candidate) => candidate.id === photo.id && candidate.url === photo.url);
    const result = index < 0 ? null : await tiles[Math.min(index, count() - 1)]?.measure();
    return result ? { ...result.pagePosition, ...result.bounds.size } : null;
  };
  const tile = (index: number) => {
    const photo = () => shown()[index];
    return (
      <BaseButton
        ref={(node) => { tiles[index] = node; }}
        accessibilityLabel={photo()?.name ? t("files.viewNamed", { name: photo().name! }) : t("files.image.showNumbered", { index: index + 1 })}
        onPress={() => {
          if (!props.onPressPhoto || !photo()) return;
          const origin = { photo: photo(), at: Date.now(), measure };
          pressedOrigin = origin;
          setTimeout(() => { if (pressedOrigin === origin) pressedOrigin = undefined; }, 500);
          props.onPressPhoto(index, origin.photo);
        }}
        class="flex-1 min-w-0 min-h-0 relative overflow-hidden bg-sunken"
      >
        <MediaImage
          url={photo()?.url ?? ""}
          fit="cover"
          onSize={(width, height) => {
            if (index === 0 && count() === 1 && width > 0 && height > 0 && photo()) {
              natural.set({ url: photo().url, ratio: width / height });
            }
          }}
        />
        <If when={index === 3 && overflow() > 0}>
          <View class="absolute inset-0 items-center justify-center" style={{ backgroundColor: darkColor("scrim"), pointerEvents: "none" }}>
            <Text class="text-base font-mono font-medium" style={{ color: darkColor("foreground") }}>{`+${overflow()}`}</Text>
          </View>
        </If>
      </BaseButton>
    );
  };
  return (
    <If when={count() > 0}>
      <View
        class={`relative gap-[3px] overflow-hidden rounded-(--radius-lg) bg-sunken ${props.class ?? ""}`}
        style={{
          width: Math.min(props.maxWidth ?? (count() === 1 ? 360 : 420), Math.max(1, windowSize().width - 32)),
          maxWidth: "100%",
          aspectRatio: ratio(),
        }}
      >
        <If when={count() === 1}>{tile(0)}</If>
        <If when={count() === 2}>
          <View class="flex-1 flex-row gap-[3px]">{tile(0)}{tile(1)}</View>
        </If>
        <If when={count() === 3}>
          <View class="flex-1 flex-row gap-[3px]">
            <View style={{ flex: 1.35 }}>{tile(0)}</View>
            <View class="flex-1 gap-[3px]">{tile(1)}{tile(2)}</View>
          </View>
        </If>
        <If when={count() === 4}>
          <View class="flex-1 flex-row gap-[3px]">{tile(0)}{tile(1)}</View>
          <View class="flex-1 flex-row gap-[3px]">{tile(2)}{tile(3)}</View>
        </If>
        <View class="absolute inset-0 rounded-(--radius-lg) border border-border" style={{ pointerEvents: "none" }} />
      </View>
    </If>
  );
}

export interface ImageGalleryProps {
  open: boolean;
  photos: readonly MediaPhoto[];
  initialIndex?: number;
  onClose: () => void;
  onDownload?: (photo: MediaPhoto) => void;
}

function GalleryButton(props: {
  ref?: ViewRef | ((node: ViewRef) => void);
  icon: IconName;
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      ref={props.ref}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class="w-11 h-11 rounded-(--radius-pill) border items-center justify-center disabled:opacity-40"
      style={{ backgroundColor: darkColor("raised"), borderColor: darkColor("border") }}
    >
      <Icon name={props.icon} size={18} color={darkColor("foreground")} />
    </BaseButton>
  );
}

export function ImageGallery(props: ImageGalleryProps) {
  return (
    <If when={props.open && props.photos.length > 0}>
      <Gallery {...props} />
    </If>
  );
}

function Gallery(props: ImageGalleryProps) {
  const dialogInsets = signal<Edges | null>(null);
  const insets = () => dialogInsets() ?? safeArea();
  const index = signal(clamp(props.initialIndex ?? 0, 0, props.photos.length - 1));
  const current = () => props.photos[index()] ?? props.photos[0];
  const multiple = () => props.photos.length > 1;
  const viewport = signal<Size | null>(null);
  const stage = computed(() => {
    const size = viewport() ?? windowSize();
    const safe = insets();
    // Keep the fitted image clear of the modal's controls even while they are hidden.
    const bottom = multiple() ? 132 : 72;
    const top = Math.min(64, Math.max(0, (size.height - safe.top - safe.bottom) / 4));
    return {
      x: safe.left,
      y: safe.top + top,
      width: Math.max(1, size.width - safe.left - safe.right),
      height: Math.max(1, size.height - safe.top - safe.bottom - top - bottom),
    };
  });
  const origin = pressedOrigin && Date.now() - pressedOrigin.at < 500 &&
    pressedOrigin.photo.id === current()?.id && pressedOrigin.photo.url === current()?.url ? pressedOrigin : undefined;
  if (origin) pressedOrigin = undefined;
  const morphFrom = signal<GalleryRect | null>(null);
  const shown = new AnimatedValue(0);
  const pageX = new AnimatedValue(0);
  const dismissX = new AnimatedValue(0);
  const dismissY = new AnimatedValue(0);
  const chrome = signal(true);
  const info = signal(false);
  const stripDragging = signal(false);
  const activity = signal(0);
  const size = signal<Size | null>(null);
  const zoom = signal(1);
  const position = signal<Point>({ x: 0, y: 0 });
  const action = signal<"copy" | "download" | null>(null);
  const notice = signal("");
  const strip = signal<import("nsh").ScrollRef | null>(null);
  let noticeTimer: number | undefined;
  let tapTimer: number | undefined;
  let operation: AbortController | undefined;
  let shareButton: ViewRef | undefined;
  let transition: ReturnType<typeof Animated.timing> | undefined;
  let closing = false;
  let mounted = true;
  const initialSize = windowSize();
  const sameViewport = () => windowSize().width === initialSize.width && windowSize().height === initialSize.height;
  const motion = () => lookMetrics().motion;
  const resetZoom = () => {
    zoom.set(1);
    position.set({ x: 0, y: 0 });
  };
  const keepChrome = () => {
    chrome.set(true);
    activity.update((value) => value + 1);
  };
  const cancelTap = () => {
    clearTimeout(tapTimer);
    tapTimer = undefined;
  };
  cleanup(() => {
    mounted = false;
    transition?.stop();
    operation?.abort();
    clearTimeout(noticeTimer);
    cancelTap();
  });
  const measure = async (photo: MediaPhoto) => {
    let rect: GalleryRect | null = null;
    try { rect = await origin?.measure(photo) ?? null; } catch { /* The originating row may have gone away. */ }
    const root = viewport() ?? windowSize();
    return sameViewport() && rect && rect.width > 0 && rect.height > 0 && rect.x < root.width &&
      rect.y < root.height && rect.x + rect.width > 0 && rect.y + rect.height > 0 ? rect : null;
  };
  function animate(toValue: number) {
    transition?.stop();
    transition = Animated.timing(shown, { toValue, duration: reduceMotion() ? 0 : motion().base, easing: Easing.out(Easing.cubic) });
    return transition.start();
  }
  Keyboard.dismiss();
  void (async () => {
    const photo = current();
    if (origin && photo && !reduceMotion()) {
      const rect = await measure(photo);
      if (mounted && !closing) morphFrom.set(rect);
    }
    if (mounted && !closing) {
      const result = await animate(1);
      if (result.finished && mounted && !closing) morphFrom.set(null);
    }
  })();

  const close = async () => {
    if (closing) return;
    closing = true;
    operation?.abort();
    cancelTap();
    const photo = current();
    const rect = origin && photo && !reduceMotion() && zoom() === 1 ? await measure(photo) : null;
    if (!mounted) return;
    morphFrom.set(rect);
    if (rect) {
      void dismissX.timing(0, { duration: motion().base });
      void dismissY.timing(0, { duration: motion().base });
    }
    await animate(0);
    if (mounted) props.onClose();
  };

  effect(() => {
    activity();
    if (!chrome() || info() || stripDragging() || action() || zoom() > 1 || screenReaderEnabled() || platform.desktop) return;
    const timer = setTimeout(() => chrome.set(false), GALLERY_HIDE_MS);
    return () => clearTimeout(timer);
  });
  effect(() => {
    const view = strip();
    const width = stage().width;
    const active = index();
    view?.scrollTo({ x: Math.max(0, active * (STRIP_TILE + STRIP_GAP) - (width - STRIP_TILE) / 2), animated: !reduceMotion() });
  });
  effect(() => {
    if (!sameViewport()) morphFrom.set(null);
  });

  const select = (target: number) => {
    if (closing) return;
    const next = clamp(target, 0, props.photos.length - 1);
    if (index() === next) return;
    operation?.abort();
    pageX.set(0);
    resetZoom();
    size.set(null);
    index.set(next);
    keepChrome();
  };
  const imageSize = () => {
    const frame = stage();
    const natural = size();
    if (!natural) return frame;
    const fit = Math.min(frame.width / natural.width, frame.height / natural.height);
    return { width: natural.width * fit, height: natural.height * fit };
  };
  const constrainPan = (point: Point, scale: number) => {
    const frame = stage();
    const image = imageSize();
    const edgeX = Math.max(0, (image.width * scale - frame.width) / 2);
    const edgeY = Math.max(0, (image.height * scale - frame.height) / 2);
    return { x: clamp(point.x, -edgeX, edgeX), y: clamp(point.y, -edgeY, edgeY) };
  };
  const setZoom = (scale: number, focus?: Point) => {
    const next = clamp(scale, 1, 4);
    const frame = stage();
    const point = focus ? { x: focus.x - frame.x - frame.width / 2, y: focus.y - frame.y - frame.height / 2 } : { x: 0, y: 0 };
    const previous = position();
    const change = next / zoom();
    position.set(constrainPan({ x: point.x - (point.x - previous.x) * change, y: point.y - (point.y - previous.y) * change }, next));
    zoom.set(next);
    keepChrome();
  };

  let intent: "page" | "dismiss" | "pan" | "pinch" | null = null;
  let dragOrigin: Point = { x: 0, y: 0 };
  let pinchDistance = 0;
  const settleDrag = () => {
    for (const value of [pageX, dismissX, dismissY]) {
      void Animated.timing(value, { toValue: 0, duration: reduceMotion() ? 0 : motion().fast }).start();
    }
  };
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (event, gesture) => !closing &&
      (event.touches.length > 1 || Math.hypot(gesture.dx, gesture.dy) > 7),
    onPanResponderGrant: () => {
      cancelTap();
      intent = null;
      pinchDistance = 0;
      dragOrigin = position();
      for (const value of [pageX, dismissX, dismissY]) void value.stop();
    },
    onPanResponderMove: (event, gesture) => {
      if (event.touches.length >= 2) {
        const [a, b] = event.touches;
        const distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
        if (distance > 0 && pinchDistance > 0) {
          setZoom(zoom() * distance / pinchDistance, { x: (a.pageX + b.pageX) / 2, y: (a.pageY + b.pageY) / 2 });
        }
        if (intent !== "pinch") settleDrag();
        intent = "pinch";
        pinchDistance = distance;
        return;
      }
      if (intent === "pinch") return;
      const { dx, dy } = gesture;
      if (!intent && Math.hypot(dx, dy) < 5) return;
      intent ??= zoom() > 1 ? "pan" : Math.abs(dx) > Math.abs(dy) ? "page" : "dismiss";
      if (intent === "pan") {
        position.set(constrainPan({ x: dragOrigin.x + dx, y: dragOrigin.y + dy }, zoom()));
      } else if (intent === "page" && multiple()) {
        const atEdge = (index() === 0 && dx > 0) || (index() === props.photos.length - 1 && dx < 0);
        pageX.set(atEdge ? dx * 0.2 : clamp(dx, -stage().width, stage().width));
      } else if (intent === "dismiss") {
        dismissX.set(dy > 0 ? dx * 0.3 : 0);
        dismissY.set(Math.max(0, dy));
      }
    },
    onPanResponderRelease: (_event, gesture) => {
      if (intent === "dismiss" && (gesture.dy > 100 || (gesture.dy > 30 && gesture.vy > 650))) {
        void close();
      } else if (intent === "page" && (Math.abs(gesture.dx) > Math.min(stage().width * 0.2, 100) ||
        (Math.abs(gesture.dx) > 18 && Math.abs(gesture.vx) > 650))) {
        const next = index() + (gesture.dx > 0 ? -1 : 1);
        if (next < 0 || next >= props.photos.length) settleDrag();
        else if (reduceMotion()) select(next);
        else void pageX.timing(Math.sign(gesture.dx) * stage().width, {
          duration: motion().fast, easing: Easing.out(Easing.cubic),
        }).then(({ finished }) => { if (mounted && finished) select(next); });
      } else settleDrag();
      intent = null;
    },
    onPanResponderTerminate: () => {
      intent = null;
      settleDrag();
    },
  });

  const flash = (message: string) => {
    notice.set(message);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.set(""), 1800);
  };
  const copy = async () => {
    const photo = current();
    if (!photo || action() || closing) return;
    action.set("copy");
    const controller = new AbortController();
    operation = controller;
    try {
      const image = await imageClipboardUrl(photo.url, controller.signal);
      if (controller.signal.aborted) return;
      await Clipboard.writeImage(image);
      if (mounted && !closing) flash(t("files.viewer.copied"));
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason) && mounted && !closing) {
        flash(t("files.viewer.copyFailed"));
      }
    } finally {
      if (operation === controller) operation = undefined;
      if (mounted && !closing) action.set(null);
    }
  };
  const canShareCurrent = () => {
    const url = current()?.url ?? "";
    return !props.onDownload && canShareMedia(url);
  };
  const download = async () => {
    const photo = current();
    if (!photo || action() || closing) return;
    const useShare = !props.onDownload && canShareMedia(photo.url);
    action.set("download");
    const controller = new AbortController();
    operation = controller;
    try {
      if (props.onDownload) props.onDownload(photo);
      else {
        await exportMedia({
          rawUrl: photo.url,
          filename: photo.name,
          signal: controller.signal,
          anchor: shareButton,
        });
      }
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason) && mounted && !closing) {
        flash(reason instanceof Error && reason.message ? reason.message : t(useShare ? "error.share" : "error.download"));
      }
    } finally {
      if (operation === controller) operation = undefined;
      if (mounted && !closing) action.set(null);
    }
  };

  const dragProgress = () => dismissY.interpolate({
    inputRange: [0, Math.max(1, (viewport() ?? windowSize()).height * 0.5)],
    outputRange: [0, 1],
    extrapolate: "clamp",
  });
  const transitionStyle = () => {
    const frame = stage();
    const start = morphFrom();
    const base = { left: frame.x, top: frame.y, width: frame.width, height: frame.height };
    const shrink = reduceMotion() ? 1 : dragProgress().mul(-0.26).add(1);
    if (!start) return { ...base, transform: [{ translateX: dismissX }, { translateY: dismissY }, { scale: shrink }] };
    const toward = (from: number, to: number) => shown.interpolate({ inputRange: [0, 1], outputRange: [from, to] });
    return {
      ...base,
      borderRadius: lookMetrics().radius.lg,
      transform: [
        { translateX: toward(start.x + start.width / 2 - frame.x - frame.width / 2, 0).add(dismissX) },
        { translateY: toward(start.y + start.height / 2 - frame.y - frame.height / 2, 0).add(dismissY) },
        { scaleX: toward(start.width / frame.width, 1).mul(shrink) },
        { scaleY: toward(start.height / frame.height, 1).mul(shrink) },
      ],
    };
  };
  const onLayout = ({ bounds }: { bounds: Bounds }) => {
    const previous = viewport();
    if (previous?.width === bounds.size.width && previous?.height === bounds.size.height) return;
    viewport.set(bounds.size);
    resetZoom();
    settleDrag();
  };
  return (
    <Dialog
      open
      presentation="fullScreen"
      style={{ width: "100%", height: "100%" }}
      animation="none"
      ios={{ supportedOrientations: [...MEDIA_ORIENTATIONS] }}
      android={{ statusBarTranslucent: true }}
      statusBar={{ foreground: "light" }}
      accessibilityLabel={t("files.viewer.label", { name: current()?.name ?? "" })}
      closeOnEscape={false}
      closeOnSwipe={false}
      onCancel={() => void close()}
    >
      <View class="flex-1 relative overflow-hidden" testID="image-gallery" onLayout={onLayout} focusable captureKeys={["arrowleft", "arrowright"]} onKeyDown={({ key }) => {
        if (key === "ArrowLeft") select(index() - 1);
        if (key === "ArrowRight") select(index() + 1);
      }}>
        <GallerySafeArea onChange={(edges) => dialogInsets.set(edges)} />
        <View class="absolute inset-0" style={{ opacity: shown.mul(dragProgress().mul(-0.65).add(1)), backgroundColor: darkColor("backdrop"), pointerEvents: "none" }} />
        <View
          class="absolute overflow-hidden"
          style={{ ...transitionStyle(), opacity: shown }}
        >
          <View class="absolute inset-0" style={{ transform: [{ translateX: pageX }] }}>
            {[-1, 0, 1].map((offset) => (
              <If when={props.photos[index() + offset]}>
                {(photo) => (
                  <View
                    class="absolute top-0 h-full w-full"
                    style={{ left: `${offset * 100}%`, transform: offset === 0 ? [
                      { translateX: position().x }, { translateY: position().y }, { scale: zoom() },
                    ] : undefined }}
                  >
                    <MediaImage
                      url={photo().url}
                      fit="contain"
                      onSize={offset === 0 ? (width, height) => {
                        if (width > 0 && height > 0) size.set({ width, height });
                      } : undefined}
                    />
                  </View>
                )}
              </If>
            ))}
          </View>
        </View>
        <View
          {...pan.panHandlers}
          testID="gallery-gestures"
          class="absolute inset-0"
          onPress={({ clickCount, pagePosition }) => {
            if (screenReaderEnabled()) return;
            if (clickCount > 1 || tapTimer !== undefined) {
              cancelTap();
              setZoom(zoom() > 1 ? 1 : 2.5, pagePosition);
            } else tapTimer = setTimeout(() => {
              tapTimer = undefined;
              chrome.set(!chrome());
              activity.update((value) => value + 1);
            }, 240);
          }}
          onPinch={({ delta, pagePosition }) => setZoom(zoom() * (1 + delta), pagePosition)}
          onWheel={({ delta, modifiers, pagePosition }) => {
            if (modifiers.control || modifiers.platform) setZoom(zoom() * Math.exp(-delta.y * 0.01), pagePosition);
            else if (zoom() > 1) position.set(constrainPan({ x: position().x - delta.x, y: position().y - delta.y }, zoom()));
          }}
        />
        <If when={chrome() || screenReaderEnabled()}>
          <View class="absolute flex-row items-center gap-2" style={{ top: insets().top + 8, left: insets().left + 14, right: insets().right + 14, opacity: shown }}>
            <GalleryButton icon="x" label={t("files.image.close")} onPress={() => void close()} />
            <If when={multiple()}>
              <Text class="text-xs font-mono" accessibilityLabel={t("files.image.position", { index: index() + 1, total: props.photos.length })} style={{ color: darkColor("foreground") }}>
                {t("files.viewer.counter", { current: index() + 1, total: props.photos.length })}
              </Text>
            </If>
            <If when={zoom() > 1}>
              <Text class="text-xs font-mono" accessibilityLabel={t("files.image.zoomLevel", { percent: Math.round(zoom() * 100) })} style={{ color: darkColor("foreground") }}>
                {`${Math.round(zoom() * 100)}%`}
              </Text>
            </If>
            <View class="flex-1" />
            <GalleryButton icon="info" label={t("files.image.info")} onPress={() => { info.set(!info()); keepChrome(); }} />
          </View>
          <If when={info()}>
            <View class="absolute rounded-(--radius-panel) border p-3 gap-1" style={{ top: insets().top + 64, left: insets().left + 14, right: insets().right + 14, backgroundColor: darkColor("raised"), borderColor: darkColor("border") }}>
              <Text class="text-sm truncate" style={{ color: darkColor("foreground") }}>{current()?.name}</Text>
              <If when={size()}>
                {(pixels) => <Text class="font-mono text-xs" style={{ color: darkColor("muted-foreground") }}>{`${pixels().width} × ${pixels().height}`}</Text>}
              </If>
            </View>
          </If>
          <View class="absolute items-center gap-2" style={{ bottom: insets().bottom + 8, left: insets().left + 14, right: insets().right + 14, opacity: shown }}>
            <If when={notice()}>
              <Text accessibilityLiveRegion="polite" class="text-xs rounded-(--radius-pill) px-3 py-1.5" style={{ color: darkColor("foreground"), backgroundColor: darkColor("raised") }}>{notice()}</Text>
            </If>
            <If when={multiple()}>
              <Scroll
                horizontal scrollbar={false} class="w-full h-11" contentClass="flex-row items-center gap-2"
                ref={(node) => strip.set(node)}
                onScrollDragStart={() => stripDragging.set(true)}
                onScrollDragEnd={() => { stripDragging.set(false); keepChrome(); }}
                onScrollEnd={keepChrome}
              >
                <Each of={props.photos} key={(photo) => photo.id}>
                  {(photo, i) => (
                    <BaseButton
                      accessibilityLabel={t("files.image.showNumbered", { index: i() + 1 })}
                      selected={i() === index()}
                      class="relative w-11 h-11 shrink-0 overflow-hidden rounded-(--radius-md) border"
                      style={{ opacity: i() === index() ? 1 : 0.62, borderColor: i() === index() ? darkColor("foreground") : darkColor("border") }}
                      onPress={() => select(i())}
                    >
                      <MediaImage url={photo().url} fit="cover" />
                    </BaseButton>
                  )}
                </Each>
              </Scroll>
            </If>
            <View class="flex-row items-center gap-2">
              <If when={multiple()}>
                <GalleryButton icon="chevron-left" label={t("files.viewer.previous")} disabled={index() === 0} onPress={() => select(index() - 1)} />
              </If>
              <GalleryButton icon="zoom-out" label={t("files.viewer.zoomOut")} disabled={zoom() <= 1} onPress={() => setZoom(zoom() - 0.5)} />
              <GalleryButton icon="zoom-in" label={t("files.viewer.zoomIn")} disabled={zoom() >= 4} onPress={() => setZoom(zoom() + 0.5)} />
              <If when={platform.os !== "android"}>
                <GalleryButton icon="copy" label={t("files.viewer.copyImage")} disabled={Boolean(action())} onPress={() => void copy()} />
              </If>
              <If when={props.onDownload || canExportMedia(current()?.url ?? "")}>
                <GalleryButton
                  ref={(node) => { shareButton = node; }}
                  icon={canShareCurrent() ? "share" : "download"}
                  label={canShareCurrent() ? t("files.share") : t("files.download")}
                  disabled={Boolean(action())}
                  onPress={() => void download()}
                />
              </If>
              <If when={multiple()}>
                <GalleryButton icon="chevron-right" label={t("files.viewer.next")} disabled={index() === props.photos.length - 1} onPress={() => select(index() + 1)} />
              </If>
            </View>
          </View>
        </If>
      </View>
    </Dialog>
  );
}

function GallerySafeArea(props: { onChange: (edges: Edges) => void }) {
  const insets = safeAreaInsets();
  effect(() => props.onChange(insets()));
  return null;
}
