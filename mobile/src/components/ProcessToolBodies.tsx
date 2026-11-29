import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, View, type NativeScrollEvent, type ScrollViewInstance } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { Image } from "expo-image";
import * as Clipboard from "expo-clipboard";
import { Check, CircleAlert, Copy, CornerDownRight, FileText, Folder, Globe, LockKeyhole, Sparkles } from "lucide-react-native";
import type { Artifact, Step } from "../lib/types";
import type { ComputerQueueProgress } from "../../../shared/conversation/computerQueue";
import { formatStepDuration, textArgument, toolSubject, type ToolFamily } from "../../../shared/conversation/tools";
import { parseSearchOutput, publicWebUrl, siteHue, website, type SearchResult } from "../../../shared/conversation/searchSources";
import { permissionDecision, type PermissionDecision } from "../../../shared/conversation/permission";
import { processT } from "../../../shared/i18n/process";
import { flavorOf, highlightLines, type TokenClass } from "../../../shared/highlight";
import { t, useI18n, type MessageKey } from "../lib/i18n";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import type { ResolvedTheme } from "../lib/theme";
import { bezier, ProgressLine, SkelRows, toast, uiFont, useTokens } from "../ui/Primitives";
import { AppText } from "./ScreenChrome";
import { ArtifactCards } from "./Artifacts";

/* Expanded bodies of one tool step, one shape per tool (Web ToolBodies). The row mounts this only while open, so JSON
   parsing and syntax highlighting never run for collapsed rows. Every scroller is bounded and nests inside the
   process viewport without stealing the composer's keyboard. */

export type ToolBodyProps = {
  step: Step;
  family: ToolFamily;
  queue: ComputerQueueProgress | null;
  needsUser: boolean;
  failed: boolean;
  technical: boolean;
  onTechnicalChange: (open: boolean) => void;
  /** Caps every inner scroller (the outer viewport's own limit). */
  maxHeight?: number;
};

