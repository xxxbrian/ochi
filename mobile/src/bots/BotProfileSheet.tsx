/*
 * Create Bot / Edit profile sheet.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0): the create-bot dialog
 * (live avatar preview, shape grid, colour swatches). See THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View, useWindowDimensions } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import {
  BOT_COLOR_KEYS,
  BOT_SHAPES,
  botAvatar,
  formatBotAvatar,
  type BotAvatarChoice,
} from "../../../shared/botIdentity";
import { errorForDisplay, type DisplayError } from "../lib/errors";
import { haptics } from "../lib/haptics";
import { t, useI18n } from "../lib/i18n";
import { Sheet } from "../ui/Sheet";
import { uiFont, useTokens } from "../ui/Primitives";
import { AppText, Button, ErrorNotice } from "../components/ScreenChrome";
import { BotAvatar, botColors } from "./BotAvatar";
import { patchBotDirectory, saveBotProfile, type BotListing } from "./data";

function randomChoice(): BotAvatarChoice {
  return {
    shape: BOT_SHAPES[Math.floor(Math.random() * BOT_SHAPES.length)]!.key,
    // White reads as an empty outline on the light canvas; a first pick starts with a colour.
    color: BOT_COLOR_KEYS[1 + Math.floor(Math.random() * (BOT_COLOR_KEYS.length - 1))]!,
  };
}

export function BotProfileSheet({ visible, bot, onClose, onSaved }: {
  visible: boolean;
  /** Editing an existing Bot; absent creates a new one. */
  bot?: BotListing;
  onClose: () => void;
  onSaved: (bot: BotListing) => void;
}) {
  useI18n();
  const theme = useTokens();
  const { colors, radius, space } = theme;
  const { width } = useWindowDimensions();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [choice, setChoice] = useState<BotAvatarChoice>(randomChoice);
  const [showInstructions, setShowInstructions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  useEffect(() => {
    if (!visible) return;
    setName(bot?.name ?? "");
    setDescription(bot?.description ?? "");
    setInstructions(bot?.instructions ?? "");
    setChoice(bot ? botAvatar(bot) : randomChoice());
    setShowInstructions(Boolean(bot?.instructions));
    setError("");
    setBusy(false);
  }, [visible, bot?.id]);
  const columns = 8;
  const content = Math.min(width, 680) - space["4"] * 2 - 2;
  const cell = Math.max(32, Math.floor((content - (columns - 1) * space["2"]) / columns));
  const shapeSize = Math.min(30, cell - 10);
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await saveBotProfile({
        id: bot?.id, version: bot?.version, name: name.trim(), description: description.trim(),
        instructions: instructions.trim(), avatar: formatBotAvatar(choice),
      });
      patchBotDirectory({ bot: saved });
      void haptics.success();
      onSaved(saved);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.save"));
      void haptics.error();
    } finally {
      setBusy(false);
    }
  }
  const field = useMemo(() => ({
    borderRadius: radius.field,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    backgroundColor: colors.field,
    color: colors.ink,
    fontFamily: theme.uiFonts.regular,
    fontSize: theme.scaledType.prose,
    paddingHorizontal: space["3"],
    paddingVertical: space["3"] - 2,
  }), [colors, radius.field, space, theme.scaledType.prose, theme.uiFonts.regular]);
  return (
    <Sheet visible={visible} title={t(bot ? "bot.editProfile" : "bot.new")} onClose={onClose} height="full">
      <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive"
        contentContainerStyle={{ paddingHorizontal: space["4"], paddingBottom: space["8"], gap: space["5"] }}>
        <View style={[styles.center, { gap: space["3"], paddingTop: space["2"] }]}>
          <BotAvatar choice={choice} size={96} life="live" page={colors.sunken} />
          <TextInput
            value={name}
            onChangeText={setName}
            maxLength={80}
            placeholder={t("bot.namePlaceholder")}
            placeholderTextColor={colors.subtle}
            accessibilityLabel={t("common.name")}
            selectionColor={colors.accent}
            disableFullscreenUI
            autoFocus={!bot}
            returnKeyType="next"
            style={[styles.name, {
              color: colors.ink, fontFamily: uiFont(theme, "semibold"), fontSize: Math.round(theme.scaledType.prose * 1.35),
            }]}
          />
        </View>
        <View style={{ gap: space["2"] }}>
          <AppText muted size={theme.type.sm} weight="medium" accessibilityRole="header">{t("bot.shape")}</AppText>
          <View style={[styles.grid, { gap: space["2"] }]}>
            {BOT_SHAPES.map((shape) => {
              const selected = shape.key === choice.shape;
              return (
                <Pressable key={shape.key} accessibilityRole="radio" accessibilityLabel={`${t("bot.shape")} ${shape.key}`}
                  accessibilityState={{ checked: selected }}
                  onPress={() => { void haptics.select(); setChoice((current) => ({ ...current, shape: shape.key })); }}
                  style={({ pressed }) => [styles.cell, {
                    width: cell, height: cell, borderRadius: radius.md,
                    backgroundColor: selected ? colors.active : pressed ? colors.hover : colors.raised,
                    borderColor: selected ? colors.ink : colors.line,
                  }]}>
                  <BotAvatar choice={{ shape: shape.key, color: choice.color }} size={shapeSize}
                    page={selected ? colors.active : colors.raised} />
                </Pressable>
              );
            })}
          </View>
        </View>
        <View style={{ gap: space["2"] }}>
          <AppText muted size={theme.type.sm} weight="medium" accessibilityRole="header">{t("bot.color")}</AppText>
          <View style={[styles.swatches, { gap: space["2"] + 2 }]}>
            {BOT_COLOR_KEYS.map((key) => {
              const selected = key === choice.color;
              return (
                <Pressable key={key} accessibilityRole="radio" accessibilityLabel={`${t("bot.color")} ${key}`}
                  accessibilityState={{ checked: selected }} hitSlop={4}
                  onPress={() => { void haptics.select(); setChoice((current) => ({ ...current, color: key })); }}
                  style={[styles.swatchRing, { borderRadius: radius.pill, borderColor: selected ? colors.ink : "transparent" }]}>
                  <View style={[styles.swatch, {
                    borderRadius: radius.pill, backgroundColor: botColors(theme, key).body, borderColor: colors.lineStrong,
                  }]} />
                </Pressable>
              );
            })}
          </View>
        </View>
        <View style={{ gap: space["2"] }}>
          <AppText muted size={theme.type.sm} weight="medium">{t("bot.responsibilityPrompt")}</AppText>
          <TextInput value={description} onChangeText={setDescription} multiline maxLength={2000} disableFullscreenUI
            accessibilityLabel={t("bot.description")} placeholderTextColor={colors.subtle} selectionColor={colors.accent}
            style={[field, styles.area]} />
          <AppText muted size={theme.type.xs}>{t("bot.responsibilityHint")}</AppText>
        </View>
        <View style={{ gap: space["2"] }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: showInstructions }}
            onPress={() => setShowInstructions((open) => !open)} style={styles.disclosure} hitSlop={6}>
            {showInstructions ? <ChevronDown size={16} color={colors.muted} /> : <ChevronRight size={16} color={colors.muted} />}
            <AppText muted size={theme.type.sm} weight="medium">{t("bot.instructionsOptional")}</AppText>
          </Pressable>
          {showInstructions ? (
            <TextInput value={instructions} onChangeText={setInstructions} multiline maxLength={32000} disableFullscreenUI
              accessibilityLabel={t("bot.instructions")} placeholderTextColor={colors.subtle} selectionColor={colors.accent}
              style={[field, styles.area, { minHeight: 140 }]} />
          ) : null}
        </View>
        <ErrorNotice error={error} />
        <View style={[styles.footer, { gap: space["2"] }]}>
          <Button secondary onPress={onClose} style={styles.footerButton}>{t("common.cancel")}</Button>
          <Button busy={busy} disabled={!name.trim()} onPress={() => void save()} style={styles.footerButton}>
            {t(bot ? "common.save" : "bot.create")}
          </Button>
        </View>
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center" },
  name: { alignSelf: "stretch", textAlign: "center", minHeight: 44, paddingVertical: 6 },
  grid: { flexDirection: "row", flexWrap: "wrap" },
  cell: { alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth },
  swatches: { flexDirection: "row", flexWrap: "wrap" },
  swatchRing: { padding: 2, borderWidth: 2 },
  swatch: { width: 26, height: 26, borderWidth: StyleSheet.hairlineWidth },
  area: { minHeight: 96, textAlignVertical: "top" },
  disclosure: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32 },
  footer: { flexDirection: "row", justifyContent: "flex-end" },
  footerButton: { minWidth: 112 },
});
