import { errorForDisplay, localizedError, errorText, type DisplayError } from "../lib/errors";
import { formatDate, t, useI18n } from "../lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type ViewInstance } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as FileSystem from "expo-file-system/legacy";
import { StatusBar } from "expo-status-bar";
import { ArrowDown, ArrowUp, Check, ChevronDown, Copy, FileText, Monitor, Share2, Smartphone, WrapText, X } from "lucide-react-native";
import Pdf from "react-native-pdf";
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import {
  MAX_HIGHLIGHT_CHARS, MAX_LINES, clipText, fileExtension, fileKind, fileTypeLabel, nextSort, numericColumns, parseDelimited, sizeText, sortRows, splitLines,
  type SortState,
} from "../../../shared/files";
import { flavorOf, highlightLines, type Token } from "../../../shared/highlight";
import { fileURL, getAPIBaseURL } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import type { ResolvedTheme } from "../lib/theme";
import type { Artifact } from "../lib/types";
import { useApp, useTheme } from "../providers/AppProvider";
import { AnchoredMenu, type AnchorRect } from "../ui/AnchoredMenu";
import { IconButton } from "../ui/IconButton";
import { modalOrientations } from "../ui/overlayGeometry";
import { AppText, Button, ErrorNotice } from "./ScreenChrome";
import { Markdown } from "./Markdown";
import { Skeleton } from "./ZoomImage";
import { downloadArtifact, fileType, shareArtifact, type LocalArtifact } from "./artifactFiles";

const textPreviewLimit = 4 * 1024 * 1024;
/** Geist Mono's advance is 0.6em, which makes line and column widths computable without measuring text. */
const MONO_ADVANCE = 0.6;
const DESKTOP_VIEWPORT = "width=1024";
const DEVICE_VIEWPORT = "width=device-width, initial-scale=1";

export function openDocumentLink(value: string) {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password)
      void Linking.openURL(url.href).catch(() => undefined);
  } catch { /* PDF links can also be internal document destinations. */ }
}

/** Overrides the artifact's own viewport before and after it parses, so the width toggle always wins. */
const viewportScript = (content: string) =>
  `(function(){function apply(){var m=document.querySelector('meta[name=viewport]');if(!m){m=document.createElement('meta');m.setAttribute('name','viewport');(document.head||document.documentElement).appendChild(m);}m.setAttribute('content','${content}');}apply();document.addEventListener('DOMContentLoaded',apply);})();true;`;

export function DocumentViewer({ file, versions, onClose }: { file: Artifact; versions?: Artifact[]; onClose: () => void }) {
  const { user } = useApp();
  const [pickedId, setPickedId] = useState<string>();
  const active = (pickedId && versions?.find((item) => item.id === pickedId)) || file;
  // Changing account, backend, artifact or version must not reuse another preview's bytes/state.
  const identity = JSON.stringify([getAPIBaseURL(), user?.id, active.id, fileURL(active), active.version, active.size]);
  return <DocumentPreview key={identity} file={active} versions={versions} onVersion={(next) => setPickedId(next.id)} onClose={onClose} />;
}

