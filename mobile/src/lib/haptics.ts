import { Platform } from 'react-native';
import {
  AndroidHaptics,
  ImpactFeedbackStyle,
  NotificationFeedbackType,
  impactAsync,
  notificationAsync,
  performAndroidHapticsAsync,
  selectionAsync,
} from 'expo-haptics';

async function safe(fn: () => Promise<void>) {
  try {
    await fn();
  } catch {
    // Unsupported devices or simulators must never block interaction.
  }
}

/**
 * Unified tactile vocabulary for native interactions across iOS and Android.
 * Android uses view haptics so the OS touch-feedback setting is honored.
 */
export const haptics = {
  /** Light tap: send message, starter prompt, jump-to-latest, process toggle, copy. */
  tap() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Virtual_Key);
      else if (Platform.OS === 'ios') await impactAsync(ImpactFeedbackStyle.Light);
    });
  },
  /** Selection tick: picker item, segmented control, look/theme toggle, drawer session select. */
  select() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Clock_Tick);
      else if (Platform.OS === 'ios') await selectionAsync();
    });
  },
  /** Long press: context menu trigger, dictation hold. */
  longPress() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Long_Press);
      else if (Platform.OS === 'ios') await impactAsync(ImpactFeedbackStyle.Medium);
    });
  },
  /** Deliberate confirmation: stop generation, approve permission, submit answer, queue follow-up. */
  confirm() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Confirm);
      else if (Platform.OS === 'ios') await impactAsync(ImpactFeedbackStyle.Medium);
    });
  },
  /** Completion notification: copy/export toast, dictation finish, save completed. */
  success() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Confirm);
      else if (Platform.OS === 'ios') await notificationAsync(NotificationFeedbackType.Success);
    });
  },
  /** Warning/denial: deny permission, cancel dictation, destructive confirm. */
  warning() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Reject);
      else if (Platform.OS === 'ios') await notificationAsync(NotificationFeedbackType.Warning);
    });
  },
  /** Failure notification: send/run error, dictation error, sync error. */
  error() {
    return safe(async () => {
      if (Platform.OS === 'android') await performAndroidHapticsAsync(AndroidHaptics.Reject);
      else if (Platform.OS === 'ios') await notificationAsync(NotificationFeedbackType.Error);
    });
  },
};

/** @deprecated Prefer `haptics.longPress()` or `haptics.select()`. */
export async function selectionHaptic() {
  return haptics.longPress();
}
