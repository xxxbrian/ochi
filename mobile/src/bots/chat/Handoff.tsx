import { memo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { CornerDownRight, X } from "lucide-react-native";
import type { HandoffExcerpt } from "../../../../shared/botMessages";
import { t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { uiFont, useTokens } from "../../ui/Primitives";
import { Sheet } from "../../ui/Sheet";
import { ScrollView } from "react-native";
import { AppText } from "../../components/ScreenChrome";
import { BotAvatar, type BotLike } from "../BotAvatar";
import { firstLine } from "../format";
import { cardStyle, chipRadius, PillButton, Rise } from "./chrome";
import { ExcerptQuotes, shortTitle } from "./Origins";

/**
 * Session → Bot suggestion under the assistant reply (spec §5): who handles this, an editable draft,
 * optional context, an explicit "keep here" request, and a dismiss that only hides the card.
 */
export const HandoffSuggestion = memo(function HandoffSuggestion({ bot, name, description, busy, onOpenDraft, onChooseContext, onKeepHere, onDismiss }: {
  bot: BotLike;
  name: string;
  description?: string;
  busy?: boolean;
  onOpenDraft: () => void;
  onChooseContext: () => void;
  onKeepHere: () => void;
  onDismiss: () => void;
}) {
  useI18n();
  const theme = useTokens();
  const { colors, space } = theme;
  const line = firstLine(description);
  return (
    <Rise style={[styles.card, cardStyle(theme), { padding: space["3"] + 2, gap: space["3"], marginTop: space["1"], marginBottom: space["4"] }]}>
      <View style={[styles.row, { gap: space["3"] }]}>
        <BotAvatar bot={bot} size={32} page={colors.bubbleInFill} />
        <View style={styles.text}>
          <AppText size={theme.scaledType.ui} weight="medium" numberOfLines={1}
            style={{ color: colors.ink, fontFamily: uiFont(theme, "medium") }}>{t("bot.handles", { name })}</AppText>
          {line ? <AppText size={theme.scaledType.sm} numberOfLines={2} style={{ color: colors.muted }}>{line}</AppText> : null}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t("bot.dismiss")} hitSlop={10} onPress={() => { void haptics.tap(); onDismiss(); }}
          style={({ pressed }) => [styles.close, { borderRadius: chipRadius(theme), backgroundColor: pressed ? colors.hover : undefined }]}>
          <X size={16} strokeWidth={2} color={colors.muted} />
        </Pressable>
      </View>
      <View style={[styles.wrap, { gap: space["2"] }]}>
        <PillButton label={t("bot.openDraft")} onPress={onOpenDraft} />
        <PillButton tone="secondary" label={t("bot.chooseContext")} onPress={onChooseContext} />
        <PillButton tone="quiet" label={t("bot.keepHere")} busy={busy} onPress={onKeepHere} />
      </View>
    </Rise>
  );
});

/** `[↩] From "{title}" · 2 excerpts ×` above the Bot composer input; tap previews, × drops the context. */
export const ContextChip = memo(function ContextChip({ title, excerpts, files, onRemove }: {
  title?: string;
  excerpts: readonly HandoffExcerpt[];
  files: number;
  onRemove: () => void;
}) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const [preview, setPreview] = useState(false);
  const parts = [title ? t("bot.fromSession", { title: shortTitle(title) }) : t("bot.fromChat")];
  if (excerpts.length) parts.push(t("bot.excerptCount", { count: excerpts.length }));
  if (files) parts.push(t("bot.fileCount", { count: files }));
  const label = parts.join(" · ");
  return (
    <View style={[styles.chipRow, { paddingHorizontal: 12, paddingTop: 10 }]}>
      <View style={[styles.chip, { borderRadius: chipRadius(theme), borderColor: colors.line, backgroundColor: colors.sunken }]}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${t("bot.previewContext")}: ${label}`} disabled={!excerpts.length}
          onPress={() => { void haptics.select(); setPreview(true); }}
          style={({ pressed }) => [styles.chipBody, { opacity: pressed ? 0.6 : 1 }]}>
          <CornerDownRight size={13} strokeWidth={2} color={colors.muted} />
          <AppText size={theme.scaledType.xs} numberOfLines={1} style={{ color: colors.ink2, fontFamily: uiFont(theme), flexShrink: 1 }}>{label}</AppText>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("bot.dropContext")} hitSlop={10}
          onPress={() => { void haptics.tap(); onRemove(); }} style={styles.chipClose}>
          <X size={13} strokeWidth={2.2} color={colors.muted} />
        </Pressable>
      </View>
      {/* The chip abbreviates; the sheet names the whole source on a line that can wrap. */}
      <Sheet visible={preview} title={t("bot.excerptCount", { count: excerpts.length })} onClose={() => setPreview(false)} height="full">
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: theme.space["3"] }}>
          <AppText size={theme.scaledType.sm} style={{ color: colors.muted, fontFamily: uiFont(theme) }}>
            {title ? t("bot.fromSession", { title }) : t("bot.fromChat")}</AppText>
          <ExcerptQuotes excerpts={excerpts} fill />
        </ScrollView>
      </Sheet>
    </View>
  );
});

const styles = StyleSheet.create({
  card: { width: "100%", maxWidth: 560, alignSelf: "flex-start" },
  row: { flexDirection: "row", alignItems: "center" },
  wrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 2 },
  close: { width: 32, height: 32, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  chipRow: { flexDirection: "row" },
  chip: { flexDirection: "row", alignItems: "center", borderWidth: StyleSheet.hairlineWidth, maxWidth: "100%", minHeight: 30 },
  chipBody: { flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10, paddingRight: 4, flexShrink: 1, minHeight: 30 },
  chipClose: { width: 30, height: 30, alignItems: "center", justifyContent: "center" },
});
