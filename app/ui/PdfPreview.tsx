import { Image, List, Scroll, Text, View, batch, cleanup, computed, effect, host, pixelRatio, platform, reduceMotion, signal, token, untracked, type ListRef, type ScrollRef } from "nsh";
import { Button as BaseButton, type ScrollbarTheme } from "nsh/base";
import { t } from "nsh/i18n";
import { PdfReader } from "ochi/core";
import { activeLocale, lookMetrics, preferences } from "../lib/state";
import { logFailure } from "../lib/log";
import { isAbortError, readPdfMedia } from "./MediaSource";
import { Button, EmptyState, IconButton, SkeletonRow } from "./primitives";

const MAX_ZOOM = 4;
const MAX_RASTER_WIDTH = 3072;
const PAGE_GUTTER = 12;
const DESKTOP_GUTTER = 28;
const DESKTOP_MIN_ZOOM = 0.35;
const DESKTOP_MAX_ZOOM = 2.5;
const PAGE_TOP = 24;
const PAGE_JUMP_INSET = 16;
const PAGE_GAP = 20;
const PAGE_BOTTOM = 84;
const PAGE_LOOKAHEAD = 600;
const PAGE_LIMIT = 8;
const READING_MARK = 0.4;
const MAX_PAGE_LAYOUT_EDGE = 16384;
const LETTER_PAGE = { width: 612, height: 792 };
const THUMB_WIDTH = 92;
const THUMB_LIMIT = 12;
const CONTROL_SIZE = { width: 44, height: 44 };
// NSH's GTK scroll surface supports scrolling but does not apply zoom commands.
const supportsZoom = platform.os !== "linux";

interface RasterRequest {
  page: number;
  width: number;
  thumbnail?: boolean;
}

interface PageImage {
  src: string;
  ratio: number;
}

interface CachedPage {
  width: number;
  image: PageImage | null;
}

