import type { BotDraft, BotDraftState } from "../../../shared/contracts";
import type { HandoffExcerpt } from "../../../shared/botMessages";
import { getAPIBaseURL } from "./api";

/** What the Bot composer shows about the chosen context: the source chat's title and the quoted excerpts. */
export type BotDraftContext = { title?: string; excerpts: HandoffExcerpt[] };
export type StagedBotDraft = BotDraftState & { context: BotDraftContext };

const pending = new Map<string, StagedBotDraft>();
const draftOwner = (account: string, botId: string) => JSON.stringify([getAPIBaseURL(), account, botId]);

export function stageBotDraft(account: string, draft: BotDraft, context: BotDraftContext = { excerpts: [] }) {
  pending.set(draftOwner(account, draft.botId), { draft, composer: {}, context });
}

export function getBotDraft(account: string, botId: string) {
  return pending.get(draftOwner(account, botId));
}

export function clearBotDraft(account: string, value: BotDraftState) {
  const owner = draftOwner(account, value.draft.botId);
  if (pending.get(owner) === value) pending.delete(owner);
}
