import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import { Trash2 } from "lucide-react-native";
import type { BotMemory } from "../../../../shared/contracts";
import { botsApi } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { errorForDisplay, errorText, type DisplayError } from "../../lib/errors";
import { SkelRows, dismissToast, toast, useTokens } from "../../ui/Primitives";
import { IconButton } from "../../ui/IconButton";
import { AppText, ErrorNotice } from "../../components/ScreenChrome";
import { InsetCard, InsetRow, InsetSection } from "./Inset";
import { PanelFrame, type PanelNav } from "./PanelFrame";

const UNDO_MS = 6000;
type Pending = { timer?: ReturnType<typeof setTimeout>; toastId: number };

/** The Bot's memories; delete hides the row at once and commits after a 6-second Undo window (Settings › Memory). */
export function BotMemoryPage({ nav }: { nav: PanelNav }) {
  useI18n();
  const theme = useTokens();
  const { colors } = theme;
  const botId = nav.botId;
  const [items, setItems] = useState<BotMemory[]>();
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<DisplayError>("");
  const pending = useRef(new Map<string, Pending>());
  const alive = useRef(true);
  const load = useCallback(async () => {
    try {
      const list = await botsApi.memories(botId);
      if (alive.current) { setItems(list); setError(""); }
    } catch (reason) {
      if (alive.current) setError(errorForDisplay(reason, "error.load"));
    }
  }, [botId]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  const unhide = useCallback((id: string) => setHidden((current) => {
    const next = new Set(current);
    next.delete(id);
    return next;
  }), []);
  const commit = useCallback(async (id: string, closeToast: boolean) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pending.current.delete(id);
    if (closeToast) dismissToast(entry.toastId);
    try {
      await botsApi.deleteMemory(botId, id);
      if (!alive.current) return;
      setItems((current) => current?.filter((item) => item.id !== id));
      unhide(id);
    } catch (reason) {
      if (alive.current) unhide(id);
      void haptics.error();
      toast(errorText(errorForDisplay(reason, "error.save")), { icon: "error" });
    }
  }, [botId, unhide]);
  const restore = useCallback((id: string) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pending.current.delete(id);
    unhide(id);
    void haptics.select();
  }, [unhide]);
  function remove(memory: BotMemory) {
    if (pending.current.has(memory.id)) return;
    // One Undo window at a time, like Settings › Memory.
    for (const id of [...pending.current.keys()]) void commit(id, true);
    void haptics.warning();
    setHidden((current) => new Set(current).add(memory.id));
    const entry: Pending = { toastId: 0 };
    pending.current.set(memory.id, entry);
    entry.toastId = toast(t("bot.memoryDeleted"), {
      icon: "info",
      durationMs: UNDO_MS,
      action: { label: t("common.undo"), onPress: () => restore(memory.id) },
      onShow: (visible) => {
        if (pending.current.get(memory.id) !== entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => void commit(memory.id, true), visible);
      },
    });
  }
  useEffect(() => {
    alive.current = true;
    const queue = pending.current;
    return () => {
      alive.current = false;
      // Leaving the page must not lose a delete still inside its Undo window.
      for (const id of [...queue.keys()]) void commit(id, true);
    };
  }, [commit]);
  const visible = items?.filter((item) => !hidden.has(item.id));
  return (
    <PanelFrame nav={nav} title={t("bot.memory")}>
      <ErrorNotice error={error} />
      <InsetSection>
        {visible ? visible.length ? (
          <InsetCard>
            {visible.map((memory) => (
              <InsetRow key={memory.id} title={memory.content} titleLines={6} detail={memory.excerpt ? `“${memory.excerpt}”` : undefined} detailLines={3}
                trailing={<IconButton icon={Trash2} label={t("common.delete")} size={36} iconSize={18} color={colors.muted} onPress={() => remove(memory)} />} />
            ))}
          </InsetCard>
        ) : (
          <AppText size={theme.type.ui} style={{ color: colors.muted, paddingHorizontal: theme.space["4"] }}>{t("bot.noMemory")}</AppText>
        ) : <SkelRows count={3} />}
      </InsetSection>
    </PanelFrame>
  );
}
