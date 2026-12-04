import { useEffect, useState, type CSSProperties } from "react";
import { Archive, ChevronRight, MoreHorizontal, Plus, Settings, MessageCircle, Users } from "lucide-react";
import type { Bot, BotGroup } from "../../../shared/contracts";
import { botsApi } from "../lib/api";
import { t, useI18n } from "../lib/i18n";
import { listTime } from "../lib/botTime";
import { MobileMenuButton } from "../components/Sidebar";
import { ActionMenu, MenuAction, MenuSeparator } from "../components/ui/Menu";
import { toast } from "../components/ui/Toast";
import { BotAvatar, GroupAvatar } from "../components/bots/BotAvatar";
import { botPreview, groupMembers, plainPreview } from "../components/bots/SidebarBots";
import "../components/bots/bots.css";

type Props = {
  bots: Bot[];
  groups: BotGroup[];
  loaded: boolean;
  onMenu: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onOpenBot: (id: string) => void;
  onOpenSettings: (id: string) => void;
  onOpenGroup: (id: string) => void;
  onChanged: (bot: Bot) => void;
};

/** Three real avatars in palette colours: the empty directory's invitation, never fake rows. */
const SAMPLE = [
  { id: "sample-a", avatar: "puff:orange" },
  { id: "sample-b", avatar: "drop:yellow" },
  { id: "sample-c", avatar: "cloud:violet" },
];

