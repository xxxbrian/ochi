import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { applyMention, EVERYONE_ID, filterMentions, mentionQuery, type MentionQuery } from "../../../../shared/botMessages";
import type { Bot } from "../../../../shared/contracts";
import { t, useI18n } from "../../lib/i18n";
import { BotAvatar, GroupAvatar } from "./BotAvatar";

export type MentionSource = { bots: Bot[] };

/**
 * Rakazo's group `@` picker: typing "@" at a word start lists the members above the composer.
 * ↑/↓ move, Enter/Tab insert "@Name ", Esc closes; the textarea keeps focus and its caret.
 */
export function useMentions(source: MentionSource | undefined, draft: string, setDraft: (value: string) => void, inputRef: RefObject<HTMLTextAreaElement | null>) {
  useI18n();
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const dismissed = useRef<number | null>(null);
  const everyone = t("bot.everyone");
  const options = useMemo(() => source && query ? filterMentions(source.bots.map((bot) => ({ id: bot.id, name: bot.name, description: bot.description })), query.query, everyone) : [],
    [source, query, everyone]);
  const read = useCallback(() => {
    const node = inputRef.current;
    if (!source || !node) return setQuery(null);
    const next = mentionQuery(node.value, node.selectionStart ?? node.value.length);
    if (next && dismissed.current === next.start) return setQuery(null);
    if (!next) dismissed.current = null;
    setQuery((current) => current?.start === next?.start && current?.end === next?.end && current?.query === next?.query ? current : next);
  }, [source, inputRef]);
  useEffect(() => { read(); }, [draft, read]);
  useEffect(() => { setActive(0); }, [query?.query, query?.start]);
  const open = Boolean(query && options.length);
  const choose = useCallback((index: number) => {
    const option = options[index];
    const node = inputRef.current;
    if (!option || !query || !node) return;
    const next = applyMention(node.value, query, option.name);
    setDraft(next.text);
    setQuery(null);
    requestAnimationFrame(() => { node.focus(); node.setSelectionRange(next.caret, next.caret); });
  }, [options, query, inputRef, setDraft]);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((value) => (value + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); choose(active); return true; }
    if (event.key === "Escape") { event.preventDefault(); dismissed.current = query?.start ?? null; setQuery(null); return true; }
    return false;
  }, [open, options.length, choose, active, query]);
  const popover = open && source ? <div className="mention-pop" role="listbox" aria-label={t("bot.mentionList")} id="composer-mentions">
    {options.map((option, index) => {
      const bot = source.bots.find((item) => item.id === option.id);
      return <button type="button" key={option.id} role="option" id={`mention-${option.id}`} aria-selected={index === active} className="mention-row"
        onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => choose(index)}>
        {option.id === EVERYONE_ID ? <GroupAvatar members={source.bots} size={24} /> : bot ? <BotAvatar bot={bot} size={24} /> : null}
        <span className="mention-text"><b>@{option.name}</b><small>{option.id === EVERYONE_ID ? t("bot.everyoneHint") : option.description || t("bot.title")}</small></span>
      </button>;
    })}
  </div> : null;
  return { onKeyDown, onSelect: read, popover, activeId: open ? `mention-${options[active]?.id}` : undefined, open };
}
