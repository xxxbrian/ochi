import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Check, Paperclip } from "lucide-react-native";
import type { Artifact, BotDraft, Message } from "../../../shared/contracts";
import type { HandoffExcerpt } from "../../../shared/botMessages";
import { t, useI18n } from "../lib/i18n";
import { haptics } from "../lib/haptics";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { brand } from "../../brand.config";
import { Sheet } from "../ui/Sheet";
import { uiFont, useTokens } from "../ui/Primitives";
import { chipRadius, PillButton } from "../bots/chat/chrome";
import { AppText } from "./ScreenChrome";

const MAX_FILES = 12;

/**
 * Choose context before opening a Bot draft: recent messages as selectable rows with role, a 3-line
 * preview and their files, a running counter, then "Open draft in {Bot}". Nothing is sent from here.
 */
export function BotHandoffSheet({ botId, name, sessionId, message, messages, onClose, onOpen }: {
  botId: string;
  name: string;
  sessionId: string;
  message: string;
  messages: Message[];
  onClose: () => void;
  onOpen: (draft: BotDraft, excerpts: HandoffExcerpt[]) => void;
}) {
  useI18n();
  const theme = useTokens();
  const { colors, space } = theme;
  const insets = useSafeAreaInsets();
  const [ids, setIds] = useState<string[]>([]);
  const [files, setFiles] = useState<Artifact[]>([]);
  const recent = useMemo(() => messages.filter((item) => !item.id.startsWith("pending-") && item.role !== "system" &&
    (item.content.trim() || item.attachments?.length)).slice(-12), [messages]);
  const parts = [
    ...(ids.length ? [t("bot.excerptCount", { count: ids.length })] : []),
    ...(files.length ? [t("bot.fileCount", { count: files.length })] : []),
  ];
  const counter = parts.length ? parts.join(" · ") : t("bot.nothingSelected");
  function open() {
    const chosen = recent.filter((item) => ids.includes(item.id));
    onOpen({ botId, message, files, source_session_id: sessionId, source_message_ids: chosen.map((item) => item.id) },
      chosen.map((item) => ({ role: item.role === "user" ? "user" : "assistant", text: item.content })));
  }
  return (
    <Sheet visible title={t("bot.chooseContextTitle")} onClose={onClose} height="full">
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space["4"], paddingBottom: space["4"], gap: space["2"] }}>
        <AppText size={theme.scaledType.sm} style={{ color: colors.muted, marginBottom: space["2"] }}>{t("bot.selection")}</AppText>
        {recent.map((item) => {
          const selected = ids.includes(item.id);
          return (
            <View key={item.id} style={[styles.row, {
              borderRadius: theme.radius.lg, borderColor: selected ? colors.ink : colors.line,
              backgroundColor: selected ? colors.active : colors.raised,
            }]}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected, disabled: !item.content.trim() }}
                accessibilityLabel={`${item.role === "user" ? t("bot.you") : brand.displayName}: ${item.content.slice(0, 120)}`}
                disabled={!item.content.trim()}
                onPress={() => {
                  void haptics.select();
                  setIds((current) => selected ? current.filter((id) => id !== item.id) : [...current, item.id]);
                }}
                style={({ pressed }) => [styles.rowBody, { padding: space["3"], gap: space["3"], opacity: pressed ? 0.7 : 1 }]}
              >
                <View style={[styles.check, {
                  borderRadius: theme.flags.monoUi ? theme.radius.xs : 11,
                  borderColor: selected ? colors.ink : colors.lineStrong,
                  backgroundColor: selected ? colors.ink : "transparent",
                  opacity: item.content.trim() ? 1 : 0,
                }]}>
                  {selected ? <Check size={13} strokeWidth={2.6} color={colors.canvas} /> : null}
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <AppText size={theme.scaledType.xs} weight="medium" style={{ color: colors.muted, fontFamily: uiFont(theme, "medium") }}>
                    {item.role === "user" ? t("bot.you") : brand.displayName}</AppText>
                  {item.content.trim() ? (
                    <AppText size={theme.scaledType.sm} numberOfLines={3} style={{ color: colors.ink, fontFamily: theme.fonts.regular }}>{item.content}</AppText>
                  ) : null}
                </View>
              </Pressable>
              {item.attachments?.length ? (
                <View style={[styles.files, { paddingHorizontal: space["3"], paddingBottom: space["3"], paddingLeft: space["3"] + 22 + space["3"], gap: space["2"] }]}>
                  {item.attachments.map((file) => {
                    const included = files.some((entry) => entry.id === file.id);
                    const blocked = !included && files.length >= MAX_FILES;
                    return (
                      <Pressable key={file.id} accessibilityRole="checkbox" accessibilityLabel={file.name}
                        accessibilityState={{ checked: included, disabled: blocked }} disabled={blocked}
                        onPress={() => {
                          void haptics.select();
                          setFiles((current) => included ? current.filter((entry) => entry.id !== file.id) : [...current, file]);
                        }}
                        style={({ pressed }) => [styles.file, {
                          borderRadius: chipRadius(theme), borderColor: included ? colors.ink : colors.line,
                          backgroundColor: included ? colors.active : pressed ? colors.hover : colors.canvas, opacity: blocked ? 0.4 : 1,
                        }]}>
                        {included ? <Check size={12} strokeWidth={2.4} color={colors.ink} /> : <Paperclip size={12} strokeWidth={2} color={colors.muted} />}
                        <AppText size={theme.scaledType.xs} numberOfLines={1} style={{ color: colors.ink2, fontFamily: uiFont(theme), maxWidth: 180 }}>{file.name}</AppText>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
      {/* The counter keeps its own line so neither it nor "Open draft in {Bot}" truncates beside the buttons. */}
      <View style={[styles.footer, { borderTopColor: colors.line, paddingHorizontal: space["4"], paddingTop: space["3"], paddingBottom: Math.max(insets.bottom, space["3"]), gap: space["2"] }]}>
        <AppText size={theme.scaledType.sm} accessibilityLiveRegion="polite" style={{ color: colors.muted, fontFamily: uiFont(theme) }}>{counter}</AppText>
        <View style={[styles.actions, { gap: space["3"] }]}>
          <PillButton tone="quiet" label={t("common.cancel")} onPress={onClose} />
          <PillButton label={t("bot.openDraftIn", { name })} onPress={open} />
        </View>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  rowBody: { flexDirection: "row", alignItems: "flex-start" },
  check: { width: 22, height: 22, borderWidth: 1.5, alignItems: "center", justifyContent: "center", marginTop: 1 },
  files: { flexDirection: "row", flexWrap: "wrap" },
  file: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, paddingHorizontal: 9, borderWidth: StyleSheet.hairlineWidth },
  footer: { borderTopWidth: StyleSheet.hairlineWidth },
  actions: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap" },
});
