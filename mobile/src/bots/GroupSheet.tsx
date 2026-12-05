/*
 * New group / edit group members sheet.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0): the new-group member picker
 * with a live group avatar. See THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Check, Users } from "lucide-react-native";
import { botsApi } from "../lib/api";
import { errorForDisplay, type DisplayError } from "../lib/errors";
import { haptics } from "../lib/haptics";
import { t, useI18n } from "../lib/i18n";
import { Sheet } from "../ui/Sheet";
import { uiFont, useTokens } from "../ui/Primitives";
import { AppText, Button, ErrorNotice } from "../components/ScreenChrome";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import { patchBotDirectory, type BotListing, type GroupListing } from "./data";
import { firstLine } from "./format";

export function GroupSheet({ visible, group, bots, onClose, onSaved }: {
  visible: boolean;
  group?: GroupListing;
  bots: readonly BotListing[];
  onClose: () => void;
  onSaved: (group: GroupListing) => void;
}) {
  useI18n();
  const theme = useTokens();
  const { colors, radius, space } = theme;
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  useEffect(() => {
    if (!visible) return;
    setName(group?.name ?? "");
    setMembers(group?.members ?? []);
    setError("");
    setBusy(false);
  }, [visible, group?.id]);
  const chosen = useMemo(() => members.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is BotListing => Boolean(bot)),
    [members, bots]);
  const valid = Boolean(name.trim()) && members.length >= 2 && members.length <= 10;
  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await botsApi.saveGroup({ id: group?.id, version: group?.version, name: name.trim(), members });
      patchBotDirectory({ group: saved });
      void haptics.success();
      onSaved(saved);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.save"));
      void haptics.error();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet visible={visible} title={t(group ? "bot.members" : "bot.newGroup")} onClose={onClose} height="full">
      <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive"
        contentContainerStyle={{ paddingHorizontal: space["4"], paddingBottom: space["8"], gap: space["4"] }}>
        <View style={[styles.center, { gap: space["3"], paddingTop: space["2"] }]}>
          {chosen.length ? <GroupAvatar members={chosen} size={72} page={colors.sunken} /> : (
            // Nothing picked yet: a quiet outline holds the preview's place instead of an empty gap.
            <View accessible={false} style={[styles.empty, { borderColor: colors.lineStrong, borderRadius: theme.radius.pill }]}>
              <Users size={28} strokeWidth={1.6} color={colors.subtle} />
            </View>
          )}
          <TextInput value={name} onChangeText={setName} maxLength={80} placeholder={t("bot.groupName")}
            placeholderTextColor={colors.subtle} accessibilityLabel={t("bot.groupName")} selectionColor={colors.accent}
            disableFullscreenUI style={[styles.name, { color: colors.ink, fontFamily: uiFont(theme, "semibold"),
              fontSize: Math.round(theme.scaledType.prose * 1.25) }]} />
        </View>
        <AppText muted size={theme.type.sm} weight="medium">{t("bot.chooseMembers")}</AppText>
        <View style={[styles.list, { backgroundColor: colors.raised, borderRadius: radius.panel, borderColor: colors.line }]}>
          {bots.map((bot, index) => {
            const selected = members.includes(bot.id);
            const full = !selected && members.length >= 10;
            return (
              <Pressable key={bot.id} accessibilityRole="checkbox" accessibilityLabel={bot.name}
                accessibilityState={{ checked: selected, disabled: full }} disabled={full}
                onPress={() => {
                  void haptics.select();
                  setMembers((current) => selected ? current.filter((id) => id !== bot.id) : [...current, bot.id]);
                }}
                style={({ pressed }) => [styles.member, {
                  gap: space["3"], paddingHorizontal: space["4"], paddingVertical: space["3"] - 2,
                  backgroundColor: pressed ? colors.hover : undefined, opacity: full ? 0.45 : 1,
                  borderBottomWidth: index === bots.length - 1 ? 0 : StyleSheet.hairlineWidth, borderBottomColor: colors.line,
                }]}>
                <BotAvatar bot={bot} size={36} page={colors.raised} />
                <View style={styles.memberText}>
                  <AppText numberOfLines={1} weight="medium" size={theme.type.ui + 1}>{bot.name}</AppText>
                  {bot.description ? <AppText numberOfLines={1} muted size={theme.type.sm}>{firstLine(bot.description)}</AppText> : null}
                </View>
                <View style={[styles.check, {
                  borderRadius: radius.pill, borderColor: selected ? colors.accent : colors.lineStrong,
                  backgroundColor: selected ? colors.accent : "transparent",
                }]}>
                  {selected ? <Check size={14} strokeWidth={2.6} color={colors.accentInk} /> : null}
                </View>
              </Pressable>
            );
          })}
        </View>
        <ErrorNotice error={error} />
        <View style={[styles.footer, { gap: space["2"] }]}>
          <Button secondary onPress={onClose} style={styles.footerButton}>{t("common.cancel")}</Button>
          <Button busy={busy} disabled={!valid} onPress={() => void save()} style={styles.footerButton}>
            {t(group ? "common.save" : "bot.create")}
          </Button>
        </View>
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  empty: { width: 72, height: 72, borderWidth: 1.5, borderStyle: "dashed", alignItems: "center", justifyContent: "center" },
  center: { alignItems: "center" },
  name: { alignSelf: "stretch", textAlign: "center", minHeight: 44, paddingVertical: 6 },
  list: { overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  member: { flexDirection: "row", alignItems: "center", minHeight: 56 },
  memberText: { flex: 1, minWidth: 0 },
  check: { width: 22, height: 22, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  footer: { flexDirection: "row", justifyContent: "flex-end" },
  footerButton: { minWidth: 112 },
});
