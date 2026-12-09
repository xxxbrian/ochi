import {
  Animated,
  AnimatedValue,
  Clipboard,
  Easing,
  Scroll,
  Text,
  View,
  cleanup,
  effect,
  openUrl,
  platform,
  reduceMotion,
  signal,
  token,
  windowSize,
} from "nsh";
import {
  Button as BaseButton,
  TextView,
  type TextViewCodeBlock,
  type TextViewImage,
  type TextViewInline,
  type TextViewTable,
} from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { flavorOf, highlightLines, type Token, type TokenClass } from "../../shared/highlight";
import { isNativeMobile } from "../lib/displayPreferences";
import { lookMetrics } from "../lib/state";
import { Icon } from "./Icon";
import { toast } from "./primitives";

export interface MarkdownViewProps {
  markdown: string;
  streaming?: boolean;
  selectable?: boolean;
  /**
   * App items appended to the system selection menu (Android's floating text actions). `TextView` has no
   * `selectionMenu` of its own, so a non-empty list makes an outer selectable `View` own the selection:
   * the system Copy / Select all / Share then act on the selected plain text, and these items are whole-reply
   * actions (a nested `TextView` reports no selected Markdown while its outer view holds the selection).
   */
  selectionMenu?: MenuItem[];
  compact?: boolean;
  bubble?: boolean;
  onLinkPress?: (url: string) => void;
  onImagePress?: (image: TextViewImage) => void;
  class?: string;
}

const SYNTAX_COLOR: Record<TokenClass, () => string> = {
  "tk-c": () => token("syntax-comment"),
  "tk-s": () => token("syntax-string"),
  "tk-k": () => token("syntax-keyword"),
  "tk-n": () => token("syntax-number"),
  "tk-f": () => token("syntax-fn"),
  "tk-comma": () => token("muted-foreground"),
};

/**
 * Normalizes LaTeX `\[...\]` and `\(...\)` delimiters to `$...$` / `$$...$$`
 * outside fenced code blocks and inline code spans so `TextView`'s built-in
 * RaTeX math renderer processes all formula styles consistently.
 */
function normalizeMathDelimiters(source: string): string {
  if (!source.includes("\\(") && !source.includes("\\[")) {
    return source;
  }

  let out = "";
  let i = 0;
  let fenceChar = "";
  let fenceLen = 0;

  while (i < source.length) {
    // Track line-start fenced code blocks (``` or ~~~)
    if (i === 0 || source[i - 1] === "\n") {
      const lineRest = source.slice(i);
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lineRest);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const ch = marker[0]!;
        const len = marker.length;
        const nl = source.indexOf("\n", i);
        const end = nl === -1 ? source.length : nl + 1;
        out += source.slice(i, end);
        i = end;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
        } else if (ch === fenceChar && len >= fenceLen) {
          fenceChar = "";
          fenceLen = 0;
        }
        continue;
      }
    }

    if (fenceChar) {
      const nl = source.indexOf("\n", i);
      const end = nl === -1 ? source.length : nl + 1;
      out += source.slice(i, end);
      i = end;
      continue;
    }

    // Preserve inline code spans (`...`)
    if (source[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < source.length && source[i + tickLen] === "`") tickLen++;
      const closeIdx = source.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeIdx !== -1) {
        out += source.slice(i, closeIdx + tickLen);
        i = closeIdx + tickLen;
        continue;
      }
      out += source.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // Preserve escaped backslashes (\\)
    if (source[i] === "\\" && source[i + 1] === "\\") {
      out += "\\\\";
      i += 2;
      continue;
    }

    // Display math: \[ ... \]
    if (source[i] === "\\" && source[i + 1] === "[") {
      const closeIdx = source.indexOf("\\]", i + 2);
      if (closeIdx !== -1) {
        const inner = source.slice(i + 2, closeIdx).trim();
        out += `\n\n$$\n${inner}\n$$\n\n`;
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline math: \( ... \)
    if (source[i] === "\\" && source[i + 1] === "(") {
      const closeIdx = source.indexOf("\\)", i + 2);
      if (closeIdx !== -1 && !source.slice(i + 2, closeIdx).includes("\n")) {
        const inner = source.slice(i + 2, closeIdx).trim();
        out += `$${inner}$`;
        i = closeIdx + 2;
        continue;
      }
    }

    out += source[i]!;
    i++;
  }

  return out;
}

