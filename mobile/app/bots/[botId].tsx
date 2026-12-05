import { useEffect, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { Bot } from "../../../shared/contracts";
import { botsApi, getAPIBaseURL } from "../../src/lib/api";
import { getBotDraft, type StagedBotDraft } from "../../src/lib/botDraft";
import { errorForDisplay, type DisplayError } from "../../src/lib/errors";
import { t } from "../../src/lib/i18n";
import { ChatScreen } from "../../src/screens/ChatScreen";
import { ErrorNotice, LoadingState, PageHeader } from "../../src/components/ScreenChrome";
import { useApp } from "../../src/providers/AppProvider";

export default function BotChatRoute() {
  const { botId, focus } = useLocalSearchParams<{ botId: string; focus?: string }>();
  const { user, colors } = useApp();
  const owner = JSON.stringify([getAPIBaseURL(), user?.id, botId]);
  const [state, setState] = useState<{ owner: string; bot?: Bot; draft?: StagedBotDraft; error?: DisplayError }>();
  useEffect(() => {
    if (!user?.id || !botId) return;
    const request = new AbortController();
    void botsApi.get(botId, request.signal).then((bot) => {
      if (request.signal.aborted) return;
      if (bot.archived_at) { router.replace(`/bots/${bot.id}/settings?archived=1` as never); return; }
      setState({ owner, bot, draft: getBotDraft(user.id, bot.id) });
    }).catch((reason) => {
      if (!request.signal.aborted) setState({ owner, error: errorForDisplay(reason, "error.load") });
    });
    return () => request.abort();
  }, [botId, owner, user?.id]);
  if (state?.owner === owner && state.bot)
    return <ChatScreen key={owner} sessionId={state.bot.session_id} bot={state.bot} initialBotDraft={state.draft} autoFocus={focus === "1" || Boolean(state.draft)} />;
  return <View style={{ flex: 1, backgroundColor: colors.canvas }}>
    <PageHeader title={t("bot.title")} />
    {state?.owner === owner && state.error ? <ErrorNotice error={state.error} /> : <LoadingState />}
  </View>;
}
