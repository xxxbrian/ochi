import type { Artifact } from './types';

export type ScrollAnchor =
  | { mode: 'tail' }
  | { mode: 'item'; rowKey: string; offset: number };

export type DraftSnapshot = {
  text: string;
  attachments: Artifact[];
  revision: number;
};

export type RunDisclosureState = {
  historyOpen?: boolean;
  /** Explicit disclosure per segment/group/entry/step ID; undefined means use component default. */
  nodes: Record<string, boolean>;
};

export type ConversationViewState = {
  scroll?: ScrollAnchor;
  draft?: DraftSnapshot;
  disclosures: Record<string, RunDisclosureState>;
  runOrder: string[];
};

const MAX_CONVERSATIONS = 20;
const MAX_RUNS_PER_CONVERSATION = 32;

/**
 * Bounded LRU UI-only cache scoped to one server+account lifetime in `AppProvider`.
 * Preserves scroll anchor, draft text+attachments, and process disclosure choices
 * across conversation switches without creating a second conversation-state reducer.
 */
export function createConversationCache() {
  const map = new Map<string, ConversationViewState>();

  function touch(key: string): ConversationViewState {
    let entry = map.get(key);
    if (entry) {
      map.delete(key);
      map.set(key, entry);
      return entry;
    }
    entry = { disclosures: {}, runOrder: [] };
    map.set(key, entry);
    while (map.size > MAX_CONVERSATIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return entry;
  }

  return {
    get(key: string): ConversationViewState | undefined {
      const entry = map.get(key);
      if (!entry) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    setScroll(key: string, scroll: ScrollAnchor) {
      touch(key).scroll = scroll;
    },
    getScroll(key: string): ScrollAnchor | undefined {
      return map.get(key)?.scroll;
    },
    setDraft(key: string, draft: DraftSnapshot) {
      touch(key).draft = draft;
    },
    getDraft(key: string): DraftSnapshot | undefined {
      return map.get(key)?.draft;
    },
    clearDraftIfRevision(key: string, revision: number) {
      const entry = map.get(key);
      if (entry?.draft && entry.draft.revision === revision) {
        entry.draft = undefined;
      }
    },
    adoptDraft(fromKey: string, toKey: string) {
      if (fromKey === toKey) return;
      const from = map.get(fromKey);
      if (!from?.draft) return;
      touch(toKey).draft = from.draft;
      from.draft = undefined;
    },
    setRunDisclosure(key: string, runId: string, patch: { historyOpen?: boolean; nodeId?: string; nodeOpen?: boolean }) {
      const conv = touch(key);
      let record = conv.disclosures[runId];
      if (!record) {
        record = { nodes: {} };
        conv.disclosures[runId] = record;
        conv.runOrder.push(runId);
        while (conv.runOrder.length > MAX_RUNS_PER_CONVERSATION) {
          const stale = conv.runOrder.shift();
          if (stale) delete conv.disclosures[stale];
        }
      }
      if (patch.historyOpen !== undefined) record.historyOpen = patch.historyOpen;
      if (patch.nodeId !== undefined && patch.nodeOpen !== undefined) {
        record.nodes[patch.nodeId] = patch.nodeOpen;
      }
    },
    getRunDisclosure(key: string, runId: string): RunDisclosureState | undefined {
      return map.get(key)?.disclosures[runId];
    },
    clearRunDisclosureNode(key: string, runId: string, nodeId: string) {
      const record = map.get(key)?.disclosures[runId];
      if (record) delete record.nodes[nodeId];
    },
    deleteConversation(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

export type ConversationCache = ReturnType<typeof createConversationCache>;
