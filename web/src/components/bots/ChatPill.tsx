import type { ReactNode } from "react";

/** Rakazo's centred chat header pill: avatar + name; toggles the side panel. */
export function ChatPill({ avatar, name, sub, onClick, expanded, label }: {
  avatar: ReactNode;
  name: string;
  sub?: string;
  onClick: () => void;
  expanded: boolean;
  label: string;
}) {
  return <div className="chat-pill-slot">
    <button type="button" className="chat-pill" onClick={onClick} aria-expanded={expanded} aria-label={label} title={name}>
      {avatar}
      <span className="chat-pill-name">{name}</span>
      {sub && <span className="chat-pill-sub">{sub}</span>}
    </button>
  </div>;
}
