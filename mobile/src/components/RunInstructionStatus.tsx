import { t, useI18n } from "../lib/i18n";
import { memo } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { instructionIssueText, instructionStatusLabel, type InstructionIssue, type InstructionReceipt } from '../../../shared/conversation/instructions';
import { useReducedMotion } from '../lib/reducedMotion';
import { bezier, LoadingDots, uiFont, useTokens } from '../ui/Primitives';
import { AppText } from './ScreenChrome';

export const RunInstructionStatus = memo(function RunInstructionStatus({
  items, error, syncError, retryPending, submitting, onRetry, onRefresh,
}: {
  items: InstructionReceipt[]; error: InstructionIssue | null; syncError: InstructionIssue | null; retryPending: boolean; submitting: boolean;
  onRetry: () => Promise<boolean>; onRefresh: () => Promise<void>;
}) {
  useI18n();
  const theme = useTokens();
  const reduced = useReducedMotion();
  if (!items.length && !error && !syncError) return null;
  const enter = reduced ? undefined : FadeIn.duration(theme.motion.base).easing(bezier(theme.motion.easeOut));
  const exit = reduced ? undefined : FadeOut.duration(theme.motion.fast);
  const label = { fontFamily: uiFont(theme), color: theme.colors.muted };
  return <View style={[styles.outer, { marginHorizontal: theme.space["4"], marginBottom: theme.space["1"] }]} accessibilityLabel={t("chat.instructions")}>
    {items.length > 0 && <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always">
      {items.map((item) => <Animated.View key={item.id} entering={enter} exiting={exit} style={[styles.receipt, {
        gap: theme.space["2"], marginRight: theme.space["2"], paddingHorizontal: theme.space["2"] + 1,
        borderRadius: theme.radius.md, borderColor: theme.colors.line, backgroundColor: theme.colors.raised,
      }]}>
        <AppText size={theme.scaledType.xs} numberOfLines={1} style={[styles.content, { color: theme.colors.ink2, fontFamily: uiFont(theme) }]}>{item.content}</AppText>
        <AppText size={theme.scaledType.xs} accessibilityLiveRegion="polite" style={label}>{instructionStatusLabel(item.status)}</AppText>
      </Animated.View>)}
    </ScrollView>}
    {(error || syncError) && <Animated.View entering={enter} style={[styles.notice, { gap: theme.space["2"] }]}>
      <AppText size={theme.scaledType.xs} style={[label, { flex: 1 }]}>{instructionIssueText(error || syncError)}</AppText>
      {(retryPending || syncError) && <Pressable accessibilityRole="button" accessibilityLabel={t("chat.retryInstructions")}
        accessibilityState={{ busy: submitting, disabled: submitting }}
        disabled={submitting} onPress={() => void (retryPending ? onRetry() : onRefresh())}
        style={({ pressed }) => [styles.retry, { borderRadius: theme.radius.md, paddingHorizontal: theme.space["2"], backgroundColor: pressed ? theme.colors.hover : undefined }]}>
        {submitting
          ? <LoadingDots color={theme.colors.subtle} />
          : <AppText size={theme.scaledType.xs} weight="medium" style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>{t("common.retry")}</AppText>}
      </Pressable>}
    </Animated.View>}
  </View>;
});
const styles = StyleSheet.create({
  outer: {},
  receipt: { flexDirection: 'row', alignItems: 'center', minHeight: 28, maxWidth: 288, borderWidth: StyleSheet.hairlineWidth },
  content: { maxWidth: 208, flexShrink: 1 },
  notice: { flexDirection: 'row', alignItems: 'center' },
  retry: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
});
