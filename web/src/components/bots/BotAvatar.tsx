/*
 * Bot and group avatars.
 * Adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0):
 * packages/ui-web/src/bot-avatar.tsx and group-avatar.tsx. See THIRD_PARTY_NOTICES.md.
 * Changes: shapes and colours come from shared/botIdentity.ts and design tokens; the resting
 * blink, busy glance and attention dot follow Ochi's Bot design spec; no image avatars.
 */
import { memo, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
  BOT_AVATAR_EYES,
  BOT_AVATAR_VIEWBOX,
  BOT_SHAPES,
  botAvatar,
  groupAvatarLayout,
  type BotAvatarChoice,
} from "../../../../shared/botIdentity";
import "./bot-avatar.css";

export type AvatarBot = { id: string; avatar?: string | null };

const reducedQuery = "(prefers-reduced-motion: reduce)";
const subscribeReduced = (change: () => void) => {
  const media = window.matchMedia?.(reducedQuery);
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
};
const reducedSnapshot = () => Boolean(window.matchMedia?.(reducedQuery).matches);
export function useReducedMotion() {
  return useSyncExternalStore(subscribeReduced, reducedSnapshot, () => false);
}

function seedOf(id: string) {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return hash;
}

/** CSS variables that paint one bot's body and eyes; also used by bubbles and names. */
export function botColorVars(choice: Pick<BotAvatarChoice, "color">): CSSProperties {
  return {
    "--av-body": `var(--bot-${choice.color})`,
    "--av-eye": `var(--bot-${choice.color}-eye)`,
  } as CSSProperties;
}

/** The silhouette alone: used by the picker, where it must not blink or carry state. */
export function AvatarArt({ choice, size }: { choice: BotAvatarChoice; size: number }) {
  const path = BOT_SHAPES.find((shape) => shape.key === choice.shape)?.path ?? BOT_SHAPES[0].path;
  const eyes = BOT_AVATAR_EYES;
  return (
    <svg className="bav-svg" viewBox={BOT_AVATAR_VIEWBOX} width={size} height={size} aria-hidden="true" style={botColorVars(choice)}>
      <path className="bav-body" d={path} />
      <g className="bav-eyes">
        <rect x={eyes.leftCx - eyes.width / 2} y={eyes.cy - eyes.height / 2} width={eyes.width} height={eyes.height} rx={eyes.rx} />
        <rect x={eyes.rightCx - eyes.width / 2} y={eyes.cy - eyes.height / 2} width={eyes.width} height={eyes.height} rx={eyes.rx} />
      </g>
    </svg>
  );
}

/**
 * A Bot's identity. Static at rest; `alive` adds the resting blink (header pill, panel), `busy`
 * the working glance, `attention` the dot that says the bot waits for the user.
 */
export const BotAvatar = memo(function BotAvatar({
  bot,
  choice,
  size,
  alive = false,
  busy = false,
  attention = false,
  className = "",
}: {
  bot: AvatarBot;
  /** Overrides the stored look, for live previews. */
  choice?: BotAvatarChoice;
  size: number;
  alive?: boolean;
  busy?: boolean;
  attention?: boolean;
  className?: string;
}) {
  const look = choice ?? botAvatar(bot);
  const reduced = useReducedMotion();
  const [blink, setBlink] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const animate = !reduced;
  useEffect(() => {
    if (!alive || !animate || busy) return;
    const schedule = () => {
      timer.current = setTimeout(() => {
        setBlink((value) => value + 1);
        schedule();
      }, 4000 + Math.random() * 3000);
    };
    schedule();
    return () => clearTimeout(timer.current);
  }, [alive, animate, busy]);
  const seed = seedOf(bot.id);
  return (
    <span
      className={`bav ${className}`.trim()}
      data-busy={busy && animate ? "true" : undefined}
      data-pattern={seed % 4}
      style={{ "--bav-size": `${size}px` } as CSSProperties}
      aria-hidden="true"
    >
      <span className="bav-figure" key={blink} data-blink={blink > 0 && !busy ? "true" : undefined}>
        <AvatarArt choice={look} size={size} />
      </span>
      {attention && <i className="bav-dot" />}
    </span>
  );
});

export type GroupMember = AvatarBot & { name?: string };

/** Rakazo's group mark: two on a diagonal, three in a triangle, more as two plus a count. */
export const GroupAvatar = memo(function GroupAvatar({ members, size, attention = false, className = "" }: {
  members: readonly GroupMember[];
  size: number;
  attention?: boolean;
  className?: string;
}) {
  const layout = groupAvatarLayout(members);
  if (members.length === 1) return <BotAvatar bot={members[0]} size={size} attention={attention} className={className} />;
  const mini = Math.round(size * layout.scale);
  return (
    <span className={`gav ${className}`.trim()} style={{ width: size, height: size } as CSSProperties} aria-hidden="true">
      {layout.shown.map(({ member, slot }, index) => (
        <span key={member.id} className="gav-slot" data-x={slot.x} data-y={slot.y}
          style={{ zIndex: index + 1, width: mini, height: mini, "--gav-center": `${(size - mini) / 2}px` } as CSSProperties}>
          <AvatarArt choice={botAvatar(member)} size={mini} />
        </span>
      ))}
      {layout.more > 0 && <span className="gav-more" style={{ width: mini, height: mini, fontSize: Math.max(9, Math.round(mini * 0.42)) }}>+{layout.more}</span>}
      {members.length === 0 && <span className="gav-empty" />}
      {attention && <i className="bav-dot" />}
    </span>
  );
});
