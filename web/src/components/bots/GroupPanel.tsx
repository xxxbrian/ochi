import { useState } from "react";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import type { Bot, BotGroup } from "../../../../shared/contracts";
import { botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { Modal } from "../Modal";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import { PanelFrame, PanelSection, type PanelMode } from "./BotPanel";
import { GROUP_MAX, GROUP_MIN, MemberPicker } from "./GroupDialog";

/** Group panel (Rakazo 08b): group avatar, rename, members with responsibilities, add/remove, delete. */
export function GroupPanel({ group, bots, mode, onClose, onSaved, onDeleted, onOpenBot }: {
  group: BotGroup;
  bots: Bot[];
  mode: PanelMode;
  onClose: () => void;
  onSaved: (group: BotGroup) => void;
  onDeleted: () => void;
  onOpenBot: (id: string) => void;
}) {
  useI18n();
  const [page, setPage] = useState<"main" | "add">("main");
  const [name, setName] = useState(group.name);
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState<string[]>(group.members);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const members = group.members.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot));
  async function save(patch: Partial<Pick<BotGroup, "name" | "members">>) {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      onSaved(await botsApi.saveGroup({ id: group.id, version: group.version, name: patch.name ?? group.name, members: patch.members ?? group.members }));
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("error.save"));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const body = page === "add" ? <>
    <div className="member-head"><span>{t("bot.membersCount", { count: adding.length })}</span><small>{t("bot.chooseMembers", { min: GROUP_MIN, max: GROUP_MAX })}</small></div>
    <MemberPicker bots={bots} selected={adding} onChange={setAdding} />
    <div className="rt-actions gp-actions">
      <button type="button" className={`btn primary${busy ? " btn-progress" : ""}`} disabled={busy || adding.length < GROUP_MIN || adding.length > GROUP_MAX}
        onClick={() => void save({ members: adding }).then((saved) => { if (saved) setPage("main"); })}>{t("common.save")}</button>
    </div>
  </> : <>
    <div className="bp-identity">
      <GroupAvatar members={members} size={72} />
      {renaming ? <form className="gp-rename" onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) return;
        void save({ name: name.trim() }).then((saved) => { if (saved) setRenaming(false); });
      }}>
        <input className="input bot-name-input" autoFocus value={name} maxLength={80} aria-label={t("common.name")} onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setName(group.name); setRenaming(false); } }} />
        <button type="submit" className="icon-btn" aria-label={t("common.save")} disabled={busy || !name.trim()}><Check className="ic" /></button>
      </form> : <h2>{group.name}</h2>}
      <p>{t("bot.groupBots", { count: members.length })}</p>
      {!renaming && <button type="button" className="btn secondary sm bp-edit" onClick={() => { setName(group.name); setRenaming(true); }}><Pencil className="ic" />{t("bot.rename")}</button>}
    </div>
    <PanelSection title={t("bot.membersCount", { count: members.length })}>
      <div className="bp-card">
        {members.map((bot) => <div className="bp-row" key={bot.id}>
          <button type="button" className="gp-member" onClick={() => onOpenBot(bot.id)}>
            <BotAvatar bot={bot} size={36} />
            <span className="bp-row-text"><b>{bot.name}</b>{bot.description && <small className="bp-clamp">{bot.description}</small>}</span>
          </button>
          <button type="button" className="icon-btn sm" disabled={busy || members.length <= GROUP_MIN} aria-label={t("bot.removeMember", { name: bot.name })}
            title={members.length <= GROUP_MIN ? t("bot.groupMinimum") : t("bot.removeMember", { name: bot.name })}
            onClick={() => void save({ members: group.members.filter((id) => id !== bot.id) })}><X className="ic" /></button>
        </div>)}
        <button type="button" className="bp-row bp-row-btn bp-add" disabled={group.members.length >= GROUP_MAX} onClick={() => { setAdding(group.members); setPage("add"); }}>
          <span className="bp-row-text"><b>{t("bot.addBots")}</b></span><Plus className="ic" />
        </button>
      </div>
    </PanelSection>
    <div className="bp-danger">
      <button type="button" className="btn danger-ghost" onClick={() => setConfirmDelete(true)}><Trash2 className="ic" />{t("bot.deleteGroup")}</button>
    </div>
  </>;
  return <>
    <PanelFrame mode={mode} label={t("bot.panel", { name: group.name })} title={page === "add" ? t("bot.addBots") : undefined} onClose={onClose}
      pageKey={page} direction={page === "add" ? 1 : -1} onBack={page === "add" ? () => setPage("main") : undefined}>
      {error && <p className="form-error bp-error" role="alert">{error}</p>}
      {body}
    </PanelFrame>
    {confirmDelete && <Modal title={t("bot.deleteConfirm", { name: group.name })} size="small" onClose={() => setConfirmDelete(false)} dismissible={!busy}
      footer={<>
        <button type="button" className="btn secondary" onClick={() => setConfirmDelete(false)} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className={`btn danger${busy ? " btn-progress" : ""}`} disabled={busy} onClick={() => {
          setBusy(true);
          void botsApi.deleteGroup(group.id).then(() => { setConfirmDelete(false); onDeleted(); })
            .catch((reason) => setError(reason instanceof Error ? reason.message : t("error.delete"))).finally(() => setBusy(false));
        }}>{t("common.delete")}</button>
      </>}>
      <p className="dialog-body">{t("bot.deleteGroupBody")}</p>
    </Modal>}
  </>;
}