function inlineToPlainText(nodes: TextViewInline[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "text":
          return n.text;
        case "code":
          return `\`${n.code}\``;
        case "keyboard":
          return n.text;
        case "math":
          return `$${n.tex}$`;
        case "break":
          return " ";
        case "image":
          return n.alt ?? "";
        case "footnoteReference":
          return `[^${n.label}]`;
        case "custom":
          return n.text ?? (n.content ? inlineToPlainText(n.content) : "");
        case "link":
          return inlineToPlainText(n.content);
        default:
          return inlineToPlainText(n.content);
      }
    })
    .join("");
}

function tableToMarkdown(table: TextViewTable): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  const cols = Math.max(
    table.head.length,
    ...(table.rows ?? []).map((r) => r.length),
    1,
  );
  const headCells = Array.from({ length: cols }, (_, i) =>
    esc(table.head[i] ? inlineToPlainText(table.head[i]!.content) : ""),
  );
  const sepCells = Array.from({ length: cols }, (_, i) => {
    const a = table.align?.[i];
    if (a === "center") return ":---:";
    if (a === "right") return "---:";
    if (a === "left") return ":---";
    return "---";
  });
  const lines = [`| ${headCells.join(" | ")} |`, `| ${sepCells.join(" | ")} |`];
  for (const row of table.rows ?? []) {
    const cells = Array.from({ length: cols }, (_, i) =>
      esc(row[i] ? inlineToPlainText(row[i]!.content) : ""),
    );
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

function StreamingCaret() {
  const opacity = new AnimatedValue(0.85);

  effect(() => {
    if (reduceMotion()) {
      opacity.set(0.85);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.15, duration: 480, easing: Easing.inOut(Easing.sin) }),
        Animated.timing(opacity, { toValue: 0.9, duration: 480, easing: Easing.inOut(Easing.sin) }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  });

  return (
    <View
      style={{
        width: 2,
        height: 15,
        borderRadius: 1,
        marginLeft: 2,
        backgroundColor: token("primary"),
        opacity,
      }}
    />
  );
}

function renderHighlightedLines(lines: Token[][], selectable: boolean) {
  return (
    <View selectable={selectable}>
      <Text class="font-mono text-[12.5px] leading-[20.5px] text-foreground">
        {lines.map((line, li) => (
          <>
            {li > 0 ? "\n" : ""}
            {line.length === 0
              ? ""
              : line.map((tok) =>
                  tok.cls ? (
                    <Text style={{ color: SYNTAX_COLOR[tok.cls]() }}>{tok.text}</Text>
                  ) : (
                    tok.text
                  ),
                )}
          </>
        ))}
      </Text>
    </View>
  );
}

function CodeBlockCard(props: { block: TextViewCodeBlock; selectable: boolean }) {
  const wrapped = signal(Boolean(props.block.wrap));
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  const compactBrowser = () => platform.os === "web" && windowSize().width <= 760;

  cleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  const handleCopy = () => {
    void Clipboard.writeText(props.block.code).then(() => {
      copied.set(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied.set(false), 1400);
      toast({ title: t("chat.markdown.copied"), durationMs: 1400 });
    });
  };

  const langLabel = () => {
    const lang = props.block.language?.trim();
    if (lang) return lang;
    return t("chat.markdown.code").toLowerCase();
  };

  const tokenizedLines = (): Token[][] | null => {
    const raw = props.block.code;
    if (raw.length > 24000) return null;
    return highlightLines(raw, flavorOf(props.block.language ?? "plain"));
  };

  const bodyElement = () => {
    const lines = tokenizedLines();
    if (!lines) {
      return (
        <View selectable={props.selectable}>
          <Text class="font-mono text-[12.5px] leading-[20.5px] text-foreground">
            {props.block.code}
          </Text>
        </View>
      );
    }
    return renderHighlightedLines(lines, props.selectable);
  };

  return (
    <View class="my-2 rounded-(--radius-lg) bg-code-bg border border-border overflow-hidden">
      <View class={`border-b border-border flex-row items-center justify-between gap-2 ${
        isNativeMobile ? "h-8.5 px-3" : `pl-3.5 pr-1.5 ${compactBrowser() ? "h-10" : "h-8.5"}`
      }`}>
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text
            class="font-mono text-[11px] font-medium text-muted-foreground truncate"
            style={{ numberOfLines: 1 }}
          >
            {langLabel()}
          </Text>
          <If when={props.block.meta?.trim()}>
            {(meta) => (
              <Text
                class="font-mono text-[11px] text-subtle truncate"
                style={{ numberOfLines: 1 }}
              >
                {meta()}
              </Text>
            )}
          </If>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={isNativeMobile}>
            <BaseButton
              accessibilityLabel={wrapped() ? t("chat.markdown.unwrapLines") : t("chat.markdown.wrapLines")}
              onPress={() => wrapped.update((v) => !v)}
              class={`h-6 px-2 rounded-(--radius-xs) flex-row items-center gap-1 transition-colors ${wrapped() ? "bg-accent-soft text-primary" : "hover:bg-hover text-muted-foreground"}`}
            >
              <Text class={`text-[11px] font-medium ${wrapped() ? "text-primary" : "text-muted-foreground"}`}>
                {wrapped() ? t("chat.markdown.unwrapLines") : t("chat.markdown.wrapLines")}
              </Text>
            </BaseButton>
          </If>
          <BaseButton
            accessibilityLabel={t("chat.markdown.copyCode")}
            onPress={handleCopy}
            class={`rounded-(--radius-sm) flex-row items-center justify-center gap-1 hover:bg-hover active:bg-active transition-colors ${
              isNativeMobile ? "h-6 px-2" : compactBrowser() ? "w-9 h-9" : "w-7 h-7"
            }`}
          >
            <Icon
              name={copied() ? "check" : "copy"}
              size={isNativeMobile ? 12 : 14}
              tone={copied() ? "success" : "muted"}
            />
            <If when={isNativeMobile}>
              <Text class={`text-[11px] font-medium ${copied() ? "text-success" : "text-muted-foreground"}`}>
                {copied() ? t("common.copied") : t("common.copy")}
              </Text>
            </If>
          </BaseButton>
        </View>
      </View>

      <If
        when={wrapped()}
        else={
          <Scroll
            horizontal
            scrollbar={false}
            class="w-full"
            contentClass={`px-3.5 min-w-full ${isNativeMobile ? "py-2.5" : "py-3"}`}
          >
            <View class="items-start">{bodyElement()}</View>
          </Scroll>
        }
      >
        <View class={`px-3.5 w-full ${isNativeMobile ? "py-2.5" : "py-3"}`}>{bodyElement()}</View>
      </If>
    </View>
  );
}

function TableActionBar(props: { table: TextViewTable }) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (timer) clearTimeout(timer);
  });

  return (
    <View class="flex-row items-center justify-end px-2 py-1 border-b border-border/70 bg-sunken/40">
      <BaseButton
        accessibilityLabel={t("chat.markdown.copyTableAsMarkdown")}
        onPress={() => {
          void Clipboard.writeText(tableToMarkdown(props.table)).then(() => {
            copied.set(true);
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => copied.set(false), 1400);
            toast({ title: t("chat.markdown.copied"), durationMs: 1400 });
          });
        }}
        class="h-6 px-2 rounded-(--radius-xs) flex-row items-center gap-1 hover:bg-hover active:bg-active transition-colors"
      >
        <Icon name={copied() ? "check" : "copy"} size={12} tone={copied() ? "success" : "muted"} />
        <Text class={`text-[11px] font-medium ${copied() ? "text-success" : "text-muted-foreground"}`}>
          {copied() ? t("common.copied") : t("chat.markdown.copyTable")}
        </Text>
      </BaseButton>
    </View>
  );
}