export default function BotsPage({ bots, groups, loaded, onMenu, onCreateBot, onCreateGroup, onOpenBot, onOpenSettings, onOpenGroup, onChanged }: Props) {
  useI18n();
  const [archived, setArchived] = useState<Bot[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [restoring, setRestoring] = useState("");
  useEffect(() => {
    const request = new AbortController();
    void botsApi.list(true, request.signal).then((items) => {
      if (!request.signal.aborted) setArchived(items.filter((item) => item.archived_at));
    }).catch(() => { if (!request.signal.aborted) setArchived([]); });
    return () => request.abort();
  }, [bots.length]);
  async function setArchivedState(bot: Bot, archive: boolean) {
    setRestoring(bot.id);
    try {
      const saved = await botsApi.save({ id: bot.id, version: bot.version, name: bot.name, description: bot.description, instructions: bot.instructions, archived: archive });
      onChanged(saved);
      setArchived((current) => archive ? [...(current ?? []), saved] : (current ?? []).filter((item) => item.id !== bot.id));
      toast(t(archive ? "bot.archivedToast" : "bot.restoredToast", { name: bot.name }), { icon: "check" });
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : t("error.save"), { icon: "info" });
    } finally {
      setRestoring("");
    }
  }
  const sorted = [...bots].sort((a, b) => (Date.parse(b.last_activity_at ?? "") || 0) - (Date.parse(a.last_activity_at ?? "") || 0) || a.name.localeCompare(b.name));
  const empty = loaded && bots.length === 0;
  return <main className="workspace-page bots-page">
    <header className="chat-header">
      <MobileMenuButton onClick={onMenu} />
      <h1>{t("bot.title")}</h1>
      <span className="grow" />
      {!empty && <button type="button" className="btn primary" onClick={onCreateBot}><Plus className="ic" />{t("bot.new")}</button>}
    </header>
    <div className="workspace-page-scroll"><div className="page-column bots-dir">
      {!loaded ? <div className="bots-skel" role="status" aria-label={t("status.loading")}>
        {[64, 48, 72].map((width) => <div key={width} className="dir-row"><span className="skel circle" style={{ width: 40, height: 40 }} /><span className="dir-text"><span className="skel line" style={{ width: `${width / 2}%` }} /><span className="skel line" style={{ width: `${width}%` }} /></span></div>)}
      </div> : empty ? <div className="bots-empty">
        <div className="bots-empty-cluster" aria-hidden="true">
          {SAMPLE.map((sample, index) => <span key={sample.id} style={{ "--n": index } as CSSProperties}><BotAvatar bot={sample} size={index === 1 ? 64 : 48} alive /></span>)}
        </div>
        <h2>{t("bot.emptyTitle")}</h2>
        <p>{t("bot.emptyBody")}</p>
        <button type="button" className="btn primary lg" onClick={onCreateBot}><Plus className="ic" />{t("bot.new")}</button>
      </div> : <>
        <section className="dir-sec" aria-label={t("bot.title")}>
          <div className="dir-list">
            {sorted.map((bot) => {
              const preview = botPreview(bot);
              return <div className="dir-row" key={bot.id} data-state={preview.state}>
                <button type="button" className="dir-main" onClick={() => onOpenBot(bot.id)}>
                  <BotAvatar bot={bot} size={40} attention={preview.state === "waiting"} />
                  <span className="dir-text">
                    <span className="dir-top"><b>{bot.name}</b><time className="tnum">{listTime(bot.last_activity_at)}</time></span>
                    <span className="dir-sub">{preview.state === "idle" ? plainPreview(bot.description) || t("bot.noDuties") : preview.text}</span>
                  </span>
                </button>
                <ActionMenu className="icon-btn sm dir-more" label={t("bot.manage", { name: bot.name })} trigger={<MoreHorizontal className="ic" />}>
                  <MenuAction onClick={() => onOpenBot(bot.id)}><MessageCircle className="ic" />{t("bot.openChat")}</MenuAction>
                  <MenuAction onClick={() => onOpenSettings(bot.id)}><Settings className="ic" />{t("bot.settings")}</MenuAction>
                  <MenuSeparator />
                  <MenuAction danger onClick={() => void setArchivedState(bot, true)}><Archive className="ic" />{t("bot.archive")}</MenuAction>
                </ActionMenu>
              </div>;
            })}
          </div>
        </section>
        <section className="dir-sec">
          <div className="dir-sec-h"><h2>{t("bot.groups")}</h2>
            <button type="button" className="btn ghost sm" disabled={bots.length < 2} title={bots.length < 2 ? t("bot.groupMembers") : undefined} onClick={onCreateGroup}><Plus className="ic" />{t("bot.newGroup")}</button>
          </div>
          {groups.length ? <div className="dir-list">
            {groups.map((group) => {
              const members = groupMembers(group, bots);
              return <div className="dir-row" key={group.id}>
                <button type="button" className="dir-main" onClick={() => onOpenGroup(group.id)}>
                  <GroupAvatar members={members} size={40} attention={Boolean(group.waiting)} />
                  <span className="dir-text">
                    <span className="dir-top"><b>{group.name}</b><time className="tnum">{listTime(group.last_activity_at)}</time></span>
                    <span className="dir-sub">{members.map((bot) => bot.name).join(", ")}</span>
                  </span>
                </button>
                <ChevronRight className="ic dir-chev" aria-hidden="true" />
              </div>;
            })}
          </div> : <p className="dir-empty"><Users className="ic" />{t(bots.length < 2 ? "bot.needTwoBots" : "bot.groupsEmpty")}</p>}
        </section>
      </>}
      {archived && archived.length > 0 && <section className="dir-sec dir-archived" data-open={showArchived}>
        <button type="button" className="dir-sec-h dir-toggle" aria-expanded={showArchived} onClick={() => setShowArchived((value) => !value)}>
          <h2>{t("bot.archivedSection")}</h2><span className="dir-count tnum">{archived.length}</span><ChevronRight className="ic" />
        </button>
        <div className="bot-collapse" data-open={showArchived} inert={!showArchived}><div>
          <div className="dir-list">
            {archived.map((bot) => <div className="dir-row dir-row-archived" key={bot.id}>
              <span className="dir-main">
                <BotAvatar bot={bot} size={40} />
                <span className="dir-text"><span className="dir-top"><b>{bot.name}</b></span><span className="dir-sub">{plainPreview(bot.description)}</span></span>
              </span>
              <button type="button" className={`btn secondary sm${restoring === bot.id ? " btn-progress" : ""}`} disabled={Boolean(restoring)}
                onClick={() => void setArchivedState(bot, false)}>{t("bot.restoreAction")}</button>
            </div>)}
          </div>
        </div></div>
      </section>}
    </div></div>
  </main>;
}
