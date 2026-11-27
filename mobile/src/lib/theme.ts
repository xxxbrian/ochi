import { Platform } from 'react-native';
import nativeTokens from '../../../shared/design/tokens.native.json';
import type { Look, NativePalette, NativeTokens } from '../../../shared/design/tokens.native';

export type ThemePreference = 'system' | 'light' | 'dark';
export type { Look, NativePalette, NativeTokens };
export type {
  CubicBezier,
  FileTileKind,
  GlassMaterial,
  NativeColors,
  NativeControl,
  NativeLookFlags,
  NativeMotion,
  NativeRadius,
  NativeShadows,
  NativeSpace,
  NativeTypography,
  NativeUserMessage,
  SpringConfig,
  SyntaxColors,
  ThemeMode,
  TileColors,
  ToolTileFamily,
} from '../../../shared/design/tokens.native';

export const tokens = nativeTokens as NativeTokens;

export const DEFAULT_LOOK: Look = tokens.defaultLook;

export const fonts = {
  regular: 'Geist_400Regular',
  medium: 'Geist_500Medium',
  semibold: 'Geist_600SemiBold',
  monoRegular: 'GeistMono_400Regular',
  monoMedium: 'GeistMono_500Medium',
  monoSemibold: 'GeistMono_600SemiBold',
  mono: Platform.OS === 'ios' ? 'SFMono-Regular' : 'monospace',
} as const;

export function resolveTheme({ dark, look = DEFAULT_LOOK }: { dark: boolean; look?: Look }) {
  const mode = dark ? 'dark' : 'light';
  const palette = tokens.palettes[mode][look] ?? tokens.palettes[mode][DEFAULT_LOOK];
  return {
    dark,
    look,
    ...palette,
    fonts,
  };
}

export type ResolvedTheme = ReturnType<typeof resolveTheme>;

// Transitional projection preserving existing mobile role names while routing all values through tokens.native.json.
export function themeColors(dark: boolean, look: Look = DEFAULT_LOOK) {
  const { colors, shadow } = resolveTheme({ dark, look });
  return {
    look,
    canvas: colors.canvas,
    surface: colors.sunken,
    raised: colors.raised,
    input: colors.field,
    hover: colors.hover,
    border: colors.line,
    text: colors.ink,
    muted: colors.muted,
    subtle: colors.subtle,
    error: colors.danger,
    success: colors.success,
    glass: colors.glass,
    shadow,
  };
}

export type Colors = ReturnType<typeof themeColors>;
