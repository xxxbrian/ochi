/*
 * Bot and group avatars for the native client.
 *
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0):
 * apps/mobile/components/bots/bot-avatar.tsx and packages/ui-web group-avatar.tsx.
 * See THIRD_PARTY_NOTICES.md. Changes: Ochi tokens instead of Rakazo colours, and the life is
 * reduced to Ochi's spec (resting blink, busy glance with a 1pt bob, attention dot) on Reanimated.
 */
import { memo, useEffect, useMemo, useRef } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import Svg, { G, Path, Rect } from "react-native-svg";
import {
  BOT_AVATAR_EYES,
  BOT_AVATAR_VIEWBOX,
  BOT_COLOR_KEYS,
  BOT_SHAPES,
  botAvatar,
  groupAvatarLayout,
  type BotAvatarChoice,
} from "../../../shared/botIdentity";
import type { BotColors } from "../../../shared/design/tokens.native";
import { useReducedMotion } from "../lib/reducedMotion";
import { bezier, uiFont, useTokens } from "../ui/Primitives";
import { AppText } from "../components/ScreenChrome";
import type { ResolvedTheme } from "../lib/theme";

const AnimatedRect = Animated.createAnimatedComponent(Rect);
const VIEW_UNITS = Number(BOT_AVATAR_VIEWBOX.split(" ")[2]);
const GLANCE = 9;

/** Anything that carries a bot identity: a full Bot, or a lighter listing row. */
export type BotLike = { id: string; avatar?: string | null };

export function botColors(theme: ResolvedTheme, color: string): BotColors {
  const bots = theme.bots as Record<string, BotColors>;
  return bots[color] ?? bots[BOT_COLOR_KEYS[0]!]!;
}

