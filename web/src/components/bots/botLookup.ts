import { createContext, useContext } from "react";
import type { Bot } from "../../../../shared/contracts";

/** The account's Bots, for process rows that name a peer (bot_message_send). */
export const BotLookupContext = createContext<readonly Bot[]>([]);
export const useBotLookup = () => useContext(BotLookupContext);
