import { useId, useMemo, useState } from "react";
import { Check, Search } from "lucide-react";
import type { Bot, BotGroup } from "../../../../shared/contracts";
import { botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { Modal } from "../Modal";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import "./bots.css";

export const GROUP_MIN = 2;
export const GROUP_MAX = 10;

/** Bot rows with an avatar and a check; used by New group and Add bots. */
export function MemberPicker({ bots, selected, onChange, locked = [] }: {
  bots: Bot[];
  selected: string[];
  onChange: (ids: string[]) => void;
  locked?: string[];
}) {
  useI18n();
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? bots.filter((bot) => bot.name.toLowerCase().includes(needle) || bot.description.toLowerCase().includes(needle)) : bots;
  }, [bots, query]);
  return <div className="member-picker">
    {bots.length > 6 && <div className="search-field member-search">
      <Search className="ic" />
      <input className="input" value={query} placeholder={t("bot.filterBots")} aria-label={t("bot.filterBots")} onChange={(event) => setQuery(event.target.value)} />
    </div>}
    <div className="member-list" role="group" aria-label={t("bot.members")}>
      {shown.map((bot) => {
        const on = selected.includes(bot.id);
        const full = !on && selected.length >= GROUP_MAX;
        return <button key={bot.id} type="button" className="member-row" role="checkbox" aria-checked={on} disabled={full || locked.includes(bot.id)}
          onClick={() => onChange(on ? selected.filter((id) => id !== bot.id) : [...selected, bot.id])}>
          <BotAvatar bot={bot} size={36} />
          <span className="member-text"><b>{bot.name}</b>{bot.description && <small>{bot.description}</small>}</span>
          <span className="member-check" aria-hidden="true">{on && <Check className="ic" />}</span>
        </button>;
      })}
    </div>
  </div>;
}

export function GroupDialog({ bots, onClose, onSaved }: { bots: Bot[]; onClose: () => void; onSaved: (group: BotGroup) => void }) {
  useI18n();
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(true);
  const formId = useId();
  const chosen = members.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot));
  const valid = name.trim() && members.length >= GROUP_MIN && members.length <= GROUP_MAX;
  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await botsApi.saveGroup({ name: name.trim(), members });
      onSaved(saved);
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("error.save"));
    } finally {
      setBusy(false);
    }
  }
  return <Modal title={t("bot.newGroup")} onClose={onClose} open={open} className="bot-dialog" dismissible={!busy}
    footer={<>
      <button type="button" className="btn secondary" onClick={() => setOpen(false)} disabled={busy}>{t("common.cancel")}</button>
      <button type="submit" form={formId} className={`btn primary${busy ? " btn-progress" : ""}`} disabled={!valid || busy}>{t("bot.createGroup")}</button>
    </>}>
    <form id={formId} className="bot-profile" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="bot-profile-preview group-preview"><GroupAvatar members={chosen} size={88} /></div>
      <input className="input bot-name-input" value={name} maxLength={80} autoFocus required placeholder={t("bot.groupName")}
        aria-label={t("common.name")} onChange={(event) => setName(event.target.value)} />
      <div className="member-head"><span>{t("bot.membersCount", { count: members.length })}</span><small>{t("bot.chooseMembers", { min: GROUP_MIN, max: GROUP_MAX })}</small></div>
      <MemberPicker bots={bots} selected={members} onChange={setMembers} />
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  </Modal>;
}