function parseOutput(text: string): Record<string, unknown> | null {
  if (!text || !/^[[{]/.test(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? { results: parsed } : parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const lineTone = (line: string): "ok" | "bad" | "dim" | undefined =>
  /^\s*✓/.test(line) ? "ok" : /FAILED|Error|error:|✗/.test(line) ? "bad" : /^\s*[#$]/.test(line) ? "dim" : undefined;

// ---- shared pieces ---------------------------------------------------------------------------------------------------

/** Bounded nested scroller. With `follow` it stays pinned to the newest output until the reader scrolls away. */
function BoundedScroll({ maxHeight, follow = false, horizontal = false, children, background }: {
  maxHeight: number; follow?: boolean; horizontal?: boolean; children: ReactNode; background?: string;
}) {
  const theme = useTokens();
  const scroll = useRef<ScrollViewInstance>(null);
  const pinned = useRef(true);
  const onScroll = (event: NativeScrollEvent) => {
    pinned.current = event.contentSize.height - event.contentOffset.y - event.layoutMeasurement.height <= 16;
  };
  const body = horizontal
    ? <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="always" keyboardDismissMode="none" showsHorizontalScrollIndicator={false}>{children}</ScrollView>
    : children;
  return (
    <ScrollView
      ref={scroll}
      style={{ maxHeight, flexGrow: 0, borderRadius: theme.radius.md, backgroundColor: background }}
      contentContainerStyle={{ padding: theme.space["3"] }}
      nestedScrollEnabled
      directionalLockEnabled
      keyboardShouldPersistTaps="always"
      keyboardDismissMode="none"
      scrollEventThrottle={32}
      onScroll={follow ? (event) => onScroll(event.nativeEvent) : undefined}
      onContentSizeChange={follow ? () => { if (pinned.current) scroll.current?.scrollToEnd({ animated: false }); } : undefined}
    >
      {body}
    </ScrollView>
  );
}

function CopyButton({ text }: { text: string }) {
  useI18n();
  const theme = useTokens();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("common.copy")}
      hitSlop={10}
      onPress={() => {
        void Clipboard.setStringAsync(text).then(() => {
          void haptics.tap();
          setCopied(true);
          toast(t("file.copied"), { icon: "check" });
        }, () => undefined);
      }}
      style={({ pressed }) => [styles.copy, { borderRadius: theme.radius.sm, backgroundColor: pressed ? theme.colors.hover : undefined }]}
    >
      <Icon size={13} strokeWidth={2} color={copied ? theme.colors.success : theme.colors.muted} />
    </Pressable>
  );
}

function Pill({ children, tone }: { children: ReactNode; tone?: "success" | "danger" }) {
  const theme = useTokens();
  const color = tone === "success" ? theme.colors.success : tone === "danger" ? theme.colors.danger : theme.colors.muted;
  const fill = tone === "success" ? theme.colors.successSoft : tone === "danger" ? theme.colors.dangerSoft : theme.colors.hover;
  return (
    <View style={[styles.pill, { borderRadius: theme.radius.pill, backgroundColor: fill, gap: theme.space["1"], paddingHorizontal: theme.space["2"] }]}>
      {typeof children === "string"
        ? <AppText size={theme.type.xs} style={{ color, fontFamily: uiFont(theme, "medium"), fontVariant: ["tabular-nums"] }}>{children}</AppText>
        : children}
    </View>
  );
}

function Mono({ children, color, size, selectable = true, lines }: { children: ReactNode; color?: string; size?: number; selectable?: boolean; lines?: number }) {
  const theme = useTokens();
  const fontSize = size ?? theme.type.xs;
  return (
    <AppText selectable={selectable} numberOfLines={lines} size={fontSize}
      style={{ fontFamily: theme.fonts.monoRegular, color: color ?? theme.colors.ink2, lineHeight: Math.round(fontSize * 1.6) }}>
      {children}
    </AppText>
  );
}

function PathChip({ path }: { path: string }) {
  const theme = useTokens();
  if (!path) return null;
  return (
    <View style={[styles.rowCenter, { gap: theme.space["1"], flexShrink: 1 }]}>
      <FileText size={12} strokeWidth={2} color={theme.colors.muted} />
      <AppText size={theme.type.xs} numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, fontFamily: theme.fonts.monoRegular, color: theme.colors.muted }}>{path}</AppText>
    </View>
  );
}

// ---- 1. terminal -----------------------------------------------------------------------------------------------------

function toneColor(theme: ResolvedTheme, tone: ReturnType<typeof lineTone> | "err") {
  if (tone === "ok") return theme.colors.success;
  if (tone === "bad" || tone === "err") return theme.colors.danger;
  if (tone === "dim") return theme.colors.subtle;
  return theme.colors.ink2;
}

function OutputLines({ text, stderr = false }: { text: string; stderr?: boolean }) {
  const theme = useTokens();
  const lines = useMemo(() => text.split("\n"), [text]);
  if (lines.length > 1500) return <Mono color={stderr ? theme.colors.danger : undefined}>{text}</Mono>;
  return (
    <Mono>
      {lines.map((line, index) => {
        const color = toneColor(theme, stderr ? "err" : lineTone(line));
        const content = `${line}${index < lines.length - 1 ? "\n" : ""}`;
        return color === theme.colors.ink2 ? content : <AppText key={index} style={{ color, fontFamily: theme.fonts.monoRegular }}>{content}</AppText>;
      })}
    </Mono>
  );
}

function Terminal({ command, stdout, stderr, exitCode, running, duration, maxHeight }: {
  command: string; stdout: string; stderr: string; exitCode?: number; running: boolean; duration?: number; maxHeight: number;
}) {
  useI18n();
  const theme = useTokens();
  const body = stdout.slice(0, 32000);
  return (
    <View style={[styles.block, { borderRadius: theme.radius.md, backgroundColor: theme.colors.codeBg, borderColor: theme.colors.line }]}>
      {command ? (
        <View style={[styles.rowCenter, { gap: theme.space["2"], paddingLeft: theme.space["3"], paddingRight: theme.space["1"], minHeight: 34, borderBottomWidth: body || stderr || running ? StyleSheet.hairlineWidth : 0, borderBottomColor: theme.colors.line }]}>
          <Mono color={theme.colors.subtle} selectable={false}>$</Mono>
          <View style={{ flex: 1 }}><Mono lines={3}>{command}</Mono></View>
          <CopyButton text={command} />
        </View>
      ) : null}
      {body || stderr || running ? (
        <BoundedScroll maxHeight={Math.min(190, maxHeight)} follow={running}>
          {body ? <OutputLines text={body} /> : null}
          {stderr ? <OutputLines text={stderr.slice(0, 16000)} stderr /> : null}
          {running ? <Caret /> : null}
        </BoundedScroll>
      ) : null}
      {!running && (typeof exitCode === "number" || duration !== undefined) ? (
        <View style={[styles.rowBetween, { paddingHorizontal: theme.space["3"], paddingVertical: theme.space["2"], borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.line }]}>
          {typeof exitCode === "number" ? (
            <Pill tone={exitCode ? "danger" : "success"}>
              {exitCode ? <CircleAlert size={11} strokeWidth={2.2} color={theme.colors.danger} /> : <Check size={11} strokeWidth={2.4} color={theme.colors.success} />}
              <AppText size={theme.type.xs} style={{ color: exitCode ? theme.colors.danger : theme.colors.success, fontFamily: uiFont(theme, "medium"), fontVariant: ["tabular-nums"] }}>{`${t("process.exit")}${exitCode}`}</AppText>
            </Pill>
          ) : <View />}
          {duration !== undefined ? <AppText size={theme.type.xs} muted style={{ fontVariant: ["tabular-nums"], fontFamily: uiFont(theme) }}>{formatStepDuration(duration)}</AppText> : null}
        </View>
      ) : null}
    </View>
  );
}

function Caret() {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (reduced) return;
    const timer = setInterval(() => setOn((value) => !value), 500);
    return () => clearInterval(timer);
  }, [reduced]);
  return <View style={{ width: 6, height: 12, marginTop: 2, borderRadius: theme.radius.xs, backgroundColor: theme.colors.accent, opacity: on ? 1 : 0 }} />;
}