/**
 * Ochi Markdown prose renderer built over `nsh/base` `TextView`.
 * Supports display/inline math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`),
 * custom syntax-highlighted code blocks with language header, wrap toggle & copy,
 * wrapping bordered tables with Markdown copy, streaming syntax balancing,
 * and safe link validation.
 */
export function MarkdownView(props: MarkdownViewProps) {
  const handleLink = (rawUrl: string) => {
    if (props.onLinkPress) {
      props.onLinkPress(rawUrl);
      return;
    }
    const safe = OchiInfo.publicWebUrl(rawUrl);
    if (safe) {
      void openUrl(safe);
    }
  };

  const normalizedMarkdown = () => normalizeMathDelimiters(props.markdown);
  const selectable = () => props.selectable ?? true;
  const proseSize = () => props.compact ? 13.5 : lookMetrics().fontSize.prose - (props.bubble ? 1 : 0);
  const proseClass = () => props.compact ? "text-[13.5px] leading-[1.58]" : props.bubble
    ? "text-[14px] leading-[1.55]" : "text-[15px] leading-[1.68]";
  const webHeading = (large: boolean) => ({
    fontFamily: token("font-ui"),
    fontSize: proseSize() + (large ? 2 : 0),
    lineHeight: (proseSize() + (large ? 2 : 0)) * (large ? 1.35 : 1.4),
    letterSpacing: large ? (proseSize() + 2) * -0.015 : 0,
  });

  const body = (
    <TextView
      markdown={normalizedMarkdown()}
      selectable={selectable()}
      links="report"
      options={{
        math: true,
        alerts: true,
        links: true,
        images: true,
        html: false,
        streaming: Boolean(props.streaming),
      }}
      streamingCaret={props.streaming ? <StreamingCaret /> : undefined}
      renderCodeBlock={(block) => (
        <CodeBlockCard block={block} selectable={selectable()} />
      )}
      renderTableActions={isNativeMobile ? (table) => <TableActionBar table={table} /> : undefined}
      onLinkPress={({ url }) => handleLink(url)}
      onImagePress={props.onImagePress ? ({ image }) => props.onImagePress?.(image) : undefined}
      class={`font-prose text-foreground ${proseClass()} ${props.class ?? ""}`}
      styles={isNativeMobile ? undefined : {
        root: { gap: proseSize() * 0.9 },
        paragraph: {
          fontSize: proseSize(),
          lineHeight: proseSize() * (props.compact ? 1.58 : props.bubble ? 1.55 : lookMetrics().proseLineHeight),
          letterSpacing: proseSize() * -0.004,
        },
        heading1: webHeading(true), heading2: webHeading(true), heading3: webHeading(true),
        heading4: webHeading(false), heading5: webHeading(false), heading6: webHeading(false),
        list: { gap: proseSize() * 0.35 },
        code: { fontSize: proseSize() * 0.86, fontWeight: "500" },
      }}
      classes={{
        heading: isNativeMobile ? undefined : "font-semibold text-foreground first:mt-0",
        heading1: isNativeMobile ? "text-[17.5px] leading-[1.35] font-semibold text-foreground mt-4" : "mt-3 first:mt-0",
        heading2: isNativeMobile ? "text-[16.5px] leading-[1.35] font-semibold text-foreground mt-3.5" : "mt-3 first:mt-0",
        heading3: isNativeMobile ? "text-[15.5px] leading-[1.35] font-semibold text-foreground mt-3" : "mt-3 first:mt-0",
        heading4: isNativeMobile ? "text-[15px] leading-[1.4] font-semibold text-foreground mt-2.5" : "mt-[4.5px] first:mt-0",
        heading5: isNativeMobile ? undefined : "mt-[4.5px] first:mt-0",
        heading6: isNativeMobile ? undefined : "mt-[4.5px] first:mt-0",
        paragraph: `${proseClass()} text-foreground`,
        code: "font-mono text-[12.5px] rounded-(--radius-xs) bg-code-bg border border-border px-1.5 py-0.5 text-foreground",
        blockquote: "border-l-2 border-line-strong pl-3.5 text-ink-2",
        link: "text-primary underline",
        rule: "my-3 border-t border-border",
        math: "text-foreground",
        mathBlock: isNativeMobile
          ? "my-2 rounded-(--radius-md) bg-sunken/40 border border-border/70 p-2.5 items-center overflow-hidden"
          : "my-2 bg-transparent border-0 py-2 px-1 items-center",
        table: "my-2 w-full rounded-(--radius-lg) border border-border overflow-hidden",
        tableScroll: "w-full",
        tableGrid: "w-full",
        tableHead: "bg-sunken border-b border-border",
        tableRow: "border-b border-border/70",
        tableHeaderCell: "px-3 py-2 text-left text-[12px] font-semibold text-ink-2 break-words min-w-[72px] max-w-[300px]",
        tableCell: "px-3 py-2 text-[13px] leading-[1.45] text-foreground break-words min-w-[72px] max-w-[300px]",
      }}
    />
  );

  return (
    <If when={selectable() && props.selectionMenu?.length ? props.selectionMenu : undefined} else={body}>
      {(menu) => (
        <View selectable selectionMenu={menu()}>
          {body}
        </View>
      )}
    </If>
  );
}
