/**
 * Bot settings on a wide window (spec §4): the settings page is a pane beside the Bot's chat, so a
 * `/bots/:id/settings` link or menu action opens that chat and asks it, once, to show the pane. Compact
 * windows keep the full-screen settings route.
 */

/** Window width (pt) from which the chat shell shows a persistent sidebar and right-hand panes. */
export const WIDE_WINDOW = 720;

// A request older than this was never picked up (the chat failed to open); it must not surprise a later visit.
const REQUEST_TTL = 10_000;

let pending: { botId: string; at: number } | null = null;
const listeners = new Set<() => void>();

/** Asks the focused chat of `botId` to open its settings pane. */
export function requestBotSettingsPane(botId: string) {
  pending = { botId, at: Date.now() };
  for (const listener of listeners) listener();
}

/** Claims a pending request for `botId`; true at most once per request. */
export function takeBotSettingsPane(botId: string) {
  if (!pending || Date.now() - pending.at > REQUEST_TTL) {
    pending = null;
    return false;
  }
  if (pending.botId !== botId) return false;
  pending = null;
  return true;
}

export function subscribeBotSettingsPane(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The Bot ID of a settings link (`ochi://bots/<id>/settings`, `/bots/<id>/settings?…`), else null. */
export function botSettingsTarget(path: string): string | null {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/*bots\/([^/?#]+)\/settings\/?(?:[?#].*)?$/i.exec(path.trim());
  if (!match?.[1] || match[1] === "groups") return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * Where a settings link goes on a window this wide: the Bot's chat (with a pane request) when wide,
 * otherwise null to keep the link as it is.
 */
export function wideBotSettingsPath(path: string, width: number): string | null {
  if (width < WIDE_WINDOW) return null;
  const botId = botSettingsTarget(path);
  if (!botId) return null;
  requestBotSettingsPane(botId);
  return `/bots/${encodeURIComponent(botId)}`;
}
