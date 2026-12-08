import {
  Animated,
  AnimatedValue,
  Canvas,
  Easing,
  Path2D,
  Text,
  View,
  effect,
  reduceMotion,
  token,
  type ViewStyle,
} from "nsh";
import { OchiInfo } from "ochi/core";
import { botTokenColors } from "../theme/looks";
import { BOT_AVATAR_EYES, BOT_SHAPE_MAP } from "./botShapes";

export type BotAvatarMood = "static" | "idle" | "running" | "waiting";

export interface BotAvatarProps {
  /** Bot assistant UUID (used for deterministic fallback when `avatar` is unset). */
  botId: string;
  /** Optional stored `"shape:color"` override. */
  avatar?: string | null;
  size?: number;
  /**
   * - `"static"`: lists, rows, drawers (no eye animation).
   * - `"idle"`: chat header / Bot panel (periodic gentle blink).
   * - `"running"`: glancing eyes while the Bot is working.
   * - `"waiting"`: shows a semantic attention dot while awaiting user decision.
   */
  mood?: BotAvatarMood;
  class?: string;
  style?: ViewStyle;
}

const SHAPE_PATH_CACHE = new Map<string, Path2D>();
function shapePath(shapeKey: string): Path2D {
  const key = shapeKey in BOT_SHAPE_MAP ? shapeKey : "orb";
  let cached = SHAPE_PATH_CACHE.get(key);
  if (!cached) {
    cached = new Path2D(BOT_SHAPE_MAP[key] ?? BOT_SHAPE_MAP.orb);
    SHAPE_PATH_CACHE.set(key, cached);
  }
  return cached;
}

/**
 * Rakazo-style shape-and-color Bot avatar with animated bar eyes.
 * Respects reduced motion automatically and keeps Bot body colors in both Mono and Quiet.
 */
export function BotAvatar(props: BotAvatarProps) {
  const size = () => props.size ?? 32;
  const mood = () => props.mood ?? "static";

  const blinkScale = new AnimatedValue(1);
  const glanceX = new AnimatedValue(0);

  effect(() => {
    const currentMood = mood();
    if (reduceMotion() || currentMood === "static") {
      blinkScale.set(1);
      glanceX.set(0);
      return;
    }

    if (currentMood === "running") {
      blinkScale.set(1);
      const anim = Animated.loop(
        Animated.sequence([
          Animated.timing(glanceX, { toValue: -7, duration: 520, easing: Easing.inOut(Easing.cubic) }),
          Animated.delay(450),
          Animated.timing(glanceX, { toValue: 7, duration: 560, easing: Easing.inOut(Easing.cubic) }),
          Animated.delay(450),
          Animated.timing(glanceX, { toValue: 0, duration: 420, easing: Easing.inOut(Easing.cubic) }),
          Animated.delay(600),
        ]),
      );
      anim.start();
      return () => anim.stop();
    }

    glanceX.set(0);
    const blink = Animated.loop(
      Animated.sequence([
        Animated.delay(3400),
        Animated.timing(blinkScale, { toValue: 0.12, duration: 90, easing: Easing.out(Easing.quad) }),
        Animated.timing(blinkScale, { toValue: 1, duration: 130, easing: Easing.in(Easing.quad) }),
      ]),
    );
    blink.start();
    return () => blink.stop();
  });

  const resolved = () => {
    const raw = OchiInfo.resolveBotAvatar(props.botId, props.avatar ?? null);
    const [shape = "orb", color = "blue"] = raw.split(":");
    return { shape, color };
  };

  return (
    <View
      class={`relative ${props.class ?? ""}`}
      style={{
        width: size(),
        height: size(),
        ...props.style,
      }}
    >
      <Canvas
        style={{ width: size(), height: size() }}
        draw={(cx, dim) => {
          const w = dim.width || size();
          const h = dim.height || size();
          const { shape, color } = resolved();
          const colors = botTokenColors(color);

          // Map viewBox "-15 -15 259 259" onto (w, h).
          const scale = Math.min(w, h) / 259;
          cx.save();
          cx.scale(scale, scale);
          cx.translate(15, 15);

          // Body
          cx.fillStyle = colors.body;
          const bodyPath = shapePath(shape);
          cx.fill(bodyPath);

          // White bots get a subtle semantic border ring so they separate on light canvas.
          if (color === "white") {
            cx.strokeStyle = token("border");
            cx.lineWidth = 6;
            cx.stroke(bodyPath);
          }

          // Bar eyes (driven by Animated values natively on the UI thread).
          cx.fillStyle = colors.eye;
          const eyeW = BOT_AVATAR_EYES.width;
          const eyeH = BOT_AVATAR_EYES.height;
          const halfW = eyeW / 2;
          const halfH = eyeH / 2;

          for (const cxEye of [BOT_AVATAR_EYES.leftCx, BOT_AVATAR_EYES.rightCx]) {
            cx.save();
            cx.translate(cxEye, BOT_AVATAR_EYES.cy);
            cx.translate(glanceX, 0);
            cx.scale(1, blinkScale);
            cx.beginPath();
            cx.roundRect(-halfW, -halfH, eyeW, eyeH, BOT_AVATAR_EYES.rx);
            cx.fill();
            cx.restore();
          }

          cx.restore();
        }}
      />
      <If when={mood() === "waiting"}>
        <View
          class="absolute -top-0.5 -right-0.5 rounded-(--radius-pill) border border-canvas bg-warning"
          style={{
            width: Math.max(8, Math.round(size() * 0.28)),
            height: Math.max(8, Math.round(size() * 0.28)),
          }}
        />
      </If>
    </View>
  );
}

