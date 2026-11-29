import { createContext, useContext, useEffect, useRef, useState, type PropsWithChildren, type ReactNode, type RefObject } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View, type ViewInstance, type ViewProps } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { useReducedMotion } from '../lib/reducedMotion';
import { useTheme } from '../providers/AppProvider';
import { themeColors, tokens } from '../lib/theme';

const BlurTarget = createContext<RefObject<ViewInstance | null> | undefined>(undefined);

export function BlurScene({ children, overlay, style, blurEnabled = true }: PropsWithChildren<{ overlay?: ReactNode; style?: ViewProps['style']; blurEnabled?: boolean }>) {
  const target = useRef<ViewInstance>(null);
  return (
    <BlurTarget.Provider value={blurEnabled ? target : undefined}>
      <View style={[styles.scene, style]}>
        {/* Live Android sampling re-draws the native transcript on every frame. */}
        {blurEnabled ? <BlurTargetView ref={target} style={styles.scene}>{children}</BlurTargetView> : <View style={styles.scene}>{children}</View>}
        {overlay}
      </View>
    </BlurTarget.Provider>
  );
}

export function GlassSurface({ children, style, interactive = false, colorScheme, ...props }: ViewProps & { interactive?: boolean; colorScheme?: 'light' | 'dark' }) {
  const theme = useTheme();
  const dark = colorScheme ? colorScheme === 'dark' : theme.dark;
  // A forced scheme keeps the active look; only light/dark flips.
  const colors = colorScheme ? themeColors(dark, theme.colors.look) : theme.colors;
  const pill = tokens.palettes[dark ? 'dark' : 'light'][colors.look].radius.pill;
  const target = useContext(BlurTarget);
  const [reducedTransparency, setReducedTransparency] = useState(false);
  const reducedMotion = useReducedMotion();
  const scale = useSharedValue(1);
  const pressStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  useEffect(() => {
    void AccessibilityInfo.isReduceTransparencyEnabled().then(setReducedTransparency);
    const subscription = AccessibilityInfo.addEventListener('reduceTransparencyChanged', setReducedTransparency);
    return () => subscription.remove();
  }, []);

  if (Platform.OS === 'ios' && isLiquidGlassAvailable() && !reducedTransparency) {
    return <GlassView {...props} style={[styles.glass, { borderRadius: pill }, style]} glassEffectStyle="regular" colorScheme={dark ? 'dark' : 'light'} isInteractive={interactive}>{children}</GlassView>;
  }

  const canBlur = !reducedTransparency && (Platform.OS === 'ios' || (Platform.OS === 'android' && Boolean(target)));
  const settle = (value: number) => {
    if (interactive && !reducedMotion) scale.value = withSpring(value, tokens.springs.press);
  };
  return (
    <Animated.View {...props} onTouchStart={(event) => { settle(1.035); props.onTouchStart?.(event); }} onTouchEnd={(event) => { settle(1); props.onTouchEnd?.(event); }} onTouchCancel={(event) => { settle(1); props.onTouchCancel?.(event); }} style={[styles.glass, { borderRadius: pill, backgroundColor: reducedTransparency || !canBlur ? colors.raised : colors.glass.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.glass.border, boxShadow: colors.glass.shadow }, style, pressStyle]}>
      {canBlur && <BlurView pointerEvents="none" style={StyleSheet.absoluteFill} blurTarget={target} blurMethod="dimezisBlurViewSdk31Plus" tint={dark ? 'dark' : 'light'} intensity={55} />}
      {canBlur && !dark && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.glass.lightVeil }]} />}
      {/* A bright sampled image must not wash out Android's dark material. */}
      {canBlur && Platform.OS === 'android' && dark && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.glass.androidDarkVeil }]} />}
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({ scene: { flex: 1 }, glass: { overflow: 'hidden' } });