function channel(value: number) {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

function luminance(color: string) {
  const match = /^#?([0-9a-f]{6})/i.exec(color.trim());
  if (!match) return 0.5;
  const hex = match[1]!;
  return 0.2126 * channel(parseInt(hex.slice(0, 2), 16)) +
    0.7152 * channel(parseInt(hex.slice(2, 4), 16)) +
    0.0722 * channel(parseInt(hex.slice(4, 6), 16));
}

/** A pale body on a pale page (or a dark one on a dark page) gets a hairline so it keeps its silhouette. */
function needsOutline(body: string, page: string) {
  const a = luminance(body);
  const b = luminance(page);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 1.35;
}

export type AvatarLife = "static" | "live";

export const BotAvatar = memo(function BotAvatar({
  bot,
  choice,
  size,
  life = "static",
  busy = false,
  waiting = false,
  page,
}: {
  bot?: BotLike;
  choice?: BotAvatarChoice;
  size: number;
  /** `live` blinks at rest and glances while busy (chat header pill, panel header). */
  life?: AvatarLife;
  busy?: boolean;
  /** The bot waits for the user: a small attention dot at the top end. */
  waiting?: boolean;
  /** The colour behind the avatar, for the attention dot's ring and the pale-body outline. */
  page?: string;
}) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const look = choice ?? (bot ? botAvatar(bot) : { shape: BOT_SHAPES[0]!.key, color: BOT_COLOR_KEYS[0]! });
  const path = (BOT_SHAPES.find((item) => item.key === look.shape) ?? BOT_SHAPES[0]!).path;
  const colors = botColors(theme, look.color);
  const background = page ?? theme.colors.canvas;
  const outline = needsOutline(colors.body, background);
  const lid = useSharedValue(1);
  const glance = useSharedValue(0);
  const bob = useSharedValue(0);
  const moving = life === "live" && !reduced;
  const blinkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!moving) {
      lid.value = 1;
      return;
    }
    let alive = true;
    const schedule = () => {
      blinkTimer.current = setTimeout(() => {
        if (!alive) return;
        lid.value = withSequence(
          withTiming(0.12, { duration: 100, easing: bezier(theme.motion.easeInOut) }),
          withTiming(1, { duration: 220, easing: bezier(theme.motion.easeOut) }),
        );
        schedule();
      }, 4000 + Math.random() * 3000);
    };
    schedule();
    return () => {
      alive = false;
      if (blinkTimer.current) clearTimeout(blinkTimer.current);
      cancelAnimation(lid);
      lid.value = 1;
    };
  }, [moving, lid, theme.motion.easeInOut, theme.motion.easeOut]);
  useEffect(() => {
    cancelAnimation(glance);
    cancelAnimation(bob);
    if (!moving || !busy) {
      glance.value = withTiming(0, { duration: theme.motion.fast });
      bob.value = withTiming(0, { duration: theme.motion.fast });
      return;
    }
    const ease = bezier(theme.motion.easeInOut);
    glance.value = withRepeat(withSequence(
      withTiming(-GLANCE, { duration: 360, easing: ease }),
      withDelay(520, withTiming(GLANCE, { duration: 520, easing: ease })),
      withDelay(520, withTiming(0, { duration: 360, easing: ease })),
      withDelay(380, withTiming(0, { duration: 1 })),
    ), -1);
    bob.value = withRepeat(withSequence(
      withTiming(-1, { duration: 420, easing: ease }),
      withTiming(0, { duration: 420, easing: ease }),
    ), -1);
    return () => {
      cancelAnimation(glance);
      cancelAnimation(bob);
    };
  }, [moving, busy, glance, bob, theme.motion.easeInOut, theme.motion.fast]);
  const eyes = BOT_AVATAR_EYES;
  const eyeProps = (cx: number) => () => {
    "worklet";
    const height = eyes.height * lid.value;
    return { x: cx - eyes.width / 2 + glance.value, y: eyes.cy - height / 2, height };
  };
  const left = useAnimatedProps(eyeProps(eyes.leftCx));
  const right = useAnimatedProps(eyeProps(eyes.rightCx));
  const body = useAnimatedStyle(() => ({ transform: [{ translateY: bob.value }] }));
  const dot = Math.max(6, Math.round(size * 0.18));
  const ring = Math.max(1.5, size / 26);
  return (
    <View style={{ width: size, height: size }} pointerEvents="none">
      <Animated.View style={[{ width: size, height: size }, body]}>
        <Svg width={size} height={size} viewBox={BOT_AVATAR_VIEWBOX}>
          <Path d={path} fill={colors.body}
            stroke={outline ? theme.colors.lineStrong : undefined}
            strokeWidth={outline ? (VIEW_UNITS / size) * 1.25 : 0} />
          <G fill={colors.eye}>
            <AnimatedRect animatedProps={left} width={eyes.width} rx={eyes.rx} x={eyes.leftCx - eyes.width / 2}
              y={eyes.cy - eyes.height / 2} height={eyes.height} />
            <AnimatedRect animatedProps={right} width={eyes.width} rx={eyes.rx} x={eyes.rightCx - eyes.width / 2}
              y={eyes.cy - eyes.height / 2} height={eyes.height} />
          </G>
        </Svg>
      </Animated.View>
      {waiting ? (
        <View style={[styles.dot, {
          width: dot + ring * 2, height: dot + ring * 2, top: -ring, right: -ring,
          borderWidth: ring, borderColor: background, borderRadius: theme.radius.pill,
          backgroundColor: theme.colors.accent,
        }]} />
      ) : null}
    </View>
  );
});

/** Two members on a diagonal, three in a triangle, more as two plus a "+N" chip (Rakazo layout). */
export const GroupAvatar = memo(function GroupAvatar({ members, size, page }: {
  members: readonly BotLike[];
  size: number;
  page?: string;
}) {
  const theme = useTokens();
  const layout = useMemo(() => groupAvatarLayout(members), [members]);
  const inner = Math.round(size * layout.scale);
  const position = (slot: { x: "start" | "center" | "end"; y: "start" | "end" }) => ({
    left: slot.x === "start" ? 0 : slot.x === "end" ? size - inner : (size - inner) / 2,
    top: slot.y === "start" ? 0 : size - inner,
  });
  return (
    <View style={{ width: size, height: size }} pointerEvents="none">
      {layout.shown.map(({ member, slot }) => (
        <View key={member.id} style={[styles.member, position(slot)]}>
          <BotAvatar bot={member} size={inner} page={page} />
        </View>
      ))}
      {layout.more > 0 ? (
        <View style={[styles.member, styles.more, position({ x: "end", y: "end" }), {
          width: inner, height: inner, borderRadius: theme.radius.pill, backgroundColor: theme.colors.hover,
          borderColor: theme.colors.line,
        }]}>
          <AppText numberOfLines={1} style={{ fontSize: Math.max(8, inner * 0.38), lineHeight: Math.max(10, inner * 0.5),
            color: theme.colors.ink2, fontFamily: uiFont(theme, "medium") }}>+{layout.more}</AppText>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  dot: { position: "absolute" },
  member: { position: "absolute" },
  more: { alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth },
});