// ── GroupAvatar ──────────────────────────────────────────────────────────────

export interface GroupAvatarMember {
  id: string;
  avatar?: string | null;
}

export interface GroupAvatarProps {
  members: readonly GroupAvatarMember[];
  size?: number;
  class?: string;
  style?: ViewStyle;
}

interface LayoutSlot {
  x: "start" | "center" | "end";
  y: "start" | "end";
}

interface ParsedGroupLayout {
  scale: number;
  shown: { member: GroupAvatarMember; slot: LayoutSlot }[];
  more: number;
}

function slotOffset(slot: LayoutSlot, container: number, item: number): { left: number; top: number } {
  const free = Math.max(0, container - item);
  const left = slot.x === "start" ? 0 : slot.x === "center" ? free / 2 : free;
  const top = slot.y === "start" ? 0 : free;
  return { left, top };
}

/**
 * Composite stacked Bot group avatar using Rust's deterministic `OchiInfo.groupAvatarLayout`.
 */
export function GroupAvatar(props: GroupAvatarProps) {
  const size = () => props.size ?? 34;

  const layout = () => JSON.parse(OchiInfo.groupAvatarLayout(JSON.stringify(props.members))) as ParsedGroupLayout;

  return (
    <View
      class={`relative ${props.class ?? ""}`}
      style={{
        width: size(),
        height: size(),
        ...props.style,
      }}
    >
      {layout().shown.map(({ member, slot }) => {
        const itemSize = Math.round(size() * layout().scale);
        const pos = slotOffset(slot, size(), itemSize);
        return (
          <View
            style={{
              position: "absolute",
              left: pos.left,
              top: pos.top,
            }}
          >
            <BotAvatar botId={member.id} avatar={member.avatar} size={itemSize} mood="static" />
          </View>
        );
      })}
      <If when={layout().more > 0}>
        {() => {
          const chipSize = Math.round(size() * layout().scale);
          const pos = slotOffset({ x: "end", y: "end" }, size(), chipSize);
          return (
            <View
              class="items-center justify-center rounded-(--radius-pill) bg-sunken border border-border"
              style={{
                position: "absolute",
                left: pos.left,
                top: pos.top,
                width: chipSize,
                height: chipSize,
              }}
            >
              <Text class="text-[9px] font-mono font-semibold text-ink-2">
                {`+${layout().more}`}
              </Text>
            </View>
          );
        }}
      </If>
    </View>
  );
}