function DocumentPreview({ file, versions, onVersion, onClose }: { file: Artifact; versions?: Artifact[]; onVersion?: (file: Artifact) => void; onClose: () => void }) {
  useI18n();
  const { resolvedTheme: theme } = useTheme();
  const type = fileType(file);
  const kind = fileKind(file);
  const previewable = ["pdf", "html", "markdown", "code"].includes(type);
  const [source, setSource] = useState("");
  const [uri, setURI] = useState("");
  const [loading, setLoading] = useState(previewable);
  const [error, setError] = useState<DisplayError>("");
  const [shareError, setShareError] = useState<DisplayError>("");
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [sharing, setSharing] = useState(false);
  const [pages, setPages] = useState({ page: 1, total: 0 });
  const [wrap, setWrap] = useState(false);
  const [desktop, setDesktop] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const active = useRef(true);
  const shareDownload = useRef<AbortController | null>(null);
  const currentPreview = useRef({ uri, attempt });
  currentPreview.current = { uri, attempt };
  const isCurrentPreview = () => active.current && currentPreview.current.uri === uri && currentPreview.current.attempt === attempt;
  useEffect(() => {
    active.current = true;
    Keyboard.dismiss();
    return () => { active.current = false; shareDownload.current?.abort(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let local: LocalArtifact | undefined;
    setSource(""); setURI(""); setError(""); setPages({ page: 1, total: 0 }); setProgress(null);
    setLoading(previewable);
    if (previewable) void (async () => {
      try {
        if (type !== "pdf" && file.size > textPreviewLimit) throw localizedError("error.previewTooLarge");
        local = await downloadArtifact(file, controller.signal, type === "pdf" ? undefined : { maxBytes: textPreviewLimit });
        if (controller.signal.aborted) return;
        if (type === "pdf") {
          setURI(local.uri);
          return;
        }
        const info = await FileSystem.getInfoAsync(local.uri);
        if (!info.exists) throw localizedError("error.fileLoad");
        if (info.size > textPreviewLimit) throw localizedError("error.previewTooLarge");
        const text = await FileSystem.readAsStringAsync(local.uri);
        if (!controller.signal.aborted) { setSource(text); setURI(local.uri); setLoading(false); }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setError(errorForDisplay(reason, "error.fileLoad"));
          setLoading(false);
        }
      } finally {
        if (controller.signal.aborted) await local?.dispose().catch(() => undefined);
      }
    })();
    return () => {
      controller.abort();
      void local?.dispose().catch(() => undefined);
    };
  }, [file, type, attempt, previewable]);

  async function share() {
    if (sharing) return;
    setSharing(true); setShareError("");
    const controller = new AbortController();
    shareDownload.current = controller;
    try { await shareArtifact(file, uri || undefined, controller.signal); }
    catch (reason) { if (active.current) setShareError(errorForDisplay(reason, "error.download")); }
    finally {
      if (shareDownload.current === controller) shareDownload.current = null;
      if (active.current) setSharing(false);
    }
  }
  const table = type === "code" && kind === "csv";
  const hasModes = type === "html" || type === "markdown" || table;
  const ready = !loading && !error && previewable && type !== "pdf";
  const codeVisible = ready && (type === "code" ? !table || mode === "source" : mode === "source");
  const webVisible = ready && type === "html" && mode === "preview";
  const delimiter = fileExtension(file.name) === "tsv" ? "\t" : ",";
  const numbered = versions && versions.length > 1 ? versions.length - versions.findIndex((item) => item.id === file.id) : 0;
  const version = file.version || numbered;
  const meta = [pages.total ? t("file.pageCount", { page: pages.page, total: pages.total }) : "", fileTypeLabel(file), sizeText(file.size), version > 1 || (versions && versions.length > 1) ? `v${version}` : ""].filter(Boolean).join(" · ");
  const mono = { fontFamily: theme.fonts.monoRegular, fontSize: theme.scaledType.xs, color: theme.colors.muted };
  return (
    <Modal visible animationType="fade" presentationStyle="fullScreen" supportedOrientations={modalOrientations} onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent>
      <SafeAreaProvider style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
        <StatusBar style={theme.dark ? "light" : "dark"} />
        <SafeAreaView style={styles.root} accessibilityViewIsModal onAccessibilityEscape={onClose}>
          <View style={[styles.toolbar, { borderBottomColor: theme.colors.line }]}>
            <IconButton icon={X} label={t("file.close")} onPress={onClose} variant="glass" size={44} />
            <View style={styles.title}>
              <Text numberOfLines={1} style={{ fontFamily: theme.uiFonts.medium, fontSize: theme.scaledType.ui, color: theme.colors.ink }}>{file.name}</Text>
              <Text numberOfLines={1} style={mono}>{meta}</Text>
            </View>
            {versions && versions.length > 1 && onVersion && <VersionPill file={file} versions={versions} theme={theme} onSelect={onVersion} />}
            <IconButton icon={Share2} label={t("file.share")} disabled={sharing} onPress={() => void share()} variant="glass" size={44} />
          </View>
          {(hasModes || codeVisible || webVisible || ready) && (
            <View style={styles.tools}>
              {hasModes ? (
                <View accessibilityRole="radiogroup" style={[styles.segment, { backgroundColor: theme.colors.sunken, borderRadius: theme.radius.lg }]}>
                  {(["preview", "source"] as const).map((value) => {
                    const checked = mode === value;
                    return (
                      <Pressable
                        key={value}
                        accessibilityRole="radio"
                        accessibilityState={{ checked }}
                        onPress={() => { if (!checked) { void haptics.select(); setMode(value); } }}
                        style={[
                          styles.segmentItem,
                          { borderRadius: theme.radius.md, minHeight: theme.scaledControl.touch },
                          checked && {
                            backgroundColor: theme.colors.raised,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: theme.colors.line,
                            boxShadow: theme.shadow.card,
                          },
                        ]}
                      >
                        <Text style={{ fontFamily: checked ? theme.uiFonts.medium : theme.uiFonts.regular, fontSize: theme.scaledType.sm, color: checked ? theme.colors.ink : theme.colors.muted }}>
                          {value === "preview" ? t("file.preview") : t("file.source")}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : <View />}
              <View style={styles.actions}>
                {codeVisible && <IconButton icon={WrapText} label={t("file.wrapLines")} selected={wrap} variant={wrap ? "filled" : "plain"} size={40} iconSize={19} onPress={() => { void haptics.select(); setWrap(!wrap); }} />}
                {webVisible && <IconButton icon={desktop ? Smartphone : Monitor} label={desktop ? t("file.deviceWidth") : t("file.desktopWidth")} selected={desktop} variant={desktop ? "filled" : "plain"} size={40} iconSize={19} onPress={() => { void haptics.select(); setDesktop(!desktop); }} />}
                {ready && <CopyText text={source} />}
              </View>
            </View>
          )}
          <ErrorNotice error={shareError} />
          <View style={[styles.preview, { backgroundColor: theme.colors.sunken }]}>
            {Boolean(error) ? (
              <ScrollView contentContainerStyle={styles.empty}>
                <FileText size={40} color={theme.colors.muted} />
                <AppText accessibilityRole="alert" style={styles.centered}>{errorText(error)}</AppText>
                <Button onPress={() => setAttempt((value) => value + 1)}>{t("common.reload")}</Button>
              </ScrollView>
            ) : type === "pdf" && uri ? (
              <Pdf key={`${uri}:${attempt}`} source={{ uri, cache: false }} trustAllCerts={false} fitPolicy={0} maxScale={5} enableDoubleTapZoom enableTextSelection
                onLoadProgress={(percent) => { if (isCurrentPreview()) setProgress(percent); }}
                onLoadComplete={(total) => { if (isCurrentPreview()) { setPages({ page: 1, total }); setLoading(false); } }}
                onPageChanged={(page, total) => { if (isCurrentPreview()) setPages({ page, total }); }}
                onError={() => { if (isCurrentPreview()) { setError(localizedError("error.pdfInvalid")); setLoading(false); } }}
                onPressLink={openDocumentLink}
                renderActivityIndicator={() => <View />}
                style={[styles.root, { backgroundColor: theme.colors.sunken }]} />
            ) : loading ? null : webVisible ? (
              <WebView key={desktop ? "desktop" : "device"} incognito source={{ html: source, baseUrl: "about:blank" }}
                injectedJavaScriptBeforeContentLoaded={viewportScript(desktop ? DESKTOP_VIEWPORT : DEVICE_VIEWPORT)}
                startInLoadingState renderLoading={() => <LoadingBlock theme={theme} progress={null} />}
                onError={() => { if (isCurrentPreview()) setError(localizedError("error.preview")); }}
                originWhitelist={["*"]} javaScriptEnabled mixedContentMode="never" setSupportMultipleWindows={false}
                allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
                onShouldStartLoadWithRequest={(request) => {
                  if (request.url === "about:blank" || request.url.startsWith("data:")) return true;
                  if (request.isTopFrame) { openDocumentLink(request.url); return false; }
                  return /^https?:/.test(request.url);
                }}
                style={[styles.root, { backgroundColor: theme.colors.canvas }]} />
            ) : type === "markdown" && mode === "preview" ? (
              <ScrollView contentContainerStyle={styles.textPreview}><Markdown content={source} /></ScrollView>
            ) : table && mode === "preview" ? (
              <CsvTable source={source} delimiter={delimiter} theme={theme} />
            ) : type === "code" || mode === "source" ? (
              <CodeView source={source} name={file.name} wrap={wrap} theme={theme} />
            ) : (
              <ScrollView contentContainerStyle={styles.empty}>
                <FileText size={44} color={theme.colors.muted} />
                <AppText numberOfLines={2} style={styles.centered}>{file.name}</AppText>
                <AppText muted size={14}>{t("file.previewUnavailable")}</AppText>
                <Button busy={sharing} onPress={() => void share()}>{t("file.download")}</Button>
              </ScrollView>
            )}
            {loading && !error && <LoadingBlock theme={theme} progress={progress} />}
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  async function copy() {
    try {
      await Clipboard.setStringAsync(text);
      void haptics.success();
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch { void haptics.error(); }
  }
  return <IconButton icon={copied ? Check : Copy} label={copied ? t("file.copied") : t("file.copy")} size={40} iconSize={19} onPress={() => void copy()} />;
}

function VersionPill({ file, versions, theme, onSelect }: { file: Artifact; versions: Artifact[]; theme: ResolvedTheme; onSelect: (file: Artifact) => void }) {
  const view = useRef<ViewInstance>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [open, setOpen] = useState(false);
  const number = (item: Artifact) => item.version || versions.length - versions.findIndex((candidate) => candidate.id === item.id);
  const label = (item: Artifact) => `v${number(item)}${item.id === versions[0]?.id ? ` · ${t("file.latest")}` : ""}`;
  return (
    <>
      <Pressable
        ref={view}
        collapsable={false}
        accessibilityRole="button"
        accessibilityLabel={t("file.versions")}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          void haptics.select();
          view.current?.measureInWindow((x, y, width, height) => { setAnchor({ x, y, width, height }); setOpen(true); });
        }}
        style={[styles.pill, { borderColor: theme.colors.lineStrong, borderRadius: theme.radius.pill }]}
      >
        <Text numberOfLines={1} style={{ fontFamily: theme.fonts.monoMedium, fontSize: theme.scaledType.xs, color: theme.colors.ink }}>{label(file)}</Text>
        <ChevronDown size={13} color={theme.colors.muted} strokeWidth={1.8} />
      </Pressable>
      <AnchoredMenu
        visible={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        align="end"
        width={248}
        heading={t("file.versions")}
        items={versions.map((item) => ({
          key: item.id,
          title: label(item),
          subtitle: `${sizeText(item.size)} · ${formatDate(item.created_at, { dateStyle: "medium", timeStyle: "short" })}`,
          selected: item.id === file.id,
          onPress: () => { setOpen(false); if (item.id !== file.id) onSelect(item); },
        }))}
      />
    </>
  );
}

/** Determinate when the renderer reports progress, otherwise a segment that slides along the line; static under reduced motion. */
function ProgressBar({ progress, theme }: { progress: number | null; theme: ResolvedTheme }) {
  const reducedMotion = useReducedMotion();
  const sweep = useSharedValue(0);
  const value = useSharedValue(progress ?? 0);
  const indeterminate = progress === null;
  const { slower, base, easeInOut } = theme.motion;
  useEffect(() => {
    cancelAnimation(sweep);
    sweep.value = 0;
    if (!indeterminate || reducedMotion) return;
    sweep.value = withRepeat(withTiming(1, { duration: slower * 2, easing: Easing.bezier(easeInOut[0], easeInOut[1], easeInOut[2], easeInOut[3]) }), -1, false);
    return () => cancelAnimation(sweep);
  }, [indeterminate, reducedMotion, slower, easeInOut, sweep]);
  useEffect(() => {
    value.value = reducedMotion ? progress ?? 0 : withTiming(progress ?? 0, { duration: base });
  }, [progress, reducedMotion, base, value]);
  const fill = useAnimatedStyle(() => {
    if (!indeterminate) return { width: `${Math.max(0, Math.min(1, value.value)) * 100}%` };
    if (reducedMotion) return { width: "40%" };
    return { width: "35%", transform: [{ translateX: `${-100 + sweep.value * 400}%` }] };
  });
  return (
    <View accessibilityRole="progressbar" style={[styles.track, { backgroundColor: theme.colors.line, borderRadius: theme.radius.pill }]}>
      <Animated.View style={[styles.fill, { backgroundColor: theme.colors.accent, borderRadius: theme.radius.pill }, fill]} />
    </View>
  );
}

const skeletonWidths = [46, 82, 64, 90, 38, 70, 54];

function LoadingBlock({ theme, progress }: { theme: ResolvedTheme; progress: number | null }) {
  return (
    <View pointerEvents="none" style={[styles.loading, { backgroundColor: theme.colors.sunken }]}>
      <ProgressBar progress={progress} theme={theme} />
      <View style={styles.skeletons}>
        {skeletonWidths.map((width, index) => (
          <Skeleton key={index} style={{ width: `${width}%`, height: 10, borderRadius: theme.radius.sm }} />
        ))}
      </View>
    </View>
  );
}

function TruncationBanner({ message, theme }: { message: string; theme: ResolvedTheme }) {
  return (
    <View style={[styles.banner, { backgroundColor: theme.colors.warnSoft, borderColor: theme.colors.warnLine }]}>
      <Text style={{ fontFamily: theme.fonts.monoRegular, fontSize: theme.scaledType.xs, color: theme.colors.warnInk }}>{message}</Text>
    </View>
  );
}

function CodeRow({ number, text, tokens, gutter, wrap, lineHeight, fontSize, theme }: {
  number: number; text: string; tokens?: Token[]; gutter: number; wrap: boolean; lineHeight: number; fontSize: number; theme: ResolvedTheme;
}) {
  const syntax = theme.colors.syntax;
  const colors = { "tk-c": syntax.comment, "tk-s": syntax.string, "tk-k": syntax.keyword, "tk-n": syntax.number, "tk-f": syntax.fn, "tk-comma": theme.colors.subtle } as const;
  const base = { fontFamily: theme.fonts.monoRegular, fontSize, lineHeight };
  return (
    <View style={styles.codeRow}>
      <Text style={[base, styles.gutter, { width: gutter, color: theme.colors.subtle }]}>{number}</Text>
      <Text style={[base, wrap ? styles.codeWrap : styles.codeLine, { color: theme.colors.ink }]} numberOfLines={wrap ? undefined : 1}>
        {tokens ? tokens.map((token, index) => (token.cls ? <Text key={index} style={{ color: colors[token.cls] }}>{token.text}</Text> : token.text)) : text}
      </Text>
    </View>
  );
}

function CodeView({ source, name, wrap, theme }: { source: string; name: string; wrap: boolean; theme: ResolvedTheme }) {
  const window = useWindowDimensions();
  const fontSize = theme.scaledType.sm;
  const lineHeight = Math.round(fontSize * 1.55);
  const view = useMemo(() => {
    const clipped = clipText(source);
    const flavor = flavorOf(name);
    const all = splitLines(clipped.text);
    // Tabs have no reliable monospace advance; two spaces keep the width calculation exact.
    const lines = all.slice(0, MAX_LINES).map((line) => (flavor === "delimited" ? line : line.replace(/\t/g, "  ")));
    const joined = lines.join("\n");
    const tokens = joined.length <= MAX_HIGHLIGHT_CHARS ? highlightLines(joined, flavor) : undefined;
    const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
    return { lines, tokens, longest, truncated: clipped.truncated || all.length > MAX_LINES };
  }, [source, name]);
  const gutter = String(view.lines.length).length * fontSize * MONO_ADVANCE + 22;
  const contentWidth = Math.max(window.width, gutter + view.longest * fontSize * MONO_ADVANCE + 28);
  const list = (
    <FlatList
      data={view.lines}
      keyExtractor={(_line, index) => String(index)}
      initialNumToRender={32}
      maxToRenderPerBatch={48}
      windowSize={11}
      style={wrap ? undefined : { width: contentWidth }}
      contentContainerStyle={styles.codeContent}
      renderItem={({ item, index }) => (
        <CodeRow number={index + 1} text={item} tokens={view.tokens?.[index]} gutter={gutter} wrap={wrap} lineHeight={lineHeight} fontSize={fontSize} theme={theme} />
      )}
    />
  );
  return (
    <View style={styles.root}>
      {view.truncated && <TruncationBanner message={t("file.linesClipped", { count: MAX_LINES })} theme={theme} />}
      {wrap ? list : <ScrollView horizontal showsHorizontalScrollIndicator style={styles.root}>{list}</ScrollView>}
    </View>
  );
}

const MAX_CSV_COLUMNS = 64;
const MAX_CSV_CELLS = 100_000;

function CsvTable({ source, delimiter, theme }: { source: string; delimiter: string; theme: ResolvedTheme }) {
  const [sort, setSort] = useState<SortState>(null);
  const fontSize = theme.scaledType.sm;
  const data = useMemo(() => {
    const clipped = clipText(source);
    const parsed = parseDelimited(clipped.text, delimiter);
    const rawHeader = parsed[0] ?? [];
    const body = parsed.slice(1);
    const sampledWidth = body.slice(0, 500).reduce((max, row) => Math.max(max, row.length), Math.max(1, rawHeader.length));
    const columnsClipped = sampledWidth > MAX_CSV_COLUMNS;
    const columns = Math.min(MAX_CSV_COLUMNS, sampledWidth);
    const maxRows = Math.min(MAX_LINES, Math.max(1, Math.floor(MAX_CSV_CELLS / Math.max(1, columns))));
    const rowsClipped = body.length > maxRows;
    const header = rawHeader.slice(0, columns);
    const rows = body.slice(0, maxRows).map((row) => (row.length > columns ? row.slice(0, columns) : row));
    const numbers = numericColumns(rows, columns);
    const widths = Array.from({ length: columns }, (_, column) => {
      let longest = (header[column] ?? "").length + 2;
      for (let index = 0; index < Math.min(rows.length, 200); index++) longest = Math.max(longest, rows[index]?.[column]?.length ?? 0);
      return Math.max(72, Math.min(28, longest) * fontSize * MONO_ADVANCE + 28);
    });
    return { header, rows, numbers, widths, columns, rowLimit: maxRows, truncated: clipped.truncated || columnsClipped || rowsClipped };
  }, [source, delimiter, fontSize]);
  const sorted = useMemo(() => sortRows(data.rows, sort, data.numbers), [data, sort]);
  const total = data.widths.reduce((sum, width) => sum + width, 0);
  const cell = { fontFamily: theme.fonts.monoRegular, fontSize, color: theme.colors.ink };
  const header = (
    <View style={[styles.csvRow, { width: total, backgroundColor: theme.colors.canvas, borderBottomColor: theme.colors.lineStrong }]}>
      {data.widths.map((width, column) => {
        const active = sort?.column === column;
        const name = data.header[column] || String(column + 1);
        return (
          <Pressable key={column} accessibilityRole="button" accessibilityLabel={t("file.sortBy", { name })}
            accessibilityValue={active ? { text: sort.direction === 1 ? t("file.ascending") : t("file.descending") } : undefined}
            onPress={() => { void haptics.select(); setSort(nextSort(sort, column)); }}
            style={[styles.csvHeader, { width, justifyContent: data.numbers[column] ? "flex-end" : "flex-start" }]}>
            <Text numberOfLines={1} style={[cell, { fontFamily: theme.fonts.monoSemibold, flexShrink: 1 }]}>{data.header[column] ?? ""}</Text>
            {active && (sort.direction === 1 ? <ArrowUp size={13} color={theme.colors.ink} strokeWidth={2} /> : <ArrowDown size={13} color={theme.colors.ink} strokeWidth={2} />)}
          </Pressable>
        );
      })}
    </View>
  );
  return (
    <View style={styles.root}>
      {data.truncated && <TruncationBanner message={t("file.rowsClipped", { count: data.rowLimit })} theme={theme} />}
      <ScrollView horizontal showsHorizontalScrollIndicator style={styles.root}>
        <FlatList
          data={sorted}
          style={{ width: total }}
          keyExtractor={(_row, index) => String(index)}
          initialNumToRender={30}
          windowSize={9}
          ListHeaderComponent={header}
          stickyHeaderIndices={[0]}
          renderItem={({ item, index }) => (
            <View style={[styles.csvRow, { width: total, borderBottomColor: theme.colors.line, backgroundColor: index % 2 ? theme.colors.hover : undefined }]}>
              {data.widths.map((width, column) => (
                <Text key={column} numberOfLines={1} style={[cell, styles.csvCell, { width, textAlign: data.numbers[column] ? "right" : "left" }]}>{item[column] ?? ""}</Text>
              ))}
            </View>
          )}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  toolbar: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { flex: 1, minWidth: 0, gap: 1 },
  preview: { flex: 1, minHeight: 0, overflow: "hidden" },
  tools: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 6 },
  actions: { flexDirection: "row", alignItems: "center", gap: 2 },
  segment: { flexDirection: "row", padding: 3 },
  segmentItem: { paddingHorizontal: 16, justifyContent: "center", alignItems: "center" },
  pill: { height: 28, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, borderWidth: StyleSheet.hairlineWidth },
  textPreview: { width: "100%", maxWidth: 720, alignSelf: "center", padding: 18 },
  empty: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 24 },
  centered: { textAlign: "center" },
  loading: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  track: { height: 2, overflow: "hidden" },
  fill: { height: "100%" },
  skeletons: { padding: 18, gap: 12 },
  banner: { paddingHorizontal: 14, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  codeContent: { paddingVertical: 10 },
  codeRow: { flexDirection: "row", alignItems: "flex-start" },
  gutter: { textAlign: "right", paddingRight: 12 },
  codeLine: { flexShrink: 0 },
  codeWrap: { flex: 1, paddingRight: 14 },
  csvRow: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  csvHeader: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 14, paddingVertical: 11 },
  csvCell: { paddingHorizontal: 14, paddingVertical: 9 },
});