// ---- 2. code ---------------------------------------------------------------------------------------------------------

const syntaxKey: Record<TokenClass, keyof ResolvedTheme["colors"]["syntax"] | null> = {
  "tk-c": "comment", "tk-s": "string", "tk-k": "keyword", "tk-n": "number", "tk-f": "fn", "tk-comma": "comment",
};

function languageOf(path: string) {
  const name = path.split("/").pop() ?? "";
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase() : "";
}

function Code({ text, path, maxHeight }: { text: string; path: string; maxHeight: number }) {
  const theme = useTokens();
  const lines = useMemo(() => highlightLines(text.slice(0, 18000), flavorOf(path)), [text, path]);
  const language = languageOf(path);
  return (
    <View style={[styles.block, { borderRadius: theme.radius.md, backgroundColor: theme.colors.codeBg, borderColor: theme.colors.line }]}>
      {language ? (
        <View style={{ paddingHorizontal: theme.space["3"], paddingTop: theme.space["2"] }}>
          <AppText size={theme.type.xs - 1} style={{ color: theme.colors.subtle, fontFamily: theme.fonts.monoMedium, letterSpacing: 0.6 }}>{language}</AppText>
        </View>
      ) : null}
      <BoundedScroll maxHeight={Math.min(220, maxHeight)} horizontal>
        <Mono>
          {lines.map((tokens, index) => (
            <AppText key={index} style={{ fontFamily: theme.fonts.monoRegular }}>
              {tokens.map((token, position) => {
                const key = token.cls ? syntaxKey[token.cls] : null;
                return key ? <AppText key={position} style={{ color: theme.colors.syntax[key], fontFamily: theme.fonts.monoRegular }}>{token.text}</AppText> : token.text;
              })}
              {index < lines.length - 1 ? "\n" : ""}
            </AppText>
          ))}
        </Mono>
      </BoundedScroll>
    </View>
  );
}

// ---- 3. fetch --------------------------------------------------------------------------------------------------------

/** Privacy-guarded site mark: a letter tile, replaced by the site's HTTPS favicon once it loads. */
export const SiteMark = memo(function SiteMark({ url, size = 18 }: { url: string; size?: number }) {
  const theme = useTokens();
  const site = website(url);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const hue = site ? siteHue(site.host) : 0;
  // Letter tiles stay neutral when the look has no tile tint; otherwise they borrow a family tile by hue band.
  const band = theme.flags.tileTint > 0 ? (["terminal", "files", "search", "browser", "computer", "image", "tool", "ask"] as const)[Math.floor(hue / 45) % 8]! : "plain";
  const tile = theme.tiles[band];
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.center, { width: size, height: size, borderRadius: theme.radius.xs, backgroundColor: loaded ? theme.colors.raised : tile.fill, overflow: "hidden" }]}>
      {!loaded ? <AppText size={size * 0.55} style={{ color: tile.ink, fontFamily: theme.fonts.monoMedium, lineHeight: size }}>{site?.host.slice(0, 1).toUpperCase() || "·"}</AppText> : null}
      {site?.favicon && !failed ? (
        <Image
          // Website icons never use the API's authenticated image source.
          source={{ uri: site.favicon }}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          style={[StyleSheet.absoluteFill, { margin: size * 0.14, opacity: loaded ? 1 : 0 }]}
          contentFit="contain"
          cachePolicy="memory-disk"
        />
      ) : null}
    </View>
  );
});

