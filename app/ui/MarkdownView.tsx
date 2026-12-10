import {
  Animated,
  AnimatedValue,
  Clipboard,
  Easing,
  Text,
  View,
  cleanup,
  effect,
  openUrl,
  reduceMotion,
  signal,
  token,
} from "nsh";
import {
  Button as BaseButton,
  TextView,
  type TextViewImage,
  type TextViewInline,
  type TextViewTable,
} from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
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
 * `TextView`'s own code blocks (built-in highlighting, copy action, a code
 * block kept while it streams), wrapping bordered tables with Markdown copy,
 * streaming syntax balancing, and safe link validation.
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
      markdown={props.markdown}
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
      codeBlockActions={[{ id: "copy", label: t("chat.markdown.copyCode") }]}
      codeBlockScrollbar={false}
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
        tableHeaderCell: "px-3 py-2 text-left text-[12px] font-semibold text-ink-2 min-w-[72px] max-w-[300px]",
        tableCell: "px-3 py-2 text-[13px] leading-[1.45] text-foreground min-w-[72px] max-w-[300px]",
        codeBlock: "my-2 rounded-(--radius-lg) bg-code-bg overflow-hidden",
        codeBlockCode: "font-mono text-[12.5px] leading-[20.5px] text-foreground",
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
