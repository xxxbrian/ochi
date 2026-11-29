import * as SecureStore from 'expo-secure-store';
import { DEFAULT_LOOK, type Look, type ThemePreference } from './theme';

export type Density = 'compact' | 'cozy' | 'roomy';

export type AppearancePrefs = {
  theme: ThemePreference;
  look: Look;
  density: Density;
  textSize: number; // 85..125 (percentage)
  reduceMotion: boolean;
};

export const DEFAULT_APPEARANCE: AppearancePrefs = {
  theme: 'system',
  look: DEFAULT_LOOK,
  density: 'cozy',
  textSize: 100,
  reduceMotion: false,
};

const KEYS = {
  theme: 'ochi.theme.v1',
  look: 'ochi.look.v1',
  density: 'ochi.density.v1',
  textSize: 'ochi.textSize.v1',
  reduceMotion: 'ochi.reduceMotion.v1',
} as const;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isLook(value: unknown): value is Look {
  return value === 'mono' || value === 'quiet';
}

export function isDensity(value: unknown): value is Density {
  return value === 'compact' || value === 'cozy' || value === 'roomy';
}

export function clampTextSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.textSize;
  const stepped = Math.round(value / 5) * 5;
  return Math.max(85, Math.min(125, stepped));
}

export async function loadAppearancePrefs(): Promise<AppearancePrefs> {
  const [themeRaw, lookRaw, densityRaw, textSizeRaw, reduceRaw] = await Promise.all([
    SecureStore.getItemAsync(KEYS.theme).catch(() => null),
    SecureStore.getItemAsync(KEYS.look).catch(() => null),
    SecureStore.getItemAsync(KEYS.density).catch(() => null),
    SecureStore.getItemAsync(KEYS.textSize).catch(() => null),
    SecureStore.getItemAsync(KEYS.reduceMotion).catch(() => null),
  ]);
  const parsedSize = textSizeRaw ? Number(textSizeRaw) : NaN;
  return {
    theme: isThemePreference(themeRaw) ? themeRaw : DEFAULT_APPEARANCE.theme,
    look: isLook(lookRaw) ? lookRaw : DEFAULT_APPEARANCE.look,
    density: isDensity(densityRaw) ? densityRaw : DEFAULT_APPEARANCE.density,
    textSize: Number.isFinite(parsedSize) ? clampTextSize(parsedSize) : DEFAULT_APPEARANCE.textSize,
    reduceMotion: reduceRaw === '1' || reduceRaw === 'true',
  };
}

export function saveThemePref(value: ThemePreference): void {
  void SecureStore.setItemAsync(KEYS.theme, value).catch(() => undefined);
}

export function saveLookPref(value: Look): void {
  void SecureStore.setItemAsync(KEYS.look, value).catch(() => undefined);
}

export function saveDensityPref(value: Density): void {
  void SecureStore.setItemAsync(KEYS.density, value).catch(() => undefined);
}

export function saveTextSizePref(value: number): void {
  void SecureStore.setItemAsync(KEYS.textSize, String(clampTextSize(value))).catch(() => undefined);
}

export function saveReduceMotionPref(value: boolean): void {
  void SecureStore.setItemAsync(KEYS.reduceMotion, value ? '1' : '0').catch(() => undefined);
}

export function saveAllAppearancePrefs(prefs: AppearancePrefs): void {
  saveThemePref(prefs.theme);
  saveLookPref(prefs.look);
  saveDensityPref(prefs.density);
  saveTextSizePref(prefs.textSize);
  saveReduceMotionPref(prefs.reduceMotion);
}