function Fetched({ url, result, running }: { url: string; result: Record<string, unknown> | null; running: boolean }) {
  useI18n();
  const theme = useTokens();
  const site = website(url);
  const title = result ? textArgument(result, ["title", "name"]) : "";
  const content = result ? textArgument(result, ["content", "text", "summary", "description"]) : "";
  const words = content ? content.split(/\s+/).filter(Boolean).length : 0;
  const safe = publicWebUrl(url);
  return (
    <Pressable
      disabled={!safe}
      accessibilityRole={safe ? "link" : undefined}
      onPress={() => { if (safe) void Linking.openURL(safe).catch(() => undefined); }}
      style={({ pressed }) => [styles.fetch, { gap: theme.space["2"], padding: theme.space["3"], borderRadius: theme.radius.md, borderColor: theme.colors.line, backgroundColor: pressed ? theme.colors.hover : theme.colors.raised }]}
    >
      {site ? <SiteMark url={url} /> : <Globe size={16} strokeWidth={1.8} color={theme.colors.muted} />}
      <View style={{ flex: 1, gap: 2 }}>
        {title || !running ? <AppText size={theme.type.sm} weight="medium" numberOfLines={2} style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>{title || site?.host || url}</AppText> : null}
        <AppText muted size={theme.type.xs} numberOfLines={1} ellipsizeMode="middle">{url}</AppText>
        {content
          ? <AppText muted size={theme.type.sm} numberOfLines={4} style={{ marginTop: theme.space["1"] }}>{content.slice(0, 280)}</AppText>
          : running ? <SkelRows variant="fetch" count={2} style={{ marginTop: theme.space["2"] }} /> : null}
      </View>
      {words > 1 ? <Pill>{processT("process.fetchedWords", { count: words })}</Pill> : null}
    </Pressable>
  );
}

// ---- 4/5. images -----------------------------------------------------------------------------------------------------

function GeneratingImage({ ratio }: { ratio: number }) {
  const theme = useTokens();
  return (
    <View style={{ gap: theme.space["2"], maxWidth: 280 }}>
      <View style={[styles.center, { aspectRatio: ratio, borderRadius: theme.radius.lg, backgroundColor: theme.colors.sunken, overflow: "hidden" }]}>
        <Sparkles size={18} strokeWidth={1.7} color={theme.colors.subtle} />
      </View>
      <ProgressLine />
    </View>
  );
}

function aspectOf(args: Record<string, unknown> | null | undefined) {
  const size = textArgument(args, ["size", "aspect_ratio"]);
  const match = /^(\d+)\s*[x:]\s*(\d+)$/.exec(size);
  return match ? Math.max(0.4, Math.min(2.5, Number(match[1]) / Number(match[2]))) : 1;
}

function screenshotArtifact(step: Step): Artifact {
  return { id: `${step.id}:screenshot`, name: `${step.name}.png`, path: "", mime_type: "image/png", size: 0, url: step.screenshot!, created_at: "" };
}

// ---- 6. search -------------------------------------------------------------------------------------------------------

