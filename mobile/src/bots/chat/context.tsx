import { createContext, useContext } from "react";
import type { Message } from "../../../../shared/contracts";
import type { BotListing, GroupListing } from "../data";
import type { CardBot } from "./WaitingCard";

/**
 * What a Bot or group transcript needs beyond the messages: who is who, and where actions go.
 * Ordinary Sessions render without it (prose layout, no receipts).
 */
export type BotChatPresentation = {
  kind: "bot" | "group";
  /** The Bot whose chat this is (single-Bot chats). */
  self?: CardBot;
  group?: GroupListing;
  /** Every Bot in the account, archived included, for sender identity. */
  bots: readonly BotListing[];
  /** Mention names for emphasis in sent group bubbles. */
  mentionNames?: readonly string[];
  onOpenBot: (id: string) => void;
  onReply?: (message: Message) => void;
  /** Group names that could have sent a `group` request into this Bot's chat. */
  groupNames?: readonly string[];
  /** Administrator Bot policy: when false, answers, status and cards only; no steps, tool calls or reasoning. */
  processVisible: boolean;
};

const Context = createContext<BotChatPresentation | null>(null);
export const BotChatProvider = Context.Provider;
export function useBotChat() {
  return useContext(Context);
}

/** Sender identity for an id; unknown or deleted Bots keep a stable avatar and a neutral name. */
export function botIdentity(presentation: BotChatPresentation | null, id: string | undefined, fallback: string): CardBot {
  const bot = id ? presentation?.bots.find((item) => item.id === id) : undefined;
  if (bot) return { id: bot.id, avatar: bot.avatar, name: bot.name };
  return { id: id ?? "unknown", name: fallback };
}
