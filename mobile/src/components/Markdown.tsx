import { t, useI18n } from "../lib/i18n";
import { memo, useMemo, useState } from "react";
import { Linking, ScrollView, StyleSheet, View } from "react-native";
import {
  EnrichedMarkdownText,
  type MarkdownStyle,
} from "react-native-enriched-markdown";
import { Copy } from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import { haptics } from "../lib/haptics";
import { repairStreamingMarkdown } from "../lib/markdownRepair";
import { useTheme } from "../providers/AppProvider";
import { Sheet } from "../ui/Sheet";
import { ActionIcon, AppText } from "./ScreenChrome";

// Keep raw model math semantic; Web's special $$inline$$ convention is not shared.
function nativeMath(content: string): string {
  return content.replace(
    /(```[\s\S]*?```|`[^`\n]+`)|\\\[([\s\S]*?)\\\]|\\\((.*?)\\\)/g,
    (
      match,
      code: string | undefined,
      display: string | undefined,
      inline: string | undefined,
    ) =>
      code ??
      (display !== undefined ? `\n\n$$\n${display}\n$$\n\n` : `$${inline}$`),
  );
}

export const Markdown = memo(function Markdown({
  content,
  streaming = false,
  compact = false,
  onLink,
}: {
  content: string;
  streaming?: boolean;
  compact?: boolean;
  onLink?: (url: string) => boolean;
}) {
  const { locale } = useI18n();
  const { resolvedTheme: theme } = useTheme();
  const accessibilityLabels = useMemo(() => ({
    list: {
      bulletPoint: t("markdown.bulletPoint"),
      nestedBulletPoint: t("markdown.nestedBulletPoint"),
      orderedItem: t("markdown.orderedItem"),
      nestedOrderedItem: t("markdown.nestedOrderedItem"),
    },
    blockquote: {
      quote: t("markdown.quote"),
      nestedQuote: t("markdown.nestedQuote"),
    },
    table: { row: t("markdown.tableRow") },
    math: { equation: t("markdown.equation") },
    codeBlock: {
      wrap: t("markdown.wrapLines"),
      unwrap: t("markdown.unwrapLines"),
    },
    rotor: {
      headings: t("markdown.rotorHeadings"),
      links: t("markdown.rotorLinks"),
      images: t("markdown.rotorImages"),
    },
  }), [locale]);
  const [code, setCode] = useState<{ code: string; language?: string } | null>(
    null,
  );
  // Repair dangling syntax only on the live tail; settled replies render verbatim.
  const markdown = useMemo(
    () =>
      streaming
        ? repairStreamingMarkdown(nativeMath(content))
        : nativeMath(content),
    [content, streaming],
  );
  const markdownStyle = useMemo<MarkdownStyle>(() => {
    const { colors, radius, fonts, fontScale } = theme;
    const s = (value: number) => Math.round(value * fontScale * 10) / 10;
    const base = {
      color: colors.ink,
      fontFamily: fonts.regular,
      fontSize: s(compact ? 14 : 16),
      lineHeight: s(compact ? 22 : 26),
      marginBottom: compact ? 8 : 12,
    };
    const heading = (size: number, line: number, top: number) => ({
      ...base,
      fontFamily: fonts.semibold,
      fontSize: s(compact ? size - 1.5 : size),
      lineHeight: s(compact ? line - 2 : line),
      marginTop: compact ? top - 4 : top,
      marginBottom: compact ? 4 : 6,
    });
    const { syntax } = colors;
    return {
      paragraph: base,
      h1: heading(20, 27, 16),
      h2: heading(18, 25, 14),
      h3: heading(16.5, 23, 12),
      h4: heading(15.5, 22, 10),
      h5: heading(15.5, 22, 10),
      h6: heading(15.5, 22, 10),
      strong: { fontFamily: fonts.semibold, color: colors.ink },
      link: { color: colors.accent, underline: true },
      code: {
        fontFamily: fonts.monoRegular,
        color: colors.ink,
        backgroundColor: colors.codeBg,
        borderColor: colors.line,
        fontSize: s(13.5),
      },
      codeBlock: {
        ...base,
        fontFamily: fonts.monoRegular,
        fontSize: s(13),
        lineHeight: s(21),
        backgroundColor: colors.codeBg,
        borderColor: colors.line,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: radius.lg,
        padding: 12,
        marginTop: 4,
        marginBottom: 12,
        syntaxColors: {
          keyword: syntax.keyword,
          string: syntax.string,
          number: syntax.number,
          constant: syntax.number,
          comment: syntax.comment,
          function: syntax.fn,
          type: syntax.fn,
          property: syntax.fn,
          tag: syntax.keyword,
          attribute: syntax.fn,
        },
      },
      list: {
        ...base,
        bulletColor: colors.ink2,
        markerColor: colors.ink2,
        gapWidth: 8,
        marginLeft: 18,
        itemSpacing: compact ? 2 : 4,
      },
      blockquote: {
        ...base,
        color: colors.ink2,
        backgroundColor: "transparent",
        borderColor: colors.lineStrong,
        borderWidth: 2,
        gapWidth: 12,
        padding: 0,
      },
      table: {
        fontFamily: fonts.regular,
        fontSize: s(14),
        color: colors.ink,
        borderColor: colors.line,
        borderRadius: radius.md,
        headerBackgroundColor: colors.sunken,
        headerTextColor: colors.ink,
        headerFontFamily: fonts.semibold,
        cellPaddingHorizontal: 12,
        cellPaddingVertical: 8,
        rowEvenBackgroundColor: colors.canvas,
        rowOddBackgroundColor: colors.canvas,
        marginBottom: 12,
      },
      underline: { color: colors.ink },
      strikethrough: { color: colors.muted },
      spoiler: { color: colors.muted },
      thematicBreak: {
        color: colors.line,
        height: StyleSheet.hairlineWidth,
        marginTop: 8,
        marginBottom: 16,
      },
      math: {
        fontSize: s(18),
        color: colors.ink,
        backgroundColor: "transparent",
        padding: 8,
        marginBottom: 12,
      },
      inlineMath: { color: colors.ink },
      image: { borderRadius: radius.lg, marginBottom: 12 },
      taskList: {
        borderColor: colors.muted,
        checkedColor: colors.ink,
        checkmarkColor: colors.canvas,
        checkedTextColor: colors.muted,
        checkboxSize: s(16),
        checkboxBorderRadius: radius.xs,
      },
    };
  }, [theme, compact]);
  return (
    <>
      <EnrichedMarkdownText
        markdown={markdown}
        flavor="github"
        markdownStyle={markdownStyle}
        maxFontSizeMultiplier={1.8}
        streamingAnimation={streaming}
        streamingConfig={{
          tableMode: "progressive",
          codeBlockMode: "progressive",
        }}
        enableTaskListItemToggle={false}
        accessibilityLabels={accessibilityLabels}
        selectionMenuConfig={{
          copy: { label: t("common.copy") },
          copyAsMarkdown: { label: t("markdown.copy") },
          copyImageUrl: { label: t("image.copyLink") },
        }}
        onLinkPress={({ url }) => {
          if (onLink?.(url)) return;
          if (/^https?:|^mailto:|^tel:/i.test(url))
            void Linking.openURL(url).catch(() => undefined);
        }}
        onCodeBlockPress={setCode}
      />
      <Sheet
        visible={Boolean(code)}
        title={code?.language || t("markdown.code")}
        onClose={() => setCode(null)}
        height="large"
      >
        <View style={styles.codeToolbar}>
          <AppText muted size={13} style={{ fontFamily: theme.uiFonts.regular }}>
            {code?.language}
          </AppText>
          <ActionIcon
            icon={Copy}
            label={t("markdown.copyCode")}
            onPress={() => {
              if (!code) return;
              void haptics.tap();
              void Clipboard.setStringAsync(code.code);
            }}
          />
        </View>
        <ScrollView horizontal>
          <ScrollView contentContainerStyle={styles.codeBody}>
            <AppText
              selectable
              size={13.5}
              style={{ fontFamily: theme.fonts.monoRegular, lineHeight: 22 }}
            >
              {code?.code}
            </AppText>
          </ScrollView>
        </ScrollView>
      </Sheet>
    </>
  );
});

const styles = StyleSheet.create({
  codeToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
  },
  codeBody: { padding: 18 },
});
