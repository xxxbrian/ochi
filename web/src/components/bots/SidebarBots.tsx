import { memo } from "react";
import { Plus } from "lucide-react";
import type { Bot, BotGroup } from "../../../../shared/contracts";
import { t, useI18n } from "../../lib/i18n";
import { chatEntries, type ChatEntry } from "../../lib/botDirectory";
import { listTime } from "../../lib/botTime";
import { isActiveStatus } from "../../lib/api";
import { BotAvatar, GroupAvatar } from "./BotAvatar";

const VISIBLE = 6;

export function groupMembers(group: BotGroup, bots: Bot[]) {
  return group.members.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot));
}

type Activity = { waiting?: boolean; waiting_kind?: string; run_status?: string; excerpt?: string };

/** Previews are one line of plain text: drop the simple Markdown marks a server excerpt may carry. */
export function plainPreview(text: string | undefined) {
  return (text ?? "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```+|`|\*\*|__|~~|^#+\s*|^>\s*|^[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The waiting line names the decision when the server says which kind it is. */
export function waitingText(kind?: string) {
  return kind === "approval" ? t("bot.needsApproval") : kind === "question" ? t("bot.waitingAnswer")
    : kind === "computer_permission" ? t("bot.needsComputer") : kind === "uncertain" ? t("bot.checkAction") : t("bot.needsAttention");
}

/** The second line of a Bot or group row: run state first, then the last visible message. */
export function botPreview(item: Activity) {
  if (item.waiting) return { text: waitingText(item.waiting_kind), state: "waiting" as const };
  if (item.run_status && isActiveStatus(item.run_status as never)) return { text: t("bot.working"), state: "working" as const };
  return { text: plainPreview(item.excerpt), state: "idle" as const };
}

function Row({ entry, bots, active, onOpen }: { entry: ChatEntry; bots: Bot[]; active: boolean; onOpen: () => void }) {
  const name = entry.kind === "bot" ? entry.bot.name : entry.group.name;
  const group = entry.kind === "group" ? botPreview(entry.group) : null;
  const preview = entry.kind === "bot" ? botPreview(entry.bot) : group!.state !== "idle" ? group! : {
    text: entry.group.excerpt
      ? entry.group.excerpt_bot_name ? `${entry.group.excerpt_bot_name}: ${plainPreview(entry.group.excerpt)}` : plainPreview(entry.group.excerpt)
      : groupMembers(entry.group, bots).map((bot) => bot.name).join(", "),
    state: "idle" as const,
  };
  return (
    <button type="button" className="sb-chat" data-active={active || undefined} aria-current={active ? "page" : undefined} onClick={onOpen}
      title={name}>
      {entry.kind === "bot"
        ? <BotAvatar bot={entry.bot} size={32} attention={preview.state === "waiting"} />
        : <GroupAvatar members={groupMembers(entry.group, bots)} size={32} attention={preview.state === "waiting"} />}
      <span className="sb-chat-text">
        <span className="sb-chat-top">
          <b>{name}</b>
          <time className="tnum">{listTime(entry.at)}</time>
        </span>
        <span className="sb-chat-sub" data-state={preview.state}>
          {preview.state === "working" && <span className="s-wave" aria-hidden="true"><i /><i /><i /></span>}
          <span>{preview.text}</span>
        </span>
      </span>
    </button>
  );
}

export const SidebarBots = memo(function SidebarBots({ bots, groups, selected, onOpenBot, onOpenGroup, onCreate, onAll }: {
  bots: Bot[];
  groups: BotGroup[];
  selected?: string;
  onOpenBot: (id: string) => void;
  onOpenGroup: (id: string) => void;
  onCreate: () => void;
  onAll: () => void;
}) {
  useI18n();
  const entries = chatEntries(bots, groups);
  const shown = entries.slice(0, VISIBLE);
  if (selected && !shown.some((entry) => entry.id === selected)) {
    const current = entries.find((entry) => entry.id === selected);
    if (current) shown[shown.length - 1] = current;
  }
  return (
    <section className="sb-bots" aria-label={t("bot.title")}>
      <div className="sb-label sb-label-row">
        <span>{t("bot.title")}</span>
        <button type="button" className="icon-btn sm sb-label-add" data-empty={!entries.length || undefined} onClick={onCreate}
          aria-label={t("bot.new")} title={t("bot.new")}><Plus className="ic" /></button>
      </div>
      {shown.map((entry) => <Row key={`${entry.kind}:${entry.id}`} entry={entry} bots={bots} active={entry.id === selected}
        onOpen={() => entry.kind === "bot" ? onOpenBot(entry.id) : onOpenGroup(entry.id)} />)}
      {entries.length > VISIBLE && <button type="button" className="sb-all" onClick={onAll}>{t("bot.allBots")}</button>}
    </section>
  );
});