interface PageBox {
  width: number;
  height: number;
  precedingHeight: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const pageTop = (box: PageBox, index: number, scale: number) => PAGE_TOP + box.precedingHeight * scale + index * PAGE_GAP;

function pageAt(boxes: readonly PageBox[], scale: number, offset: number) {
  let low = 0;
  let high = boxes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (pageTop(boxes[middle], middle, scale) <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

/** One instance per account, server, document version and attempt. */
export function PdfPreview(props: { url: string; desktop: boolean; compact: boolean; scrollbar: ScrollbarTheme; onRetry: () => void }) {
  const reader = new PdfReader();
  const controller = new AbortController();
  const total = signal(0);
  const mobilePage = signal(1);
  const zoom = signal(1);
  const desktopZoom = signal<number | null>(null);
  const fittedWidth = signal(0);
  const viewport = signal({ width: 0, height: 0 });
  const scrollY = signal(0);
  const jump = signal<{ page: number; offset: number } | null>(null);
  const images = signal(new Map<number, CachedPage>());
  const thumbnails = signal(new Map<number, CachedPage>());
  const visibleThumbnails = signal<number[]>([]);
  const error = signal("");
  const showRail = () => props.desktop && !props.compact && total() > 0;
  const pageNumbers = computed(() => showRail() ? Array.from({ length: total() }, (_, index) => index + 1) : []);
  // Exact page offsets require metadata only, including for pages too far away to mount.
  const metrics = computed(() => {
    let height = 0;
    let widest = 0;
    const boxes: PageBox[] = Array.from({ length: props.desktop ? total() : 0 }, (_, index) => {
      const { width, height: rawHeight } = reader.pageSize(index + 1);
      const cap = Math.min(1, MAX_PAGE_LAYOUT_EDGE / Math.max(width, rawHeight));
      const size = cap > 0 && width > 0 && rawHeight > 0 ? { width: width * cap, height: rawHeight * cap } : LETTER_PAGE;
      const box = { ...size, precedingHeight: height };
      height += box.height;
      widest = Math.max(widest, box.width);
      return box;
    });
    return { boxes, height, widest };
  });
  const scale = computed(() => desktopZoom() ?? clamp(
    (viewport().width - DESKTOP_GUTTER * 2) / (metrics().boxes[0]?.width ?? LETTER_PAGE.width), DESKTOP_MIN_ZOOM, 1.5,
  ));
  const layout = computed(() => {
    const view = viewport();
    const { boxes, height, widest } = metrics();
    const zoom = scale();
    const last = boxes[boxes.length - 1];
    return {
      view, zoom,
      width: Math.max(view.width, widest * zoom + DESKTOP_GUTTER * 2),
      // Leave room to reach the last page's jump position even if that page is short.
      height: last ? Math.max(PAGE_TOP + height * zoom + boxes.length * PAGE_GAP + PAGE_BOTTOM,
        boxes.length > 1 ? pageTop(last, boxes.length - 1, zoom) - PAGE_JUMP_INSET + view.height : view.height) : view.height,
    };
  });
  const page = computed(() => props.desktop
    ? jump()?.page ?? pageAt(metrics().boxes, scale(), scrollY() + viewport().height * READING_MARK) + 1 : mobilePage());
  const windowStart = computed(() => pageAt(metrics().boxes, scale(), scrollY() - PAGE_LOOKAHEAD));
  const windowEnd = computed(() => pageAt(metrics().boxes, scale(), scrollY() + viewport().height + PAGE_LOOKAHEAD));
  const mountedPages = computed(() => total() && viewport().height
    ? Array.from({ length: windowEnd() - windowStart() + 1 }, (_, index) => windowStart() + index + 1) : []);
  const visibleImage = computed(() => images().get(mobilePage())?.image);
  const desktopRasterScale = signal(0);
  const rasterWidth = (width: number) => Math.min(MAX_RASTER_WIDTH, Math.ceil(width * Math.min(pixelRatio(), 2) / 256) * 256);
  let wantedPages: RasterRequest[] = [];
  let wantedThumbs: RasterRequest[] = [];
  let readyAt = 0;
  let rendering: RasterRequest | undefined;
  let workTimer: number | undefined;
  let pageRequestId = 0;
  let mobileScroll: ScrollRef | undefined;
  let pageScroll: ScrollRef | undefined;
  let horizontalScroll: ScrollRef | undefined;
  let rail: ListRef | undefined;
  let scrollX = 0;

  cleanup(() => {
    controller.abort();
    clearTimeout(workTimer);
    reader.close();
    for (const cache of [images(), thumbnails()]) {
      for (const { image } of cache.values()) if (image) URL.revokeObjectURL(image.src);
    }
  });

  void readPdfMedia(props.url, PdfReader.maxBytes(), controller.signal).catch((reason: unknown) => {
    if (!controller.signal.aborted && !isAbortError(reason)) {
      error.set(reason instanceof Error ? reason.message : t("files.loadError"));
    }
    return null;
  }).then(async (bytes) => {
    if (bytes && !controller.signal.aborted) {
      const count = await reader.open(bytes);
      if (!controller.signal.aborted) total.set(count);
    }
  }).catch((reason) => {
    if (controller.signal.aborted) return;
    logFailure("Opening a PDF")(reason);
    error.set(t("error.pdfInvalid"));
  });

  // A single raster in flight, with the reading area taking priority over the rail.
  const isWanted = (request: RasterRequest) => (request.thumbnail ? wantedThumbs : wantedPages)
    .some(({ page, width }) => request.page === page && request.width === width);
  const render = async (request: RasterRequest) => {
    rendering = request;
    const id = ++pageRequestId;
    reader.selectPageRequest(id);
    const stillWanted = () => !controller.signal.aborted && id === pageRequestId && isWanted(request);
    const cache = request.thumbnail ? thumbnails : images;
    let image: PageImage | null = null;
    try {
      const result = await reader.renderPage(id, request.page, request.width);
      if (!stillWanted()) return;
      const src = URL.createObjectURL(new Blob([result.bytes], { type: "image/png" }));
      image = { src, ratio: result.aspectRatio };
    } catch (reason) {
      if (!stillWanted()) return;
      logFailure("Rendering a PDF page")(reason);
      if (!props.desktop && !request.thumbnail) error.set(t("error.pdfInvalid"));
    } finally {
      if (stillWanted()) {
        const previous = cache().get(request.page)?.image;
        if (previous && image) URL.revokeObjectURL(previous.src);
        cache.update((entries) => new Map(entries).set(request.page, { width: request.width, image: image ?? previous ?? null }));
      }
      rendering = undefined;
      scheduleWork();
    }
  };
  function nextRequest() {
    return wantedPages.find(({ page, width }) => images().get(page)?.width !== width)
      ?? wantedThumbs.find(({ page, width }) => thumbnails().get(page)?.width !== width);
  }
  function scheduleWork() {
    if (rendering || workTimer !== undefined || controller.signal.aborted || error()) return;
    if (!nextRequest()) return;
    // The Web reader may rasterize synchronously. Yield to input and painting between jobs.
    workTimer = setTimeout(() => {
      workTimer = undefined;
      const request = nextRequest();
      if (request && performance.now() >= readyAt && !error()) void render(request);
      else scheduleWork();
    }, Math.max(16, readyAt - performance.now()));
  }
  function updateRequests(cache: typeof images, requests: readonly RasterRequest[]) {
    if (rendering && !isWanted(rendering)) reader.selectPageRequest(++pageRequestId);
    const entries = new Map(cache());
    for (const [number, { image }] of entries) {
      if (requests.some(({ page }) => number === page)) continue;
      if (image) URL.revokeObjectURL(image.src);
      entries.delete(number);
    }
    if (entries.size !== cache().size) cache.set(entries);
    scheduleWork();
  }
  effect(() => {
    if (!props.desktop || !total() || !viewport().width) return;
    const zoom = scale();
    if (!untracked(desktopRasterScale)) {
      desktopRasterScale.set(zoom);
      return;
    }
    // Keep the previous rasters visible while zoom or fullscreen settles.
    const timer = setTimeout(() => desktopRasterScale.set(zoom), 140);
    cleanup(() => clearTimeout(timer));
  });
  effect(() => {
    if (!total() || error()) return;
    let requests: RasterRequest[];
    if (props.desktop) {
      const zoom = desktopRasterScale();
      const active = page();
      requests = zoom ? [...mountedPages()].sort((left, right) => Math.abs(left - active) - Math.abs(right - active))
        .slice(0, PAGE_LIMIT).map((page) => ({ page, width: rasterWidth(metrics().boxes[page - 1].width * zoom) })) : [];
    } else {
      const width = rasterWidth(fittedWidth() * zoom());
      requests = width ? [{ page: mobilePage(), width }] : [];
    }
    untracked(() => {
      wantedPages = requests;
      readyAt = props.desktop ? 0 : performance.now() + 90;
      updateRequests(images, requests);
    });
  });
  effect(() => {
    const visible = showRail() && !error() ? visibleThumbnails() : [];
    const first = visible[0];
    const last = visible[visible.length - 1];
    const count = total();
    const width = Math.round(THUMB_WIDTH * Math.min(pixelRatio(), 2));
    const requests = first === undefined ? [] : [...new Set([...visible, first - 1, last + 1])]
      .filter((number) => number > 0 && number <= count).slice(0, THUMB_LIMIT).map((page) => ({ page, width, thumbnail: true }));
    untracked(() => {
      wantedThumbs = requests;
      updateRequests(thumbnails, requests);
    });
  });

  const reportPageScroll = (offset: number) => {
    const y = Math.max(0, offset);
    batch(() => {
      const destination = jump();
      if (destination && Math.abs(y - destination.offset) > 1) jump.set(null);
      scrollY.set(y);
    });
  };
  let previousLayout: ReturnType<typeof layout> | undefined;
  effect(() => {
    if (!props.desktop || !total()) return;
    const next = layout();
    if (!next.view.width || !next.view.height) return;
    const before = previousLayout;
    previousLayout = next;
    untracked(() => {
      const y = scrollY();
      if (before && y > 0) {
        const target = before.zoom === next.zoom ? y : y * next.height / before.height;
        const offset = clamp(target, 0, next.height - next.view.height);
        if (Math.abs(offset - y) > 0.5) {
          reportPageScroll(offset);
          pageScroll?.scrollTo({ y: offset, animated: false });
        }
      }
      const oldCenter = before ? (before.width - before.view.width) / 2 : 0;
      const delta = before ? (scrollX - oldCenter) * next.zoom / before.zoom : 0;
      const overflow = next.width - next.view.width;
      const x = clamp(overflow / 2 + delta, 0, overflow);
      if (Math.abs(x - scrollX) > 0.5) {
        scrollX = x;
        horizontalScroll?.scrollTo({ x, animated: false });
      }
    });
  });
  effect(() => {
    if (!showRail() || error()) return;
    const active = page();
    untracked(() => {
      const visible = visibleThumbnails();
      if (visible.length && !visible.includes(active)) {
        rail?.scrollToIndex({ index: active - 1, viewPosition: active < visible[0] ? 0 : 1, animated: false });
      }
    });
  });

  const zoomTo = (value: number) => {
    const scale = clamp(value, 1, MAX_ZOOM);
    mobileScroll?.zoomTo({ scale, animated: false });
    zoom.set(scale);
  };
  const animatePageJump = async (offset: number) => {
    const scroll = pageScroll;
    if (platform.os === "web") {
      try {
        if (await host.call("ochi.scrollPdf", { y: offset }) === true) return;
      } catch (reason) {
        // The browser host is optional when the app runs headlessly.
        logFailure("Scrolling the PDF")(reason);
      }
    }
    if (pageScroll === scroll) scroll?.scrollTo({ y: offset, animated: true });
  };
  const goTo = (next: number) => {
    if (next < 1 || next > total()) return;
    if (props.desktop) {
      const { height, view } = layout();
      const offset = clamp(pageTop(metrics().boxes[next - 1], next - 1, scale()) - PAGE_JUMP_INSET, 0, height - view.height);
      if (!reduceMotion() && !preferences().ui.reduced_motion) {
        jump.set(null);
        void animatePageJump(offset);
        return;
      }
      batch(() => {
        // A short target page can finish before the viewport's reading mark.
        jump.set({ page: next, offset });
        scrollY.set(offset);
      });
      pageScroll?.scrollTo({ y: offset, animated: false });
    } else if (next !== mobilePage()) {
      mobileScroll?.scrollTo({ x: 0, y: 0, animated: false });
      mobilePage.set(next);
    }
  };
  const number = (value: number) => new Intl.NumberFormat(activeLocale()).format(value);
  const position = () => t("files.pdfPosition", { current: number(page()), total: number(total()) });
  const positionLabel = () => t("files.pagePosition", { page: number(page()), total: number(total()) });
  const pageLabel = (value: number) => t("files.pageThumb", { n: number(value) });
  const zoomDesktopTo = (value: number) => desktopZoom.set(clamp(value, DESKTOP_MIN_ZOOM, DESKTOP_MAX_ZOOM));
  const thumbnailFontSize = () => lookMetrics().fontSize.xs * 5 / 6;
  const zoomFontSize = () => lookMetrics().fontSize.sm;
  const zoomButtonSize = () => ({ width: 26 * lookMetrics().density, height: 26 * lookMetrics().density });
  const loading = () => (
    <View class="absolute inset-0 bg-sunken p-5 gap-2" accessibilityLabel={t("process.status.loading")}>
      <SkeletonRow lines={5} />
      <SkeletonRow lines={4} />
    </View>
  );

  return (
    <View class="flex-1 min-h-0">
      <If when={error()}>
        <EmptyState icon="file-text" title={t("files.previewError")} description={error()}
          action={<Button label={t("common.retry")} onPress={props.onRetry} />} />
      </If>
      <If when={!error() && props.desktop}>
        <View class="flex-1 min-h-0 flex-row bg-sunken">
          <If when={showRail()}>
            <List
              each={pageNumbers()}
              keyExtractor={String}
              estimatedItemSize={164}
              initialScrollIndex={page() - 1}
              ref={(node) => { rail = node; }}
              class="w-[148px] shrink-0 border-r border-border bg-canvas"
              contentStyle={{ alignItems: "center", paddingVertical: 16, gap: 14 }}
              testID="pdf-thumbnails"
              accessibilityLabel={t("files.pages")}
              scrollbar={props.scrollbar}
              onViewableItemsChange={({ viewableItems }) => visibleThumbnails.set(viewableItems.map(({ item }) => item))}
            >
              {(item) => {
                const size = computed(() => metrics().boxes[item() - 1] ?? LETTER_PAGE);
                const height = () => clamp(Math.round(THUMB_WIDTH * size().height / size().width), 20, 214);
                const selected = () => item() === page();
                return (
                  <BaseButton class="items-center gap-1.5 shrink-0 group focus-visible:ring-2 focus-visible:ring-ring"
                    accessibilityLabel={pageLabel(item())} selected={selected()} onPress={() => goTo(item())}>
                    <View class="w-[92px] rounded-(--radius-xs) bg-white relative"
                      style={{ height: height(), boxShadow: selected() ? `0 0 0 2px ${token("primary")}` : `0 0 0 1px ${token("line-strong")}` }}>
                      <If when={thumbnails().get(item())?.image}>
                        {(thumb) => <Image testID="pdf-thumbnail" src={thumb().src} fadeDuration={0} class="absolute inset-0 w-full h-full object-contain" />}
                      </If>
                    </View>
                    <Text class={selected() ? "font-semibold text-foreground" : "text-muted-foreground"}
                      style={{ fontSize: thumbnailFontSize(), lineHeight: thumbnailFontSize() * 1.5 }}>
                      {number(item())}
                    </Text>
                  </BaseButton>
                );
              }}
            </List>
          </If>
          <View class="flex-1 min-w-0 min-h-0 relative" onLayout={({ bounds: { size } }) => {
            if (size.width !== viewport().width || size.height !== viewport().height) viewport.set(size);
          }}>
            <Scroll horizontal ref={(node) => { horizontalScroll = node; }} class="flex-1" scrollbar={props.scrollbar}
              onScroll={({ offset }) => { scrollX = offset.x; }}>
              <Scroll ref={(node) => { pageScroll = node; }} focusable scrollbar={props.scrollbar}
                testID="pdf-pages" accessibilityLabel={t("files.pages")} onScroll={({ offset }) => reportPageScroll(offset.y)}
                style={{ width: layout().width, height: viewport().height }}>
                <View class="relative shrink-0" style={{ width: layout().width, height: layout().height }}>
                  <Each of={mountedPages()}>
                    {(item) => {
                      const box = computed(() => metrics().boxes[item() - 1]);
                      const cached = computed(() => images().get(item()));
                      return (
                        <View class="absolute rounded-[2px] bg-white" style={{
                          top: pageTop(box(), item() - 1, scale()), left: (layout().width - box().width * scale()) / 2,
                          width: box().width * scale(), height: box().height * scale(),
                          boxShadow: `0 0 0 1px ${token("border")}, 0 2px 4px #00000014, 0 14px 36px -10px #0000003d`,
                        }}>
                          <If when={cached()?.image}>
                            {(value) => <Image testID="pdf-page" src={value().src} accessible accessibilityLabel={pageLabel(item())} fadeDuration={0} class="absolute inset-0 w-full h-full object-contain" />}
                          </If>
                          <If when={cached()?.image === null}>
                            <Text class="p-4 text-sm text-black">{t("error.pdfInvalid")}</Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>
            </Scroll>
            <If when={!total()}>{loading()}</If>
            <If when={total() > 0}>
              <View class="absolute bottom-4 h-9 flex-row items-center gap-0.5 px-[5px] rounded-full bg-raised/[0.86]"
                style={{ alignSelf: "center", left: viewport().width >= 540 ? "50%" : undefined, backdropFilter: "blur(12px) saturate(1.4)",
                  boxShadow: `0 0 0 1px ${token("line-strong")}, 0 4px 16px #0000000a` }}>
                <IconButton icon="zoom-out" size="sm" style={zoomButtonSize()} accessibilityLabel={t("files.viewer.zoomOut")} disabled={scale() <= DESKTOP_MIN_ZOOM} onPress={() => zoomDesktopTo(scale() / 1.2)} />
                <Text class="min-w-[44px] text-center font-medium text-foreground" style={{ fontSize: zoomFontSize(), lineHeight: zoomFontSize() * 1.5 }}>{new Intl.NumberFormat(activeLocale(), { style: "percent" }).format(scale())}</Text>
                <IconButton icon="zoom-in" size="sm" style={zoomButtonSize()} accessibilityLabel={t("files.viewer.zoomIn")} disabled={scale() >= DESKTOP_MAX_ZOOM} onPress={() => zoomDesktopTo(scale() * 1.2)} />
                <BaseButton class="h-[26px] justify-center rounded-full px-2.5 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                  accessibilityLabel={t("files.pdfFit")} onPress={() => desktopZoom.set(null)}>
                  <Text class="font-medium text-ink-2" style={{ fontSize: zoomFontSize(), lineHeight: zoomFontSize() * 1.5 }}>{t("files.pdfFit")}</Text>
                </BaseButton>
                <View class="w-px h-4 mx-1.5 bg-line-strong" />
                <Text class="px-2 font-medium text-ink-2" style={{ fontSize: zoomFontSize(), lineHeight: zoomFontSize() * 1.5 }} accessibilityLiveRegion="polite" accessibilityLabel={positionLabel()}>{position()}</Text>
              </View>
            </If>
          </View>
        </View>
      </If>
      <If when={!error() && !props.desktop}>
        <View class="flex-1 min-h-0 relative" onLayout={({ bounds }) => {
          fittedWidth.set(Math.max(0, Math.floor(bounds.size.width - PAGE_GUTTER * 2)));
        }}>
          <Scroll
            ref={(node) => { mobileScroll = node; }}
            class="flex-1"
            contentClass="items-center py-3"
            maximumZoomScale={supportsZoom ? MAX_ZOOM : 1}
            centerContent
            bouncesZoom={false}
            onScroll={({ zoomScale }) => zoom.set(zoomScale)}
          >
            <If when={visibleImage()}>
              <Image
                accessible
                accessibilityLabel={pageLabel(page())}
                src={visibleImage()?.src}
                fadeDuration={0}
                class="object-contain"
                style={{ width: fittedWidth(), height: fittedWidth() / (visibleImage()?.ratio ?? 1) }}
              />
            </If>
          </Scroll>
          <If when={!visibleImage()}>{loading()}</If>
        </View>
        <If when={total() > 0}>
          <View class="flex-row flex-wrap items-center justify-center gap-x-2 px-2 border-t border-border bg-raised">
            <View class="flex-row items-center gap-1">
              <IconButton icon="chevron-left" style={CONTROL_SIZE} accessibilityLabel={t("files.pdfPreviousPage")} disabled={page() === 1} onPress={() => goTo(page() - 1)} />
              <Text class="text-xs font-mono text-muted-foreground" accessibilityLiveRegion="polite" accessibilityLabel={positionLabel()}>
                {position()}
              </Text>
              <IconButton icon="chevron-right" style={CONTROL_SIZE} accessibilityLabel={t("files.pdfNextPage")} disabled={page() === total()} onPress={() => goTo(page() + 1)} />
            </View>
            <If when={supportsZoom}>
              <View class="flex-row items-center gap-1">
                <IconButton icon="zoom-out" style={CONTROL_SIZE} accessibilityLabel={t("files.viewer.zoomOut")} disabled={zoom() <= 1} onPress={() => zoomTo(zoom() / 1.25)} />
                <IconButton icon="zoom-in" style={CONTROL_SIZE} accessibilityLabel={t("files.viewer.zoomIn")} disabled={zoom() >= MAX_ZOOM} onPress={() => zoomTo(zoom() * 1.25)} />
                <Button variant="ghost" style={{ height: CONTROL_SIZE.height }} label={t("files.pdfFit")} disabled={zoom() <= 1} onPress={() => zoomTo(1)} />
              </View>
            </If>
          </View>
        </If>
      </If>
    </View>
  );
}
