import { useId, useState, type CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import type { Bot } from "../../../../shared/contracts";
import { BOT_COLOR_KEYS, BOT_SHAPES, botAvatar, formatBotAvatar, type BotAvatarChoice } from "../../../../shared/botIdentity";
import { botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { Modal } from "../Modal";
import { AvatarArt, BotAvatar } from "./BotAvatar";
import "./bots.css";

function randomChoice(): BotAvatarChoice {
  const pick = <T,>(items: readonly T[]) => items[Math.floor(Math.random() * items.length)];
  return { shape: pick(BOT_SHAPES).key, color: pick(BOT_COLOR_KEYS) };
}

/** Shape grid (eight per row) and colour swatches for a Bot's avatar. */
export function AvatarPicker({ value, onChange }: { value: BotAvatarChoice; onChange: (patch: Partial<BotAvatarChoice>) => void }) {
  useI18n();
  return <>
    <div className="bot-shapes" role="radiogroup" aria-label={t("bot.shape")}>
      {BOT_SHAPES.map((shape, index) => <button key={shape.key} type="button" role="radio" className="bot-shape"
        aria-checked={value.shape === shape.key} aria-label={t("bot.shapeN", { n: index + 1 })} onClick={() => onChange({ shape: shape.key })}>
        <AvatarArt choice={{ shape: shape.key, color: value.color }} size={30} />
      </button>)}
    </div>
    <div className="bot-swatches" role="radiogroup" aria-label={t("bot.color")}>
      {BOT_COLOR_KEYS.map((color) => <button key={color} type="button" role="radio" className="bot-swatch" aria-checked={value.color === color}
        aria-label={t(`bot.color.${color}` as Parameters<typeof t>[0])} style={{ "--sw": `var(--bot-${color})` } as CSSProperties}
        onClick={() => onChange({ color })} />)}
    </div>
  </>;
}

/**
 * New Bot (Rakazo 03) and Edit profile: live avatar, centred name, shape grid, colours,
 * responsibilities and optional instructions. Nothing saves until the primary button.
 */
export function BotProfileDialog({ bot, onClose, onSaved }: {
  bot?: Bot;
  onClose: () => void;
  onSaved: (bot: Bot) => void;
}) {
  useI18n();
  const [name, setName] = useState(bot?.name ?? "");
  const [description, setDescription] = useState(bot?.description ?? "");
  const [instructions, setInstructions] = useState(bot?.instructions ?? "");
  const [choice, setChoice] = useState<BotAvatarChoice>(() => bot ? botAvatar(bot) : randomChoice());
  const [showInstructions, setShowInstructions] = useState(Boolean(bot?.instructions));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(true);
  const formId = useId();
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await botsApi.save({ id: bot?.id, version: bot?.version, name: name.trim(), description: description.trim(),
        instructions: instructions.trim(), avatar: formatBotAvatar(choice) });
      onSaved(saved);
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("error.save"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={t(bot ? "bot.editProfile" : "bot.new")} onClose={onClose} open={open} className="bot-dialog" dismissible={!busy}
      footer={<>
        <button type="button" className="btn secondary" onClick={() => setOpen(false)} disabled={busy}>{t("common.cancel")}</button>
        <button type="submit" form={formId} className={`btn primary${busy ? " btn-progress" : ""}`} disabled={busy || !name.trim()}>
          {busy ? t("common.saving") : t(bot ? "common.save" : "bot.create")}
        </button>
      </>}>
      <form id={formId} className="bot-profile" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <div className="bot-profile-preview"><BotAvatar bot={bot ?? { id: "new" }} choice={choice} size={96} alive /></div>
        <input className="input bot-name-input" value={name} maxLength={80} autoFocus={!bot} required
          placeholder={t("bot.namePlaceholder")} aria-label={t("common.name")} onChange={(event) => setName(event.target.value)} />
        <AvatarPicker value={choice} onChange={(patch) => setChoice((current) => ({ ...current, ...patch }))} />
        <label className="bot-field">
          <span>{t("bot.responsibilityPrompt")}</span>
          <textarea className="textarea" rows={3} maxLength={2000} value={description} placeholder={t("bot.responsibilityPlaceholder")}
            onChange={(event) => setDescription(event.target.value)} />
          <small>{t("bot.responsibilityHint")}</small>
        </label>
        <div className="bot-disclosure" data-open={showInstructions}>
          <button type="button" className="bot-disclosure-head" aria-expanded={showInstructions} onClick={() => setShowInstructions((value) => !value)}>
            <ChevronRight className="ic" />{t("bot.instructionsOptional")}
          </button>
          <div className="bot-collapse" data-open={showInstructions} inert={!showInstructions}><div>
            <textarea className="textarea" rows={5} maxLength={32000} value={instructions} aria-label={t("bot.instructions")}
              placeholder={t("bot.instructionsPlaceholder")} onChange={(event) => setInstructions(event.target.value)} />
          </div></div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}
