import { memo, useState, type ReactNode } from "react";
import { ChevronRight, CornerDownRight } from "lucide-react";
import type { Bot, Message } from "../../../../shared/contracts";
import type { HandoffExcerpt } from "../../../../shared/botMessages";
import { t, useI18n } from "../../lib/i18n";
import { clockTime, separatorTime } from "../../lib/botTime";
import { statusLabel } from "../../lib/router";
import { MarkdownMessage } from "../MarkdownMessage";
import { FileCards } from "../FileCards";
import { BotAvatar } from "./BotAvatar";
import "./receipts.css";

export function DateSeparator({ iso }: { iso: string }) {
  useI18n();
  return <div className="chat-sep" role="separator"><span>{separatorTime(iso)}</span></div>;
}

/** Height + opacity disclosure. Content mounts on first open and stays for the close animation. */
function Reveal({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return <div className="bot-collapse" data-open={open} inert={!open}><div>{mounted ? children : null}</div></div>;
}

function BotName({ bot, fallback }: { bot?: Bot; fallback?: string }) {
  return <>{bot ? <BotAvatar bot={bot} size={18} /> : null}<b>{bot?.name ?? fallback ?? t("bot.anotherBot")}</b></>;
}

/**
 * A translated sentence with the Bot (avatar + name) placed where "{name}" sits, so
 * "Messaged ● Research" and "● Research 已回复" both keep their language's word order.
 */
export function Sentence({ text, bot, params, fallback }: { text: Parameters<typeof t>[0]; bot?: Bot; params?: Record<string, string>; fallback?: string }) {
  const marker = "\u2063";
  const [before, after = ""] = t(text, { ...params, name: marker }).split(marker);
  return <>{before.trim() && <span>{before.trim()}</span>}<BotName bot={bot} fallback={fallback} />{after.trim() && <span>{after.trim()}</span>}</>;
}

function OpenBot({ bot, onOpenBot }: { bot?: Bot; onOpenBot?: (id: string) => void }) {
  if (!bot || !onOpenBot) return null;
  return <button type="button" className="btn ghost sm rc-open" onClick={() => onOpenBot(bot.id)}>{t("bot.open", { name: bot.name })}<ChevronRight className="ic" /></button>;
}

function markdown(id: string, content: string, created: string) {
  return <MarkdownMessage message={{ id, role: "assistant", content, created_at: created }} />;
}

/**
 * Centered meta line (Rakazo "Messaged ● Chief"). With `children` it is a disclosure whose
 * receipt card opens beneath it.
 */
export function MetaLine({ children, detail, live = false, label }: { children: ReactNode; detail?: ReactNode; live?: boolean; label?: string }) {
  useI18n();
  const [open, setOpen] = useState(false);
  if (!detail) return <div className="meta-line" data-live={live || undefined}><span className="meta-in">{children}</span></div>;
  return <div className="meta-line" data-open={open}>
    <button type="button" className="meta-in" aria-expanded={open} aria-label={label} onClick={() => setOpen((value) => !value)}>
      {children}<ChevronRight className="ic meta-chev" />
    </button>
    <Reveal open={open}><div className="rc-card rc-center">{detail}</div></Reveal>
  </div>;
}

/** An incoming peer request in the recipient's chat: never the user's own bubble. */
export const PeerAskedCard = memo(function PeerAskedCard({ message, sender, onOpenBot }: { message: Message; sender?: Bot; onOpenBot?: (id: string) => void }) {
  useI18n();
  const [open, setOpen] = useState(false);
  return <div className="rc-card rc-peer" data-open={open}>
    <button type="button" className="rc-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <span className="rc-who"><Sentence text="bot.asked" bot={sender} /></span>
      <time className="tnum">{clockTime(new Date(message.created_at))}</time>
      <ChevronRight className="ic meta-chev" />
    </button>
    {!open && <p className="rc-preview">{message.content}</p>}
    <Reveal open={open}>
      <div className="rc-body">{markdown(message.id, message.content, message.created_at)}</div>
      <FileCards files={message.attachments} />
      <OpenBot bot={sender} onOpenBot={onOpenBot} />
    </Reveal>
  </div>;
});

/** A peer's result back in the sender's chat: "● Research replied · Completed ›". */
export const PeerReplyReceipt = memo(function PeerReplyReceipt({ message, replier, status, body, onOpenBot }: {
  message: Message; replier?: Bot; status: string; body: string; onOpenBot?: (id: string) => void;
}) {
  useI18n();
  const tone = status === "failed" || status === "interrupted" ? "bad" : status === "cancelled" || status === "expired" ? "muted" : undefined;
  return <MetaLine label={t("bot.showDetails", { name: replier?.name ?? t("bot.anotherBot") })} detail={<>
    {body.trim() ? <div className="rc-body">{markdown(message.id, body, message.created_at)}</div> : <p className="rc-empty">{t("bot.replyEmpty")}</p>}
    <FileCards files={message.attachments} />
    <OpenBot bot={replier} onOpenBot={onOpenBot} />
  </>}>
    <span className="meta-sentence" data-tone={tone}><Sentence text="bot.replied" bot={replier} params={{ status: status === "unknown" ? t("bot.peerStatusUnknown") : statusLabel(status) }} /></span>
  </MetaLine>;
});

/** Outgoing request derived from the run's bot_message_send step. */
export function SentReceipt({ recipient, text, waiting, onOpenBot }: { recipient?: Bot; text: string; waiting: boolean; onOpenBot?: (id: string) => void }) {
  useI18n();
  if (waiting) return <MetaLine live detail={<><div className="rc-body">{markdown(`sent:${text.length}`, text, "")}</div><OpenBot bot={recipient} onOpenBot={onOpenBot} /></>}>
    <Sentence text="bot.waitingFor" bot={recipient} /><span className="meta-dots" aria-hidden="true"><i /><i /><i /></span>
  </MetaLine>;
  return <MetaLine detail={<><div className="rc-body">{markdown(`sent:${text.length}`, text, "")}</div><OpenBot bot={recipient} onOpenBot={onOpenBot} /></>}>
    <Sentence text="bot.messaged" bot={recipient} />
  </MetaLine>;
}

export function RoutineMeta({ message, name }: { message: Message; name?: string }) {
  useI18n();
  return <MetaLine detail={<div className="rc-body">{markdown(message.id, message.content, message.created_at)}</div>}>
    <span>{name ? t("bot.routineMeta", { name, time: clockTime(new Date(message.created_at)) }) : `${t("bot.routine")} · ${clockTime(new Date(message.created_at))}`}</span>
  </MetaLine>;
}

/**
 * The source of a routine result that ran alongside the chat: no prompt turn precedes it, so the
 * reply names its routine and when it ran. The routine's instruction stays private to the run.
 */
export function RoutineResultMeta({ at, name }: { at: string; name?: string }) {
  useI18n();
  const time = clockTime(new Date(at));
  return <MetaLine><span>{name ? t("bot.routineMeta", { name, time }) : `${t("bot.routine")} · ${time}`}</span></MetaLine>;
}

export function GroupOriginMeta({ message, name }: { message: Message; name?: string }) {
  useI18n();
  return <MetaLine detail={<div className="rc-body">{markdown(message.id, message.content, message.created_at)}</div>}>
    <span>{name ? t("bot.fromGroup", { name }) : t("bot.fromAGroup")}</span>
  </MetaLine>;
}

/** The context chip under a handoff turn: "From "Trip ideas" · 2 excerpts ›" with role-labelled quotes. */
export function HandoffContextChip({ title, excerpts, files = 0 }: { title?: string; excerpts: HandoffExcerpt[]; files?: number }) {
  useI18n();
  const [open, setOpen] = useState(false);
  if (!excerpts.length && !files) return null;
  const count = [excerpts.length ? t("bot.excerpts", { count: excerpts.length }) : "", files ? t("bot.files", { count: files }) : ""].filter(Boolean).join(" · ");
  return <div className="handoff-chip-wrap" data-open={open}>
    <button type="button" className="handoff-chip" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <CornerDownRight className="ic" />
      <span className="handoff-chip-text">{title ? t("bot.fromSession", { title }) : t("bot.fromChat")}</span>
      <span className="handoff-chip-count">· {count}</span>
      <ChevronRight className="ic meta-chev" />
    </button>
    <Reveal open={open}>
      <div className="handoff-quotes">
        {excerpts.map((excerpt, index) => <blockquote key={index} className="handoff-quote" data-role={excerpt.role}>
          <b>{excerpt.role === "user" ? t("bot.you") : excerpt.role === "assistant" ? "Ochi" : t("bot.excerptOther")}</b>
          <span>{excerpt.text}</span>
        </blockquote>)}
      </div>
    </Reveal>
  </div>;
}
