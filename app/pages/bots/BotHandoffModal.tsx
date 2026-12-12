import { Scroll, Text, View, effect, signal, untracked, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { BotAvatar, Button, CheckboxControl, OchiSheet, SkeletonRow } from "../../ui";
import type { BotHandoffDraft } from "../routeTypes";
import { enc, errorText, transport } from "./api";
import { ErrorLine, FormDialog, isCompactWidth } from "./kit";

export interface HandoffMessage {
  id: string;
  role: string;
  content: string;
  attachments?: { id: string; name: string }[];
}

export interface HandoffBot {
  id: string;
  name: string;
  avatar?: string | null;
}

export interface BotHandoffModalProps {
  open: boolean;
  bot: HandoffBot | null;
  sourceThreadId: string | null;
  sourceTitle?: string;
  /** Messages the caller already holds; the source conversation is fetched when omitted. */
  messages?: readonly HandoffMessage[];
  /** Selection to start from when editing an existing draft; defaults to the latest four messages. */
  initialMessageIds?: readonly string[];
  initialAttachmentIds?: readonly string[];
  /** Text the Bot composer opens with. */
  prompt?: string;
  onClose: () => void;
  onConfirm: (draft: BotHandoffDraft) => void;
}

const RECENT_LIMIT = 12;
const DEFAULT_SELECTED = 4;
const EXCERPT_CHARS = 400;

function roleLabel(role: string): string {
  if (role === "user") return t("chat.export.you");
  if (role === "assistant") return t("chat.export.assistant");
  return t("bots.excerptOther");
}

/** Picks recent excerpts and files from a conversation to bring into a Bot draft. */
export function BotHandoffModal(props: BotHandoffModalProps) {
  const loaded = signal<HandoffMessage[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const pickedMessages = signal<Record<string, boolean>>({});
  const pickedFiles = signal<Record<string, boolean>>({});

  const recent = (): HandoffMessage[] => {
    const source = props.messages ?? loaded();
    return source.slice(-RECENT_LIMIT);
  };

  effect(() => {
    if (!props.open) return;
    const threadId = props.sourceThreadId;
    const supplied = props.messages;
    const controller = new AbortController();

    untracked(() => {
      error.set(null);
      const seedMessages = (list: readonly HandoffMessage[]) => {
        const chosen: Record<string, boolean> = {};
        const ids = props.initialMessageIds;
        const tail = list.slice(-RECENT_LIMIT);
        for (const message of tail.slice(ids ? 0 : -DEFAULT_SELECTED)) {
          if (!ids || ids.includes(message.id)) chosen[message.id] = true;
        }
        pickedMessages.set(chosen);
        const files: Record<string, boolean> = {};
        for (const id of props.initialAttachmentIds ?? []) files[id] = true;
        pickedFiles.set(files);
      };

      if (supplied) {
        loading.set(false);
        seedMessages(supplied);
        return;
      }
      loaded.set([]);
      pickedMessages.set({});
      pickedFiles.set({});
      if (!threadId) {
        loading.set(false);
        return;
      }
      loading.set(true);
      void transport.getList<HandoffMessage>(
        `/api/v1/threads/${enc(threadId)}/messages?limit=${RECENT_LIMIT * 2}`,
        controller.signal,
      )
        .then((list) => {
          loaded.set(list);
          seedMessages(list);
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) error.set(errorText(reason));
        })
        .finally(() => loading.set(false));
    });

    return () => controller.abort();
  });

  const selectedMessageIds = () =>
    recent()
      .filter((message) => pickedMessages()[message.id])
      .map((message) => message.id);

  const selectedFileIds = () =>
    recent()
      .flatMap((message) => message.attachments ?? [])
      .filter((file) => pickedFiles()[file.id])
      .map((file) => file.id);

  const selectedCount = () => selectedMessageIds().length + selectedFileIds().length;

  const confirm = () => {
    const sourceThreadId = props.sourceThreadId;
    if (!sourceThreadId) return;
    const chosen = recent().filter((message) => pickedMessages()[message.id]);
    props.onConfirm({
      sourceThreadId,
      sourceTitle: props.sourceTitle,
      prompt: props.prompt ?? t("bots.continueRequest"),
      sourceMessageIds: chosen.map((message) => message.id),
      excerpts: chosen.map((message) => ({
        id: message.id,
        role: message.role,
        text: message.content.slice(0, EXCERPT_CHARS),
      })),
      attachmentIds: selectedFileIds(),
    });
  };

  const body = () => (
    <View class="gap-3">
      <If when={props.bot}>
        {(bot) => (
          <View class="flex-row items-center gap-2.5">
            <BotAvatar botId={bot().id} avatar={bot().avatar} size={28} mood="static" />
            <View class="flex-1 min-w-0">
              <Text class="text-[13px] font-medium text-foreground truncate">{t("bots.handoff", { name: bot().name })}</Text>
              <If when={props.sourceTitle}>
                {(title) => (
                  <Text class="text-xs text-muted-foreground truncate">{t("bots.fromSession", { title: title() })}</Text>
                )}
              </If>
            </View>
          </View>
        )}
      </If>

      <If
        when={!loading()}
        else={
          <View class="gap-2">
            <SkeletonRow lines={2} />
            <SkeletonRow lines={2} />
          </View>
        }
      >
        <Scroll style={{ maxHeight: Math.max(220, Math.round(windowSize().height * 0.42)) }} contentClass="gap-2">
          <Each of={recent()} key={(message) => message.id}>
            {(message) => (
              <View class="rounded-(--radius-sm) bg-sunken border border-border p-2.5 gap-1.5">
                <CheckboxControl
                  checked={Boolean(pickedMessages()[message().id])}
                  label={roleLabel(message().role)}
                  onChange={(checked) => pickedMessages.update((prev) => ({ ...prev, [message().id]: checked }))}
                />
                <Text class="text-xs text-muted-foreground line-clamp-3 pl-6">{message().content}</Text>
                <If when={(message().attachments?.length ?? 0) > 0}>
                  <View class="pl-6 gap-1 pt-1">
                    <Text class="text-[11px] font-medium text-muted-foreground">{t("bots.contextFiles")}</Text>
                    <Each of={message().attachments} key={(file) => file.id}>
                      {(file) => (
                        <CheckboxControl
                          checked={Boolean(pickedFiles()[file().id])}
                          label={file().name}
                          onChange={(checked) => pickedFiles.update((prev) => ({ ...prev, [file().id]: checked }))}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </If>

      <Text class="text-xs text-muted-foreground">
        {selectedCount() === 0 ? t("bots.nothingSelected") : t("bots.selectedContext", { count: selectedCount() })}
      </Text>
      <ErrorLine text={error()} />
    </View>
  );

  return (
    <If
      when={isCompactWidth()}
      else={
        <FormDialog
          open={props.open}
          title={t("bots.chooseContextTitle")}
          description={t("bots.selection")}
          saveLabel={t("bots.openDraft")}
          saveDisabled={!props.sourceThreadId || loading()}
          onSave={confirm}
          onClose={props.onClose}
        >
          {body()}
        </FormDialog>
      }
    >
      <OchiSheet
        open={props.open}
        title={t("bots.chooseContextTitle")}
        onClose={props.onClose}
        footer={
          <View class="flex-row items-center justify-end gap-2">
            <Button variant="ghost" label={t("common.cancel")} onPress={props.onClose} />
            <Button
              variant="primary"
              label={t("bots.openDraft")}
              disabled={!props.sourceThreadId || loading()}
              onPress={confirm}
            />
          </View>
        }
      >
        {body()}
      </OchiSheet>
    </If>
  );
}
