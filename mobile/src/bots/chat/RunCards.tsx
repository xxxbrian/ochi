import { memo, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { BotRunHead, Message, RunDecision, RunStatus, WaitingInput } from "../../../../shared/contracts";
import { api, isActiveStatus } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { useTokens } from "../../ui/Primitives";
import { BotAvatar } from "../BotAvatar";
import { MetaLine, PillButton } from "./chrome";
import { useBotChat } from "./context";
import { useDecisionVersion } from "./decisions";
import { DecisionReceipts, hasDecisions, WaitingCard } from "./WaitingCard";

/** A run of this chat other than the current one: a wait, background work, or its settled decisions. */
export type RunCard = {
  runId: string;
  status?: RunStatus;
  waiting?: WaitingInput;
  /** The server's record of the run's settled waits. */
  decisions?: RunDecision[];
  updatedAt?: string;
};

export const RunCardRow = memo(function RunCardRow({ card, onResume, onStop, onOpenComputer }: {
  card: RunCard;
  onResume: (answer: string, waiting: WaitingInput) => Promise<unknown>;
  onStop?: (runId: string) => Promise<unknown>;
  onOpenComputer?: () => void;
}) {
  useI18n();
  const theme = useTokens();
  const presentation = useBotChat();
  const [stopping, setStopping] = useState(false);
  const bot = presentation?.self;
  if (card.waiting || hasDecisions(card.runId, card.decisions)) {
    const recorded = [card.decisions];
    return (
      <View style={{ width: "100%", maxWidth: 780, alignSelf: "center", marginTop: 12 }}>
        <DecisionReceipts runId={card.runId} recorded={recorded} bot={bot} />
        {card.waiting ? (
          <WaitingCard waiting={card.waiting} runId={card.runId} status={card.status} recorded={recorded} bot={bot}
            onResume={(answer) => onResume(answer, card.waiting!)} onOpenComputer={onOpenComputer} />
        ) : null}
      </View>
    );
  }
  if (!isActiveStatus(card.status)) return null;
  const label = t("bot.workingBackground");
  return (
    <View style={{ width: "100%", maxWidth: 780, alignSelf: "center", alignItems: "center", marginVertical: theme.space["2"], gap: 2 }}>
      <MetaLine label={label} loading leading={bot ? <BotAvatar bot={bot} size={20} life="live" busy /> : undefined}>{label}</MetaLine>
      {onStop ? (
        <PillButton tone="quiet" label={t("common.stop")} busy={stopping} onPress={() => {
          setStopping(true);
          void onStop(card.runId).catch(() => undefined).finally(() => setStopping(false));
        }} />
      ) : null}
    </View>
  );
});

/**
 * Cards for `bot_runs` (session head) other than the current run. A run that leaves `bot_runs` after
 * it waited is looked up once so its card can show the server's recorded decisions until its
 * assistant row carries them; a run that only worked in the background simply disappears.
 */
export function useRunCards(botRuns: readonly BotRunHead[], currentRunId: string | undefined, messages: readonly Message[]) {
  useDecisionVersion();
  const [settled, setSettled] = useState<Record<string, RunCard>>({});
  const tracked = useRef(new Map<string, RunCard>());
  const live = useMemo(() => botRuns.filter((item) => item.run_id !== currentRunId).map((item): RunCard => ({
    runId: item.run_id,
    status: item.status,
    waiting: item.status === "waiting_user" ? item.waiting_input : undefined,
    decisions: item.decisions,
    updatedAt: item.updated_at,
  })), [botRuns, currentRunId]);
  useEffect(() => {
    const present = new Set(live.map((card) => card.runId));
    // Remember that a run waited even after it resumes, so its decision is fetched when it leaves.
    for (const card of live) tracked.current.set(card.runId, { ...card, waiting: card.waiting ?? tracked.current.get(card.runId)?.waiting });
    const gone = [...tracked.current.keys()].filter((id) => !present.has(id));
    let alive = true;
    for (const id of gone) {
      const previous = tracked.current.get(id)!;
      tracked.current.delete(id);
      if (!previous.waiting && !hasDecisions(id)) continue;
      void api.run(id).then((snapshot) => {
        if (alive) setSettled((current) => ({ ...current, [id]: { ...previous, status: snapshot.status, waiting: undefined, decisions: snapshot.decisions, updatedAt: snapshot.updated_at } }));
      }).catch(() => undefined);
    }
    return () => { alive = false; };
  }, [live]);
  return useMemo(() => {
    const ids = new Set(live.map((card) => card.runId));
    // A settled run that now has its assistant row renders its receipt there instead.
    const answered = new Set(messages.filter((message) => message.role === "assistant" && message.run_id).map((message) => message.run_id!));
    return [...live, ...Object.values(settled).filter((card) => !ids.has(card.runId) && !answered.has(card.runId))];
  }, [live, settled, messages]);
}
