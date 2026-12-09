import {
  Clipboard,
  Keyboard,
  Scroll,
  Text,
  View,
  WebView,
  cleanup,
  computed,
  effect,
  reduceMotion,
  safeAreaInsets,
  signal,
  windowSize,
  type JSX,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { Button as PressTarget, DataTable, Dialog, Editor, type DataTableColumn, type DataTableHeaderCell, type DataTableSort, type ScrollbarTheme } from "nsh/base";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { isNativeMobile } from "../lib/displayPreferences";
import { activeLocale, activeLook, lookMetrics, preferences, sessionUser, transport } from "../lib/state";
import { logFailure } from "../lib/log";
import { legacyPalette } from "../theme/looks";
import { Icon } from "./Icon";
import { MEDIA_ORIENTATIONS } from "./MediaGallery";
import {
  canExportMedia,
  canShareMedia,
  exportMedia,
  isAbortError,
  MediaImage,
  readMedia,
  TEXT_PREVIEW_LIMIT,
} from "./MediaSource";
import { MarkdownView } from "./MarkdownView";
import { OchiMenu } from "./Overlays";
import { PdfPreview } from "./PdfPreview";
import { Button, EmptyState, IconButton, SkeletonRow } from "./primitives";

export { ImageGallery, PhotoGrid } from "./MediaGallery";
export type { ImageGalleryProps, MediaPhoto, PhotoGridProps } from "./MediaGallery";

export interface DocumentArtifact {
  id: string;
  name: string;
  mime_type: string;
  kind?: string;
  type_label?: string;
  size_label?: string;
  url: string;
  version?: number;
  content?: string;
}

// ── CodeViewer (read-only nsh/base Editor) ───────────────────────────────────

export interface CodeViewerProps {
  code: string;
  filename?: string;
  language?: string;
  lineNumbers?: boolean;
  softWrap?: boolean;
  embedded?: boolean;
  class?: string;
  style?: ViewStyle;
}

export function CodeViewer(props: CodeViewerProps) {
  const detectedLanguage = () =>
    props.language || (props.filename && fileInfo(props.filename, "").language) || "text";

  return (
    <View
      class={`flex-1 rounded-(--radius-panel) bg-code-bg border border-border overflow-hidden ${props.class ?? ""}`}
      style={props.style}
    >
      <Editor
        value={props.code}
        language={detectedLanguage()}
        readOnly
        lineNumbers={props.lineNumbers ?? true}
        softWrap={props.softWrap ?? false}
        activeLine={false}
        scrollBeyondLastLine={props.embedded ? false : undefined}
        class="flex-1"
      />
    </View>
  );
}

// ── CsvViewer (nsh/base DataTable powered by Rust RFC 4180 parser) ───────────

export interface CsvViewerProps {
  csv: string;
  delimiter?: string;
  class?: string;
  style?: ViewStyle;
}

export function CsvViewer(props: CsvViewerProps) {
  const sort = signal<DataTableSort | null>(null);
  const parsed = computed(() => {
    const raw = props.delimiter
      ? OchiInfo.parseDelimited(props.csv, props.delimiter)
      : OchiInfo.parseCsv(props.csv);
    const matrix = JSON.parse(raw) as string[][];
    const [headers = [], ...rows] = matrix;
    const columns: DataTableColumn[] = headers.map((title, idx) => ({
      key: String(idx),
      title: title || String(idx + 1),
      width: 140,
      resizable: true,
    }));
    return { columns, rows };
  });
  const rows = computed(() => {
    const current = sort();
    const data = parsed().rows;
    if (!current?.key) return data;
    const index = Number(current.key);
    const numeric = data.every((row) => !row[index]?.trim() || Number.isFinite(Number(row[index])));
    // Some engines ship no Intl.Collator; localeCompare takes the same options.
    const locale = activeLocale();
    const compare: (a: string, b: string) => number = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
      ? new Intl.Collator(locale, { numeric: true }).compare
      : (a, b) => a.localeCompare(b, locale, { numeric: true });
    const direction = current.direction === "descending" ? -1 : 1;
    return [...data].sort((a, b) => {
      const left = a[index] ?? "";
      const right = b[index] ?? "";
      if (!left.trim() || !right.trim()) return Number(!left.trim()) - Number(!right.trim());
      return direction * (numeric ? Number(left) - Number(right) : compare(left, right));
    });
  });
  effect(() => { props.csv; props.delimiter; sort.set(null); });

  // The whole title is one press target (the table's own sort button is off, so
  // there is no second toggle): ascending → descending → unsorted.
  const nextSort = (key: string) => {
    const current = sort();
    if (current?.key !== key) sort.set({ key, direction: "ascending" });
    else sort.set(current.direction === "descending" ? null : { key, direction: "descending" });
  };
  const sortedLabel = computed(() => {
    const current = sort();
    if (!current) return "";
    const column = parsed().columns[Number(current.key)]?.title ?? "";
    return t(current.direction === "descending" ? "files.sortedDescending" : "files.sortedAscending", { column });
  });
  const renderHeader = (cell: DataTableHeaderCell) => (
    <PressTarget
      testID={`csv-sort:${cell.key}`}
      accessibilityLabel={cell.sort ? t(cell.sort === "descending" ? "files.sortedDescending" : "files.sortedAscending", { column: cell.title }) : t("files.sortBy", { name: cell.title })}
      selected={Boolean(cell.sort)}
      class="flex-1 flex-row items-center gap-1 h-full min-w-0 hover:bg-hover active:bg-active focus-visible:bg-hover"
      onPress={() => nextSort(cell.key)}
    >
      <Text class="flex-1 text-sm font-medium text-foreground truncate">{cell.title}</Text>
      <If when={cell.sort}>
        <Icon name={cell.sort === "descending" ? "arrow-down" : "arrow-up"} size={12} />
      </If>
    </PressTarget>
  );

  return (
    <View
      class={`flex-1 rounded-(--radius-panel) bg-raised border border-border overflow-hidden ${props.class ?? ""}`}
      style={props.style}
    >
      <DataTable
        columns={parsed().columns}
        data={rows()}
        sort={sort()}
        rowHeader
        stripe
        accessibilityLabel={t("files.rowsColumns", { rows: rows().length, columns: parsed().columns.length })}
        renderHeaderCell={renderHeader}
        rowHeight={32}
        class="flex-1"
        classes={{ headerCell: "border-r border-border", cell: "border-r border-border", rowHeader: "text-xs text-muted-foreground border-r border-border" }}
      />
      <View class="flex-row items-center gap-3 px-3 h-7 border-t border-border">
        <Text testID="csv-count" class="text-xs text-muted-foreground">{t("files.rowsColumns", { rows: rows().length, columns: parsed().columns.length })}</Text>
        <If when={sortedLabel()}>
          <Text testID="csv-sorted" class="text-xs text-muted-foreground truncate">{sortedLabel()}</Text>
        </If>
      </View>
    </View>
  );
}

export interface HtmlSandboxViewerProps {
  html: string;
  class?: string;
  style?: ViewStyle;
  desktop?: boolean;
  svg?: boolean;
  onError?: () => void;
}

export function HtmlSandboxViewer(props: HtmlSandboxViewerProps) {
  const html = computed(() => {
    const content = props.html;
    const viewport = props.desktop ? "width=1024" : "width=device-width,initial-scale=1";
    const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
    const header = `<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="${viewport}">`;
    if (props.svg) {
      return `<!doctype html>${header}<style>body{margin:0;text-align:center}img{max-width:100%;height:auto}</style><img alt="" src="data:image/svg+xml,${encodeURIComponent(content)}">`;
    }
    // Keep the doctype first and replace all source viewport declarations before applying ours.
    const clean = content.replace(/<meta\b(?=[^>]*(?:\bviewport\b|\brefresh\b))[^>]*>/gi, "");
    const doctype = /^\s*<!doctype[^>]*>/i.exec(clean)?.[0] ?? "";
    return `<!doctype html>${header}${clean.slice(doctype.length)}`;
  });
  return (
    <View class={`flex-1 overflow-hidden bg-raised ${props.class ?? ""}`} style={props.style}>
      <WebView
        html={html()}
        baseUrl="about:blank"
        incognito
        allowNavigation={[]}
        javaScriptEnabled={false}
        zoomable
        class="flex-1"
        onError={props.onError}
      />
    </View>
  );
}

export interface DocumentViewerProps {
  open: boolean;
  artifact: DocumentArtifact | null;
  versions?: readonly DocumentArtifact[];
  onSelectVersion?: (artifact: DocumentArtifact) => void;
  onDownload?: (artifact: DocumentArtifact) => void;
  onClose: () => void;
}

type ViewerKind = "image" | "html" | "svg" | "csv" | "markdown" | "code" | "pdf" | "binary";
const TEXT_KINDS = new Set<ViewerKind>(["html", "svg", "csv", "markdown", "code"]);
const FILE_ICONS = {
  code: "file-code", csv: "table", html: "file-code", svg: "file-code",
  markdown: "file-text", pdf: "file-text", image: "image", binary: "archive",
} as const;
const NATIVE_ACTION_SIZE = { width: 44, height: 44 };
const DOCUMENT_SCROLLBAR: ScrollbarTheme = {
  minThumbLength: 28,
  vertical: { class: "absolute inset-y-0 right-0 w-2 px-px", thumbClass: "rounded-full bg-foreground/20 hover:bg-foreground/35" },
  horizontal: { class: "absolute inset-x-0 bottom-0 h-2 py-px", thumbClass: "rounded-full bg-foreground/20 hover:bg-foreground/35" },
};
const FLUSH_VIEWER = { borderWidth: 0, borderRadius: 0 };

export function fileInfo(name: string, mimeType: string) {
  return JSON.parse(OchiInfo.classifyFile(name, mimeType)) as {
    kind: ViewerKind | "text";
    type_label: string;
    language: string | null;
    extension: string;
  };
}

function classify(artifact: DocumentArtifact) {
  const info = fileInfo(artifact.name, artifact.mime_type);
  const detected = artifact.kind || info.kind;
  const kind = (detected === "text" ? "code" : detected) as ViewerKind;
  return { ...info, kind, type_label: artifact.type_label || info.type_label };
}

export function DocumentViewer(props: DocumentViewerProps) {
  return (
    <If when={props.open && props.artifact}>
      <DocumentSession {...props} />
    </If>
  );
}

function DocumentSession(props: DocumentViewerProps) {
  const opener = props.artifact!;
  const selected = signal<DocumentArtifact | null>(null);
  const versionMenu = signal(false);
  const revisions = computed(() => {
    const files = new Map<string, DocumentArtifact>();
    for (const item of props.versions ?? []) {
      if (item.name === opener.name) files.set(item.id, item);
    }
    if (!files.has(opener.id)) files.set(opener.id, opener);
    return [...files.values()].reverse().sort((a, b) => (b.version ?? 0) - (a.version ?? 0));
  });
  const artifact = () => {
    const active = selected() ?? opener;
    const latest = props.artifact;
    return latest?.id === active.id && (latest.url === active.url || latest.url.startsWith("blob:")) ? latest : active;
  };
  const versionOf = (item: DocumentArtifact) => item.version || (revisions().length - revisions().findIndex((revision) => revision.id === item.id));
  const versionLabel = (item: DocumentArtifact) => `v${versionOf(item)}`;
  const select = (item: DocumentArtifact) => {
    versionMenu.set(false);
    if (item.id === artifact().id) return;
    selected.set(item);
    props.onSelectVersion?.(item);
  };
  const info = computed(() => classify(artifact()));
  const source = signal<string | undefined>(undefined);
  const previewError = signal("");
  const downloadError = signal("");
  const sharing = signal(false);
  const retry = signal(0);
  const mode = signal<"preview" | "source">("preview");
  const wrap = signal(false);
  const desktop = signal(false);
  const fullscreen = signal(false);
  const copied = signal(false);
  let copyTimer: number | undefined;
  let shareController: AbortController | undefined;
  let toolbarShareAnchor: ViewRef | undefined;
  let fallbackShareAnchor: ViewRef | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    shareController?.abort();
    clearTimeout(copyTimer);
  });
  Keyboard.dismiss();

  effect(() => {
    sessionUser()?.id;
    transport.effectiveOrigin;
    artifact().id;
    artifact().url;
    artifact().version;
    shareController?.abort();
    mode.set("preview");
    wrap.set(false);
    desktop.set(false);
    copied.set(false);
    downloadError.set("");
    clearTimeout(copyTimer);
  });
  effect(() => {
    const active = artifact();
    const type = info().kind;
    retry();
    sessionUser()?.id;
    transport.effectiveOrigin;
    source.set(undefined);
    previewError.set("");
    if (TEXT_KINDS.has(type)) {
      if (typeof active.content === "string") {
        if (active.content.length > TEXT_PREVIEW_LIMIT) previewError.set(t("error.previewTooLarge"));
        else source.set(active.content);
        return;
      }
      const controller = new AbortController();
      cleanup(() => controller.abort());
      void readMedia(active.url, TEXT_PREVIEW_LIMIT, controller.signal)
        .then((blob) => blob.text())
        .then((text) => { if (!controller.signal.aborted) source.set(text); })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) previewError.set(reason instanceof Error ? reason.message : t("files.loadError"));
        });
    }
  });

  const download = async (anchor?: ViewRef) => {
    if (sharing() || !alive) return;
    const active = artifact();
    const useShare = !props.onDownload && canShareMedia(active.url);
    downloadError.set("");
    sharing.set(true);
    const controller = new AbortController();
    shareController = controller;
    try {
      if (props.onDownload) props.onDownload(active);
      else {
        await exportMedia({
          rawUrl: active.url,
          filename: active.name,
          mimeType: active.mime_type,
          signal: controller.signal,
          anchor: anchor ?? toolbarShareAnchor,
        });
      }
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason) && alive && active.id === artifact().id) {
        downloadError.set(
          reason instanceof Error && reason.message ? reason.message : t(useShare ? "error.share" : "error.download"),
        );
      }
    } finally {
      if (shareController === controller) shareController = undefined;
      if (alive) sharing.set(false);
    }
  };
  const copy = async () => {
    const value = source();
    if (value === undefined) return;
    const id = artifact().id;
    try {
      const result = await Clipboard.writeText(value);
      if (!alive || artifact().id !== id || result === "failed") return;
      copied.set(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied.set(false), 1600);
    } catch (reason) {
      // The clipboard may be unavailable on this host.
      logFailure("Copying the file")(reason);
    }
  };
  const kind = () => info().kind;
  const desktopPreview = () => !isNativeMobile && kind() !== "image";
  const compact = () => desktopPreview() && windowSize().width <= 720;
  const separateActions = () => !desktopPreview() || windowSize().width <= 480;
  const palette = () => legacyPalette(activeLook());
  const tile = () => palette().fileTiles[kind()] ?? palette().fileTiles.binary;
  const scaledFont = (size: "ui" | "xs") => lookMetrics().fontSize[size] * preferences().ui.font_scale_pct / 100;
  const popupStyle = (): ViewStyle => {
    if (!desktopPreview()) return { width: "100%", height: "100%" };
    const { width, height } = windowSize();
    const full = fullscreen();
    return {
      width: full || compact() ? width : Math.min(1080, width * 0.92),
      height: full ? height : compact() ? Math.max(1, height - 24) : height * 0.86,
      marginBottom: compact() && !full ? 0 : undefined,
      borderRadius: full ? 0 : lookMetrics().radius.xl,
      borderBottomLeftRadius: compact() ? 0 : undefined,
      borderBottomRightRadius: compact() ? 0 : undefined,
      boxShadow: full ? undefined : `0 0 0 1px ${palette().colors.lineStrong}, ${palette().shadow.modal}`,
      transitionProperty: "border-radius, box-shadow",
      transitionDuration: reduceMotion() || preferences().ui.reduced_motion ? 0 : lookMetrics().motion.slower,
    };
  };
  const pdf = computed(() => {
    if (kind() !== "pdf") return [];
    const { id, url, version } = artifact();
    const key = JSON.stringify([sessionUser()?.id, transport.effectiveOrigin, id, url, version, retry()]);
    return [{ key, url }];
  });
  const ready = () => source() !== undefined && !previewError();
  const hasModes = () => kind() === "html" || kind() === "svg" || kind() === "markdown" || kind() === "csv";
  const showCode = () => kind() === "code" || mode() === "source";
  const showWeb = () => (kind() === "html" || kind() === "svg") && mode() === "preview";
  const useNativeShare = () => !props.onDownload && canShareMedia(artifact().url);
  const exportable = () => Boolean(props.onDownload) || canExportMedia(artifact().url);
  const lineCount = computed(() => {
    const text = source();
    if (!desktopPreview() || text === undefined) return "";
    let count = 1;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === "\n" || (char === "\r" && text[index + 1] !== "\n")) count += 1;
    }
    return t(count === 1 ? "files.lineCount.one" : "files.lineCount.other", {
      count: new Intl.NumberFormat(activeLocale()).format(count),
    });
  });
  const metadata = () => [
    info().type_label, artifact().size_label, lineCount(),
    revisions().length === 1 && (artifact().version ?? 0) > 1 ? versionLabel(artifact()) : undefined,
  ].filter(Boolean).join(" · ");

  const modeControls = () => (
    <If when={hasModes()}>
      <View class={desktopPreview() ? "flex-row shrink-0 gap-px rounded-(--radius-panel) bg-sunken p-0.5" : "flex-row gap-1 rounded-(--radius-panel) bg-sunken p-1"}>
        <Button size={desktopPreview() ? "sm" : "md"} selected={mode() === "preview"} variant={mode() === "preview" ? "secondary" : "ghost"} label={t(kind() === "csv" ? "files.table" : "files.preview")} onPress={() => mode.set("preview")} />
        <Button size={desktopPreview() ? "sm" : "md"} selected={mode() === "source"} variant={mode() === "source" ? "secondary" : "ghost"} label={t("files.source")} onPress={() => mode.set("source")} />
      </View>
    </If>
  );
  const sourceActions = () => (
    <>
      <If when={showCode()}>
        <If when={desktopPreview()} else={<Button selected={wrap()} variant={wrap() ? "secondary" : "ghost"} label={t("files.wrapLines")} onPress={() => wrap.set(!wrap())} />}>
          <IconButton icon="reply" selected={wrap()} accessibilityLabel={t("files.wrapLines")} onPress={() => wrap.set(!wrap())} />
        </If>
      </If>
      <If when={showWeb()}>
        <IconButton icon="monitor" selected={desktop()} variant={desktop() ? "secondary" : "ghost"} accessibilityLabel={desktop() ? t("files.deviceWidth") : t("files.desktopWidth")} onPress={() => desktop.set(!desktop())} />
      </If>
      <IconButton icon={copied() ? "check" : "copy"} accessibilityLabel={copied() ? t("files.copied") : t("files.copy")} onPress={() => void copy()} />
    </>
  );

  return (
    <Dialog
      open
      presentation={desktopPreview() ? undefined : "fullScreen"}
      animation={reduceMotion() || desktopPreview() && preferences().ui.reduced_motion ? "none" : "fade"}
      style={popupStyle()}
      class={desktopPreview() ? "m-auto bg-raised overflow-hidden" : "bg-background"}
      backdropClass={desktopPreview() ? "bg-scrim" : undefined}
      backdropStyle={desktopPreview() ? { backdropFilter: "blur(4px)" } : undefined}
      backdropTestID={desktopPreview() ? "document-backdrop" : undefined}
      closeOnSwipe={!desktopPreview()}
      ios={{ supportedOrientations: [...MEDIA_ORIENTATIONS] }}
      android={{ statusBarTranslucent: true }}
      accessibilityLabel={artifact().name}
      onOpenChange={({ open }) => { if (!open) props.onClose(); }}
    >
      <DocumentSafeArea enabled={!desktopPreview()}>
        <View class={desktopPreview()
          ? "flex-row shrink-0 items-center gap-1 pl-3.5 pr-2.5 border-b border-border bg-raised"
          : "flex-row items-center gap-2 px-3 py-1.5 border-b border-border bg-raised"}
          style={desktopPreview() ? { height: 60 * lookMetrics().density } : undefined}>
          <If when={desktopPreview()} else={<IconButton icon="x" style={NATIVE_ACTION_SIZE} accessibilityLabel={t("files.close")} onPress={props.onClose} />}>
            <View class="w-9 h-9 mr-2 shrink-0 items-center justify-center rounded-(--radius-md) border"
              style={{ backgroundColor: tile().fill, borderColor: tile().border }}>
              <Icon name={FILE_ICONS[kind()] ?? FILE_ICONS.binary} size={18} strokeWidth={1.7} color={tile().ink} />
            </View>
          </If>
          <View class={desktopPreview() ? "flex-1 min-w-0" : "flex-1 min-w-0 gap-0.5"}>
            <Text class="text-sm font-medium text-foreground truncate"
              style={desktopPreview() ? { fontSize: scaledFont("ui"), lineHeight: scaledFont("ui") * 1.35, fontWeight: 550, numberOfLines: 1 } : undefined}>
              {artifact().name}
            </Text>
            <If when={!compact() && metadata()}>
              <Text class={`text-xs text-muted-foreground truncate ${desktopPreview() ? "" : "font-mono"}`}
                style={desktopPreview() ? { fontSize: scaledFont("xs"), lineHeight: scaledFont("xs") * 1.35, numberOfLines: 1 } : undefined}>
                {metadata()}
              </Text>
            </If>
          </View>
          <If when={revisions().length > 1}>
            <OchiMenu
              align="end"
              open={versionMenu()}
              onOpenChange={(open) => versionMenu.set(open)}
              trigger={<Button size={desktopPreview() ? "sm" : "md"} variant="outline" accessibilityLabel={t("files.versions")} label={versionLabel(artifact())} trailingIcon="chevron-down" />}
              entries={revisions().map((item, i) => ({
                label: [versionLabel(item), i === 0 ? t("files.latest") : "", item.size_label].filter(Boolean).join(" · "),
                checked: item.id === artifact().id,
                onSelect: () => select(item),
              }))}
            />
          </If>
          <If when={!separateActions() && ready()}>{modeControls()}{sourceActions()}</If>
          <If when={exportable()}>
            <View ref={(node) => { toolbarShareAnchor = node; }}>
              <IconButton
                icon={useNativeShare() ? "share" : "download"}
                disabled={sharing()}
                style={desktopPreview() ? undefined : NATIVE_ACTION_SIZE}
                accessibilityLabel={t(useNativeShare() ? "files.share" : "files.download")}
                onPress={() => void download(toolbarShareAnchor)}
              />
            </View>
          </If>
          <If when={desktopPreview()}>
            <IconButton icon={fullscreen() ? "minus" : "maximize"} selected={fullscreen()} accessibilityLabel={t(fullscreen() ? "common.exitFullscreen" : "common.fullscreen")} onPress={() => fullscreen.update((value) => !value)} />
            <IconButton icon="x" accessibilityLabel={t("files.close")} onPress={props.onClose} />
          </If>
        </View>
        <If when={ready() && separateActions()}>
          <View class="flex-row flex-wrap items-center gap-1.5 px-3 py-1 border-b border-border">
            {modeControls()}
            <View class="flex-1" />
            {sourceActions()}
          </View>
        </If>
        <If when={downloadError()}>
          <Text accessibilityLiveRegion="polite" class="px-3 py-2 text-xs text-destructive">{downloadError()}</Text>
        </If>
        <View class={`flex-1 min-h-0 ${desktopPreview() ? "bg-background" : "bg-sunken"}`}>
          <If when={previewError()}>
            <EmptyState icon="file-text" title={t("files.previewError")} description={previewError()}
              action={<Button label={t("common.retry")} onPress={() => retry.update((value) => value + 1)} />} />
          </If>
          <If when={!previewError() && TEXT_KINDS.has(kind()) && !ready()}>
            <View class="p-5 gap-2" accessibilityLabel={t("process.status.loading")}>
              <SkeletonRow lines={5} />
              <SkeletonRow lines={4} />
            </View>
          </If>
          <Each of={pdf()} key={(item) => item.key}>
            {(item) => <PdfPreview url={item().url} desktop={desktopPreview()} compact={compact()} scrollbar={DOCUMENT_SCROLLBAR} onRetry={() => retry.update((value) => value + 1)} />}
          </Each>
          <If when={ready() && showCode()}>
            <CodeViewer code={source() ?? ""} filename={artifact().name} language={info().language ?? undefined} softWrap={wrap()} embedded={desktopPreview()} style={desktopPreview() ? FLUSH_VIEWER : undefined} />
          </If>
          <If when={ready() && showWeb()}>
            <HtmlSandboxViewer html={source() ?? ""} desktop={desktop()} svg={kind() === "svg"} onError={() => previewError.set(t("files.previewError"))} />
          </If>
          <If when={ready() && mode() === "preview" && kind() === "csv"}>
            <CsvViewer csv={source() ?? ""} delimiter={info().extension === "tsv" ? "\t" : ","} style={desktopPreview() ? FLUSH_VIEWER : undefined} />
          </If>
          <If when={ready() && mode() === "preview" && kind() === "markdown"}>
            <Scroll class="flex-1" scrollbar={desktopPreview() ? DOCUMENT_SCROLLBAR : undefined} focusable={desktopPreview()}
              contentClass={desktopPreview() ? "items-center" : "p-5"}>
              <If when={desktopPreview()} else={<MarkdownView markdown={source() ?? ""} />}>
                <View style={{ width: "100%", maxWidth: 760, paddingTop: compact() ? 24 : 40, paddingBottom: compact() ? 56 : 72, paddingHorizontal: compact() ? 18 : 32 }}>
                  <MarkdownView markdown={source() ?? ""} />
                </View>
              </If>
            </Scroll>
          </If>
          <If when={kind() === "image"}>
            <Scroll class="flex-1" contentClass="grow" minimumZoomScale={1} maximumZoomScale={4} centerContent>
              <View class="flex-1 relative"><MediaImage url={artifact().url} fit="contain" /></View>
            </Scroll>
          </If>
          <If when={kind() !== "image" && kind() !== "pdf" && !TEXT_KINDS.has(kind())}>
            <EmptyState
              icon="file"
              title={artifact().name}
              description={t("files.previewUnavailable")}
              action={exportable() ? (
                <View ref={(node) => { fallbackShareAnchor = node; }}>
                  <Button
                    icon={useNativeShare() ? "share" : "download"}
                    loading={sharing()}
                    label={t(useNativeShare() ? "files.share" : "files.download")}
                    onPress={() => void download(fallbackShareAnchor)}
                  />
                </View>
              ) : undefined}
            />
          </If>
        </View>
      </DocumentSafeArea>
    </Dialog>
  );
}

function DocumentSafeArea(props: { enabled: boolean; children?: JSX.Element }) {
  const safe = safeAreaInsets();
  return (
    <View testID="document-panel" class="flex-1 min-h-0 bg-background" style={props.enabled ? { paddingTop: safe().top, paddingBottom: safe().bottom, paddingLeft: safe().left, paddingRight: safe().right } : undefined}>
      {props.children}
    </View>
  );
}
