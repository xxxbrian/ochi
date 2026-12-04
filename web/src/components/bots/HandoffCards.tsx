import { useMemo, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Check, CornerDownRight, Paperclip, X } from "lucide-react";
import type { Artifact, Bot, BotDraft, Message } from "../../../../shared/contracts";
import { splitHandoff } from "../../../../shared/botMessages";
import { t, useI18n } from "../../lib/i18n";
import { Modal } from "../Modal";
import { BotAvatar } from "./BotAvatar";
import { plainPreview } from "./SidebarBots";
import "./bots.css";
import "./receipts.css";
import "./handoff.css";

export type HandoffExcerptPreview = { id: string; role: Message["role"]; text: string };

const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";

/** A rare server suggestion under an ordinary Session reply. Nothing moves until the user opens a draft. */
export function HandoffSuggestion({ bot, onOpen, onChoose, onDismiss, onContinueHere }: {
  bot: Bot;
  onOpen: () => void;
  onChoose: () => void;
  onDismiss: () => void;
  onContinueHere: () => void;
}) {
  useI18n();
  const duty = firstLine(bot.description);
  return <section className="handoff-card" aria-label={t("bot.suggestionLabel", { name: bot.name })}>
    <BotAvatar bot={bot} size={32} alive />
    <div className="handoff-card-main">
      <p className="handoff-card-title"><b>{t("bot.handles", { name: bot.name })}</b>{duty && <span>{duty}</span>}</p>
      <div className="handoff-card-actions">
        <button type="button" className="btn primary sm" onClick={onOpen}>{t("bot.openDraft")}</button>
        <button type="button" className="btn ghost sm" onClick={onChoose}>{t("bot.chooseContext")}</button>
        <button type="button" className="btn ghost sm handoff-here" onClick={onContinueHere}>{t("bot.keepHere")}</button>
      </div>
    </div>
    <button type="button" className="icon-btn sm handoff-dismiss" onClick={onDismiss} aria-label={t("bot.dismiss")} title={t("bot.dismiss")}><X className="ic" /></button>
  </section>;
}

/** Choose which recent excerpts and files travel with the draft. */
export function HandoffContextSheet({ bot, messages, request, sessionId, onClose, onOpen }: {
  bot: Bot;
  messages: Message[];
  request: string;
  sessionId: string;
  onClose: () => void;
  onOpen: (draft: BotDraft, excerpts: HandoffExcerptPreview[]) => void;
}) {
  useI18n();
  const [selected, setSelected] = useState<string[]>([]);
  const [files, setFiles] = useState<Artifact[]>([]);
  const [open, setOpen] = useState(true);
  const recent = useMemo(() => messages.filter((message) => !message.id.startsWith("pending-") && message.role !== "system" && (message.content.trim() || message.attachments?.length)).slice(-12), [messages]);
  const count = [selected.length ? t("bot.excerpts", { count: selected.length }) : "", files.length ? t("bot.files", { count: files.length }) : ""].filter(Boolean).join(" · ");
  const toggle = (id: string) => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  return <Modal title={t("bot.chooseContextTitle", { name: bot.name })} onClose={onClose} open={open} className="bot-dialog handoff-sheet"
    footer={<>
      <span className="handoff-count" aria-live="polite">{count || t("bot.nothingSelected")}</span>
      <button type="button" className="btn secondary" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      <button type="button" className="btn primary" onClick={() => {
        const chosen = recent.filter((item) => selected.includes(item.id));
        onOpen({ botId: bot.id, message: request, source_session_id: sessionId, source_message_ids: chosen.map((item) => item.id), files },
          chosen.map((item) => ({ id: item.id, role: item.role, text: splitHandoff(item.content).text })));
      }}>{t("bot.openDraftIn", { name: bot.name })}</button>
    </>}>
    <p className="handoff-intro">{t("bot.selection")}</p>
    <div className="handoff-list">
      {recent.map((message) => {
        const on = selected.includes(message.id);
        return <div key={message.id} className="handoff-row" data-on={on || undefined}>
          {message.content.trim() && <button type="button" role="checkbox" aria-checked={on} className="handoff-pick" onClick={() => toggle(message.id)}>
            <span className="member-check" aria-hidden="true">{on && <Check className="ic" />}</span>
            <span className="handoff-pick-text">
              <b>{message.role === "user" ? t("bot.you") : "Ochi"}</b>
              <span>{plainPreview(splitHandoff(message.content).text)}</span>
            </span>
          </button>}
          {message.attachments?.length ? <div className="handoff-files">
            {message.attachments.map((file) => {
              const picked = files.some((item) => item.id === file.id);
              return <button type="button" key={file.id} className="handoff-file" aria-pressed={picked} disabled={!picked && files.length >= 12}
                onClick={() => setFiles((current) => picked ? current.filter((item) => item.id !== file.id) : [...current, file])}>
                {picked ? <Check className="ic" /> : <Paperclip className="ic" />}<span>{file.name}</span>
              </button>;
            })}
          </div> : null}
        </div>;
      })}
    </div>
  </Modal>;
}

/** Above the Bot composer: which context the draft carries. Tap previews, × drops it. Never sends. */
export function HandoffComposerChip({ title, excerpts, onDrop }: { title?: string; excerpts: HandoffExcerptPreview[]; onDrop: () => void }) {
  useI18n();
  if (!excerpts.length) return null;
  return <div className="composer-chips">
    <span className="composer-chip">
      <CornerDownRight className="ic" />
      <Popover.Root>
        <Popover.Trigger type="button" className="composer-chip-main" aria-label={t("bot.previewContext")}>
          <span>{title ? t("bot.fromSession", { title }) : t("bot.fromChat")}</span>
          <small>· {t("bot.excerpts", { count: excerpts.length })}</small>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner className="pop-positioner" side="top" align="start" sideOffset={8} collisionPadding={8}>
            <Popover.Popup className="pop handoff-preview">
              <div className="handoff-quotes">
                {excerpts.map((excerpt) => <blockquote key={excerpt.id} className="handoff-quote">
                  <b>{excerpt.role === "user" ? t("bot.you") : "Ochi"}</b><span>{excerpt.text}</span>
                </blockquote>)}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      <button type="button" className="icon-btn sm" onClick={onDrop} aria-label={t("bot.dropContext")} title={t("bot.dropContext")}><X className="ic" /></button>
    </span>
  </div>;
}
