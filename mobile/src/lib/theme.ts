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

export function resolveTheme({
  dark,
  look = DEFAULT_LOOK,
  density = 'cozy',
  textSize = 100,
}: {
  dark: boolean;
  look?: Look;
  density?: 'compact' | 'cozy' | 'roomy';
  textSize?: number;
}) {
  const mode = dark ? 'dark' : 'light';
  const palette = tokens.palettes[mode][look] ?? tokens.palettes[mode][DEFAULT_LOOK];
  const densityFactor = density === 'compact' ? 0.88 : density === 'roomy' ? 1.12 : 1;
  const fontScale = Number.isFinite(textSize) ? Math.max(0.85, Math.min(1.25, textSize / 100)) : 1;
  const scaled = (value: number) => Math.round(value * fontScale * 10) / 10;
  const spaced = (value: number) => Math.round(value * densityFactor);
  const uiFonts =
    palette.type.uiFamily === 'mono'
      ? { regular: fonts.monoRegular, medium: fonts.monoMedium, semibold: fonts.monoSemibold }
      : { regular: fonts.regular, medium: fonts.medium, semibold: fonts.semibold };
  return {
    dark,
    look,
    density,
    textSize,
    fontScale,
    densityFactor,
    ...palette,
    scaledType: {
      xs: scaled(palette.type.xs),
      sm: scaled(palette.type.sm),
      ui: scaled(palette.type.ui),
      prose: scaled(palette.type.prose),
      proseLineHeight: scaled(palette.type.proseLineHeight),
    },
    scaledControl: {
      row: Math.max(36, spaced(palette.control.row)),
      rowLg: Math.max(44, spaced(palette.control.rowLg)),
      compact: Math.max(28, spaced(palette.control.compact)),
      normal: Math.max(36, spaced(palette.control.normal)),
      touch: Math.max(44, palette.control.touch),
    },
    uiFonts,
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