function SearchRow({ result, index }: { result: SearchResult; index: number }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const shown = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (!reduced) shown.value = withDelay(Math.min(index, 8) * 40, withTiming(1, { duration: theme.motion.base, easing: bezier(theme.motion.easeOut) }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = useAnimatedStyle(() => ({ opacity: shown.value, transform: [{ translateY: (1 - shown.value) * 6 }] }));
  const host = website(result.url)?.host;
  return (
    <Animated.View style={style}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={result.title}
        onPress={() => { const safe = publicWebUrl(result.url); if (safe) void Linking.openURL(safe).catch(() => undefined); }}
        style={({ pressed }) => [styles.searchRow, { gap: theme.space["2"], paddingVertical: theme.space["2"], paddingHorizontal: theme.space["1"], borderRadius: theme.radius.sm, backgroundColor: pressed ? theme.colors.hover : undefined }]}
      >
        <View style={{ paddingTop: 2 }}><SiteMark url={result.url} size={16} /></View>
        <View style={{ flex: 1, gap: 1 }}>
          <AppText muted size={theme.type.xs} numberOfLines={1} style={{ fontFamily: uiFont(theme) }}>{host}</AppText>
          <AppText size={theme.type.sm} numberOfLines={2} style={{ color: theme.colors.ink }}>{result.title}</AppText>
          {result.description ? <AppText muted size={theme.type.xs} numberOfLines={2}>{result.description}</AppText> : null}
        </View>
      </Pressable>
    </Animated.View>
  );
}

function SearchBody({ query, results, running, maxHeight }: { query: string; results: SearchResult[]; running: boolean; maxHeight: number }) {
  useI18n();
  const theme = useTokens();
  return (
    <View style={{ gap: theme.space["1"] }}>
      {query ? (
        <View style={[styles.rowBetween, { gap: theme.space["2"] }]}>
          <AppText size={theme.type.sm} numberOfLines={1} style={{ flex: 1, color: theme.colors.ink2, fontFamily: theme.fonts.monoRegular }}>{query}</AppText>
          {!running ? <AppText muted size={theme.type.xs} style={{ fontVariant: ["tabular-nums"] }}>{results.length ? t("search.resultCount", { count: results.length }) : t("search.noResults")}</AppText> : null}
        </View>
      ) : null}
      {running && !results.length
        ? <SkelRows variant="search" count={3} style={{ paddingTop: theme.space["2"] }} />
        : results.length ? (
          <ScrollView style={{ maxHeight: Math.min(300, maxHeight), flexGrow: 0 }} nestedScrollEnabled keyboardShouldPersistTaps="always" keyboardDismissMode="none">
            {results.map((result, index) => <SearchRow key={result.url} result={result} index={index} />)}
          </ScrollView>
        ) : null}
    </View>
  );
}

// ---- 7. ask / permission ---------------------------------------------------------------------------------------------

const decisionKey: Record<PermissionDecision, MessageKey> = { once: "permission.once", conversation: "permission.session", denied: "permission.deny" };

function AskBody({ question, answer, decision }: { question: string; answer: string; decision: PermissionDecision | null }) {
  useI18n();
  const theme = useTokens();
  return (
    <View style={[{ gap: theme.space["2"], padding: theme.space["3"], borderRadius: theme.radius.md, backgroundColor: theme.colors.sunken }]}>
      {question ? <AppText size={theme.type.sm} style={{ color: theme.colors.ink }}>{question}</AppText> : null}
      {answer ? (
        <View style={[styles.rowStart, { gap: theme.space["2"] }]}>
          <CornerDownRight size={13} strokeWidth={2} color={theme.colors.muted} style={{ marginTop: 3 }} />
          <AppText size={theme.type.sm} style={{ flex: 1, color: theme.colors.ink2 }}>{answer}</AppText>
        </View>
      ) : null}
      {decision ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Pill tone={decision === "denied" ? "danger" : "success"}>{t(decisionKey[decision])}</Pill>
        </View>
      ) : null}
    </View>
  );
}

// ---- structured results and errors -----------------------------------------------------------------------------------

const listKeys = ["files", "entries", "tabs", "results", "sources", "links", "skills", "memories", "tools", "apps", "windows", "elements"];
const textKeys = ["stdout", "output", "content", "text", "message", "instructions", "description"];

function Structured({ result, filePath, maxHeight }: { result: Record<string, unknown>; filePath?: string; maxHeight: number }) {
  const theme = useTokens();
  const list = listKeys.map((key) => result[key]).find((value) => Array.isArray(value) && value.length > 0) as unknown[] | undefined;
  const body = textArgument(result, textKeys);
  const tab = result.tab && typeof result.tab === "object" ? (result.tab as Record<string, unknown>) : result;
  const url = textArgument(tab, ["url"]);
  const title = textArgument(tab, ["title", "name"]);
  return (
    <View style={{ gap: theme.space["2"] }}>
      {url ? <Fetched url={url} result={{ title }} running={false} /> : null}
      {list ? (
        <View style={{ gap: 2 }}>
          {list.slice(0, 60).map((item, index) => {
            const row = item && typeof item === "object" ? (item as Record<string, unknown>) : { name: String(item) };
            const name = textArgument(row, ["title", "name", "path", "url", "text", "content"]) || `#${index + 1}`;
            const Icon = row.type === "directory" || row.dir === true ? Folder : FileText;
            return (
              <View key={index} style={[styles.rowStart, { gap: theme.space["2"], paddingVertical: 3 }]}>
                <Icon size={13} strokeWidth={1.8} color={theme.colors.muted} style={{ marginTop: 2 }} />
                <View style={{ flex: 1 }}>
                  <AppText size={theme.type.sm} numberOfLines={2} style={{ color: theme.colors.ink2, fontFamily: theme.fonts.monoRegular }}>{name}</AppText>
                  {typeof row.description === "string" ? <AppText muted size={theme.type.xs} numberOfLines={2}>{row.description}</AppText> : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
      {body ? (filePath ? <Code text={body} path={filePath} maxHeight={maxHeight} /> : (
        <BoundedScroll maxHeight={Math.min(220, maxHeight)} background={theme.colors.codeBg}><Mono>{body.slice(0, 24000)}</Mono></BoundedScroll>
      )) : null}
    </View>
  );
}

function ToolError({ message }: { message: string }) {
  const theme = useTokens();
  return (
    <View accessibilityRole="alert" style={[styles.rowStart, { gap: theme.space["2"], padding: theme.space["3"], borderRadius: theme.radius.md, backgroundColor: theme.colors.dangerSoft }]}>
      <CircleAlert size={14} strokeWidth={2} color={theme.colors.danger} style={{ marginTop: 2 }} />
      <AppText selectable size={theme.type.sm} style={{ flex: 1, color: theme.colors.danger }}>{message}</AppText>
    </View>
  );
}

function NeedsUser() {
  useI18n();
  const theme = useTokens();
  return (
    <View style={[styles.rowCenter, { gap: theme.space["2"], padding: theme.space["3"], borderRadius: theme.radius.md, backgroundColor: theme.colors.warnSoft }]}>
      <LockKeyhole size={14} strokeWidth={2} color={theme.colors.warnInk} />
      <AppText size={theme.type.sm} style={{ color: theme.colors.warnInk }}>{t("process.needsUser")}</AppText>
    </View>
  );
}

// ---- 8. technical payload --------------------------------------------------------------------------------------------

function Technical({ step, result, open, onChange, maxHeight }: {
  step: Step; result: Record<string, unknown> | null; open: boolean; onChange: (open: boolean) => void; maxHeight: number;
}) {
  useI18n();
  const theme = useTokens();
  const payload = useMemo(() => open ? JSON.stringify({ arguments: step.arguments, result: result ?? step.output }, null, 2).slice(0, 64000) : "", [open, result, step.arguments, step.output]);
  return (
    <View style={{ gap: theme.space["1"] }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => { void haptics.tap(); onChange(!open); }}
        hitSlop={{ top: 6, bottom: 6 }}
        style={[styles.rowCenter, { minHeight: 32, alignSelf: "flex-start" }]}
      >
        <AppText muted size={theme.type.xs} style={{ fontFamily: uiFont(theme) }}>{open ? t("process.hideTechnical") : t("process.technical")}</AppText>
      </Pressable>
      {open ? <BoundedScroll maxHeight={Math.min(320, maxHeight)} background={theme.colors.codeBg} horizontal><Mono size={theme.type.xs - 0.5}>{payload}</Mono></BoundedScroll> : null}
    </View>
  );
}

// ---- body ------------------------------------------------------------------------------------------------------------

export const ToolBody = memo(function ToolBody({ step, family, queue, needsUser, failed, technical, onTechnicalChange, maxHeight = 320 }: ToolBodyProps) {
  useI18n();
  const theme = useTokens();
  const args = step.arguments;
  const output = step.output?.trim() ?? "";
  const result = useMemo(() => parseOutput(output), [output]);
  const search = useMemo(() => parseSearchOutput(step), [step]);
  const running = step.status === "running";
  const target = toolSubject(step);
  const command = family === "terminal" ? textArgument(args, ["command", "cmd"]) : "";
  const stdout = result ? textArgument(result, ["stdout", "output", "content"]) : output;
  const stderr = result ? textArgument(result, ["stderr", "error"]) : "";
  const exitValue = result?.exit_code ?? args?.exit_code;
  const exitCode = typeof exitValue === "number" ? exitValue : undefined;
  const artifact = result?.artifact && typeof result.artifact === "object" ? (result.artifact as Artifact)
    : step.name === "publish_file" && result && typeof result.url === "string" ? (result as unknown as Artifact) : null;
  const path = textArgument(args, ["path"]);
  const written = step.name === "files_write" && typeof args?.content === "string" ? args.content : "";
  const read = step.name === "files_read" && result ? textArgument(result, ["content", "text"]) : "";
  const fetchUrl = step.name === "web_fetch" || step.name === "browser_goto" ? textArgument(args, ["url"]) || target : "";
  const isAsk = step.name === "request_user_input" || step.name === "request_computer_permission";
  const askQuestion = isAsk ? textArgument(args, ["question", "reason", "prompt", "summary"]) : "";
  const askAnswer = step.name === "request_user_input" && !running && !needsUser ? (result ? textArgument(result, ["answer", "response", "text"]) : output) : "";
  const decision = step.name === "request_computer_permission" ? permissionDecision(step) : null;
  const errorText = failed && family !== "terminal" ? (result ? textArgument(result, ["error", "message"]) : output) || t("common.failed") : "";
  const queueHidesOutput = Boolean(queue && queue.status !== "acquired");
  const shaped = family === "terminal" || Boolean(written || read || artifact || search || fetchUrl || isAsk) || step.name === "generate_image" || step.name === "web_search";
  const showResult = !shaped && !failed && !queueHidesOutput && Boolean(output);

  return (
    <View style={{ gap: theme.space["2"], paddingTop: theme.space["1"], paddingBottom: theme.space["2"] }}>
      {step.screenshot ? <ArtifactCards files={[screenshotArtifact(step)]} /> : null}
      {family === "terminal" && (command || stdout || stderr || running)
        ? <Terminal command={command} stdout={stdout} stderr={stderr} exitCode={exitCode} running={running} duration={step.duration_ms} maxHeight={maxHeight} /> : null}
      {written ? (
        <View style={{ gap: theme.space["1"] }}>
          <View style={[styles.rowCenter, { gap: theme.space["2"] }]}><PathChip path={path} /><Pill tone="success">{`+${written.split("\n").length}`}</Pill></View>
          <Code text={written} path={path} maxHeight={maxHeight} />
        </View>
      ) : null}
      {read ? <View style={{ gap: theme.space["1"] }}><PathChip path={path} /><Code text={read} path={path} maxHeight={maxHeight} /></View> : null}
      {step.name === "generate_image" && running && !artifact ? <GeneratingImage ratio={aspectOf(args)} /> : null}
      {artifact ? <ArtifactCards files={[artifact]} /> : null}
      {search ? <SearchBody query={search.query} results={search.results} running={false} maxHeight={maxHeight} />
        : step.name === "web_search" && running ? <SearchBody query={textArgument(args, ["query"])} results={[]} running maxHeight={maxHeight} /> : null}
      {fetchUrl && !step.screenshot ? <Fetched url={fetchUrl} result={result} running={running} /> : null}
      {isAsk && (askQuestion || askAnswer || decision) ? <AskBody question={askQuestion} answer={askAnswer} decision={decision} /> : null}
      {errorText ? <ToolError message={errorText.slice(0, 600)} /> : null}
      {showResult ? (result ? <Structured result={result} maxHeight={maxHeight} /> : (
        <BoundedScroll maxHeight={Math.min(220, maxHeight)} background={theme.colors.codeBg}><Mono>{output.slice(0, 24000)}</Mono></BoundedScroll>
      )) : null}
      {needsUser ? <NeedsUser /> : null}
      {args || output ? <Technical step={step} result={result} open={technical} onChange={onTechnicalChange} maxHeight={maxHeight} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  rowStart: { flexDirection: "row", alignItems: "flex-start" },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  block: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  copy: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  pill: { flexDirection: "row", alignItems: "center", height: 20, alignSelf: "flex-start" },
  fetch: { flexDirection: "row", alignItems: "flex-start", borderWidth: StyleSheet.hairlineWidth },
  searchRow: { flexDirection: "row", alignItems: "flex-start" },
});
