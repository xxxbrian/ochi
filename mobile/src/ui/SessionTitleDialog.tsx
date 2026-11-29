import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, TextInput, View, useWindowDimensions, type TextInputInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated from 'react-native-reanimated';
import { useTheme } from '../providers/AppProvider';
import { resolveTheme } from '../lib/theme';
import { AppText } from '../components/ScreenChrome';
import { LoadingDots } from './Primitives';
import { GlassSurface } from './GlassSurface';
import { useModalTransition } from './useModalTransition';
import { modalOrientations } from './overlayGeometry';

export type SessionTitleDialogProps = {
  visible: boolean;
  title: string;
  onClose: () => void;
  onSave: (title: string) => Promise<void>;
};

export function SessionTitleDialog(props: SessionTitleDialogProps) {
  return Platform.OS === 'ios' ? <NativeTitlePrompt {...props} /> : <TitlePrompt {...props} />;
}

function NativeTitlePrompt({ visible, ...props }: SessionTitleDialogProps) {
  useI18n();
  const { dark } = useTheme();
  const latest = useRef({ ...props, dark });
  latest.current = { ...props, dark };
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const present = (value: string, message?: string) => {
      if (disposed) return;
      // UIKit owns the text field, keyboard avoidance and system glass alert.
      Alert.prompt(t("chat.rename"), message, [
        { text: t("common.cancel"), style: 'cancel', onPress: () => { if (!disposed) latest.current.onClose(); } },
        { text: t("common.confirm"), isPreferred: true, onPress: (input?: string) => {
          if (disposed) return;
          const title = (input ?? '').trim();
          const retry = (error: string) => {
            if (disposed) return;
            // UIAlertController dismisses automatically before the JS save completes.
            timer = setTimeout(() => present(input ?? '', error), 300);
          };
          if (!title) { retry(t("error.emptyTitle")); return; }
          void latest.current.onSave(title).then(() => {
            if (!disposed) latest.current.onClose();
          }).catch((error: unknown) => {
            if (!disposed) retry(errorForDisplay(error, "error.saveRetry").message);
          });
        } },
      ], 'plain-text', value, 'default', { userInterfaceStyle: latest.current.dark ? 'dark' : 'light' });
    };
    timer = setTimeout(() => present(latest.current.title), 0);
    return () => { disposed = true; clearTimeout(timer); };
  }, [visible]);
  return null;
}

function TitlePrompt({ visible, title, onClose, onSave }: SessionTitleDialogProps) {
  useI18n();
  const theme = useTheme();
  const { colors } = theme;
  const resolved = theme.resolvedTheme ?? resolveTheme({ dark: Boolean(theme.dark) });
  const { radius, uiFonts, scaledType } = resolved;
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();
  const compact = viewport.width > viewport.height;
  const [draft, setDraft] = useState(title);
  const [error, setError] = useState<DisplayError>("");
  const [saving, setSaving] = useState(false);
  const input = useRef<TextInputInstance>(null);
  const focusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shown = useRef(visible);
  shown.current = visible;
  const motion = useModalTransition(visible);
  useEffect(() => { if (visible) { setDraft(title); setError(''); } }, [visible, title]);
  useEffect(() => () => clearTimeout(focusTimer.current), [visible]);
  const save = async () => {
    if (!draft.trim() || saving) return;
    setSaving(true);
    setError('');
    try { await onSave(draft.trim()); onClose(); }
    catch (reason) { setError(errorForDisplay(reason, "error.saveRetry")); }
    finally { setSaving(false); }
  };
  return (
    <Modal visible={motion.mounted} transparent animationType="none" supportedOrientations={modalOrientations} statusBarTranslucent navigationBarTranslucent
      onRequestClose={() => { if (!saving) onClose(); }} onShow={() => {
        clearTimeout(focusTimer.current);
        // The Android Dialog must own window focus before its new editor requests the IME.
        if (shown.current) focusTimer.current = setTimeout(() => {
          if (shown.current) input.current?.focus();
        }, 150);
      }}>
      <View style={styles.fill} accessibilityViewIsModal onAccessibilityEscape={() => { if (!saving) onClose(); }}>
      <Animated.View style={[StyleSheet.absoluteFill, motion.backdrop]}>
        <Pressable accessibilityLabel={t("chat.cancelRename")} disabled={saving} onPress={onClose} style={[StyleSheet.absoluteFill, { backgroundColor: resolved.colors.scrim }]} />
      </Animated.View>
      <KeyboardAvoidingView style={styles.fill} behavior="padding" pointerEvents="box-none">
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="none" bounces={false} contentContainerStyle={[styles.center, {
          paddingLeft: insets.left + 20, paddingRight: insets.right + 20,
          paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8,
        }]}>
        <Animated.View style={[styles.dialog, motion.surface]}>
          <GlassSurface style={[styles.panel, { borderRadius: radius.dialog }, compact && { gap: 12, padding: 14 }]}>
            <AppText size={18} weight="medium" style={styles.title}>{t("chat.rename")}</AppText>
            <TextInput ref={input} value={draft} onChangeText={setDraft} selectTextOnFocus editable={!saving} disableFullscreenUI
              accessibilityLabel={t("chat.title")} returnKeyType="done" onSubmitEditing={() => void save()}
              style={[styles.input, { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: resolved.colors.lineStrong, color: colors.text, backgroundColor: colors.hover, fontFamily: uiFonts.regular, fontSize: scaledType.prose }]} />
            {Boolean(error) && <AppText size={13} style={{ color: colors.error }}>{errorText(error)}</AppText>}
            <View style={styles.buttons}>
              <Pressable accessibilityRole="button" onPress={onClose} disabled={saving}
                style={({ pressed }) => [styles.button, { borderRadius: radius.md, backgroundColor: colors.hover, opacity: pressed ? 0.7 : 1 }]}>
                <AppText weight="medium">{t("common.cancel")}</AppText>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={t("common.confirm")} accessibilityState={{ busy: saving, disabled: !draft.trim() || saving }} onPress={() => void save()} disabled={!draft.trim() || saving}
                style={({ pressed }) => [styles.button, { borderRadius: radius.md, backgroundColor: colors.text, opacity: !draft.trim() || pressed ? 0.5 : 1 }]}>
                {saving ? <LoadingDots color={colors.canvas} size={4} /> : <AppText weight="medium" style={{ color: colors.canvas }}>{t("common.confirm")}</AppText>}
              </Pressable>
            </View>
          </GlassSurface>
        </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flexGrow: 1, justifyContent: 'center', alignItems: 'center' },
  dialog: { width: '100%', maxWidth: 350 },
  panel: { padding: 18, gap: 16 },
  title: { textAlign: 'center', marginVertical: 4 },
  input: { height: 48, paddingHorizontal: 16 },
  buttons: { flexDirection: 'row', gap: 10 },
  button: { flex: 1, height: 46, alignItems: 'center', justifyContent: 'center' },
});
