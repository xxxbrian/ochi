import { List, Text, View, cleanup, computed, pixelRatio, platform, signal, token, windowSize, type ListRef } from "nsh";
import { Button as BaseButton, type MenuButtonItem } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { OchiInfo } from "ochi/core";
import { needsDateSeparator } from "../../shared/conversation/messageTime";
import { activeLocale, activeLook, lookMetrics, speechCapabilities } from "../lib/state";
import type { RunDetail } from "../lib/runDetails";
import { nativeFontScale, nativeHairline, nativeTextStyle } from "../shell/NativeSidebarChrome";
import { legacyPalette } from "../theme/looks";
import { canDownloadMedia, downloadMedia } from "../ui/MediaSource";
import { ConversationDate } from "../ui/ConversationDate";
import { transcriptBottomInset } from "../ui/ComposerDock";
import {
  BotAvatar,
  Button,
  Card,
  DecisionReceipt,
  Icon,
  IconButton,
  LoadingDots,
  MarkdownView,
  OchiContextMenu,
  PhotoGrid,
  ProcessTimeline,
  RunInstructionStatus,
  SearchSources,
  SkeletonRow,
  toast,
  WaitingCard,
  type DocumentArtifact,
  type HeaderModel,
  type InstructionReceiptItem,
  type MediaPhoto,
  type OchiMenuEntry,
  type SearchSourceItem,
} from "../ui";
import type { SidebarBotEntry } from "./routeTypes";
import type {
  ArtifactViewDto,
  MessageViewDto,
  RawMessageForMeta,
} from "./SessionChatTypes";

export interface HeroSuggestionItem {
  icon: "code-xml" | "search" | "globe" | "monitor" | "image";
  text: string;
}

export interface SessionChatTranscriptProps {
  isNativeMobile: boolean;
  isCompact: boolean;
  composerHeight: number;
  threadId: string | null;
  loading: boolean;
  running: boolean;
  loadingOlder: boolean;
  hasOlder: boolean;
  messages: readonly MessageViewDto[];
  runDetails: Readonly<Record<string, RunDetail>>;
  instructions: readonly InstructionReceiptItem[];
  retryInstructionAvailable: boolean;
  activeBotSuggestion: { messageId: string; bot: SidebarBotEntry } | null;
  userName: string;
  greetingText: string;
  suggestions: readonly HeroSuggestionItem[];
  speakingMessageId: string | null;
  speakingLoading: boolean;
  waitingSubmittingId: string | null;
  rawMessagesMeta: readonly RawMessageForMeta[];
  resolveArtifactUrl: (url: string) => string;
  toMediaPhotos: (items: readonly ArtifactViewDto[]) => MediaPhoto[];
  toDocArtifacts: (items: readonly ArtifactViewDto[]) => DocumentArtifact[];
  extractSearchSources: (blocks: MessageViewDto["transcript_blocks"]) => SearchSourceItem[];
  setListRef: (node: ListRef | null) => void;
  onSelectSuggestion: (text: string) => void;
  onLoadEarlier: () => void;
  onExpandHistoricalProcess: (msg: MessageViewDto, open: boolean) => void;
  onOpenGallery: (photos: MediaPhoto[], index: number) => void;
  onOpenDocument: (doc: DocumentArtifact, allDocs?: readonly DocumentArtifact[]) => void;
  onCopyMessage: (text: string) => void;
  onShareMessage: (text: string) => void;
  onEditUserMessage: (msg: MessageViewDto) => void;
  onResendUserMessage: (msg: MessageViewDto) => void;
  onToggleReadAloud: (msg: MessageViewDto) => void;
  onRequestRegenerate: (msg: MessageViewDto) => void;
  onRetryFailedRun: (msg: MessageViewDto) => void;
  onWaitingRespond: (msg: MessageViewDto, answer: string) => void;
  onRetryInstruction: () => void;
  onOpenBotHandoffDirect: (botId: string) => void;
  onOpenBotHandoffModal: (botId: string) => void;
  onDismissBotSuggestion: (messageId: string) => void;
}

const fileIcons = {
  code: "file-code", csv: "table", html: "file-code", svg: "file-code",
  markdown: "file-text", pdf: "file-text", image: "image", binary: "archive",
} as const;

export function SessionChatTranscript(props: SessionChatTranscriptProps) {
  const copiedMsgKey = signal<string | null>(null);
  const scrolledAway = signal(false);
  let listRefLocal: ListRef | null = null;
  let copyFlashTimer: ReturnType<typeof setTimeout> | null = null;
  const actionTargets = computed(() => {
    if (props.running) return {};
    const messages = props.messages;
    let user: MessageViewDto | undefined;
    let assistant: MessageViewDto | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "user") {
        user = message;
        break;
      }
      if (!assistant && message.role === "assistant" && !message.is_live) assistant = message;
    }
    return { edit: user?.key, retry: assistant?.key ?? (props.isNativeMobile ? undefined : user?.key) };
  });
  const canEdit = (msg: MessageViewDto) => actionTargets().edit === msg.key && !msg.id.startsWith("pending-");
  const canRetry = (msg: MessageViewDto) => Boolean(msg.run_id) && actionTargets().retry === msg.key;

  cleanup(() => {
    if (copyFlashTimer) clearTimeout(copyFlashTimer);
  });

  const markCopied = (msgKey: string, text: string) => {
    props.onCopyMessage(text);
    copiedMsgKey.set(msgKey);
    if (copyFlashTimer) clearTimeout(copyFlashTimer);
    copyFlashTimer = setTimeout(() => {
      copiedMsgKey.set(null);
    }, 1600);
  };

  // Android: assistant prose owns long-press through system text selection (handles, Select all, copy),
  // so the row carries no app context menu; copy/share/read-aloud/regenerate stay in the action row.
  // Web is always selectable; iOS keeps its native menu and non-selectable prose.
  const isAndroidNative = props.isNativeMobile && platform.os === "android";
  const assistantSelectable = () => !props.isNativeMobile || isAndroidNative;

  // Android selection toolbar: system Copy / Select all / Share act on the selection; these act on the whole reply.
  const assistantSelectionMenu = (msg: MessageViewDto) => {
    if (!isAndroidNative || msg.role !== "assistant") return undefined;
    const copyContent = msg.copy_text || msg.answer_text;
    if (!copyContent.trim()) return undefined;
    return buildNativeMenuItems(msg).map((item) => ({
      label: item.id === "copy" ? t("chat.copyReply") : item.label,
      onSelect: () => handleNativeMenuSelect(msg, item.id),
    }));
  };

  const triggerHaptic = () => {
    if (props.isNativeMobile) Haptics.selection();
  };

  const buildDesktopMenuEntries = (msg: MessageViewDto): OchiMenuEntry[] => {
    const copyContent = msg.copy_text || msg.answer_text;
    const entries: OchiMenuEntry[] = [
      {
        id: "copy",
        label: t("common.copy"),
        icon: "copy",
        onSelect: () => markCopied(msg.key, copyContent),
      },
    ];
    if (msg.role === "assistant" && copyContent.trim()) {
      entries.push({
        id: "share",
        label: t("chat.shareReply"),
        icon: "share",
        onSelect: () => props.onShareMessage(copyContent),
      });
    }

    if (msg.role === "assistant" && !msg.is_live) {
      if (speechCapabilities().serverReadAloudEnabled) {
        const isSpeaking = props.speakingMessageId === msg.id;
        entries.push({
          id: "read-aloud",
          label: isSpeaking ? t("chat.message.stopSpeech") : t("chat.message.readAloud"),
          icon: isSpeaking ? "volume-x" : "volume",
          onSelect: () => props.onToggleReadAloud(msg),
        });
      }
      if (!props.isNativeMobile && canRetry(msg)) {
        entries.push({
          id: "regenerate",
          label: t("chat.message.regenerate"),
          icon: "refresh",
          onSelect: () => props.onRequestRegenerate(msg),
        });
      }
    }

    if (msg.role === "user") {
      if (canEdit(msg)) {
        entries.push({ id: "edit", label: t("chat.editMessage"), icon: "edit", onSelect: () => props.onEditUserMessage(msg) });
      }
      if (!props.isNativeMobile && canRetry(msg)) {
        entries.push({ id: "resend", label: t("chat.message.resend"), icon: "refresh", onSelect: () => props.onResendUserMessage(msg) });
      }
    }

    return entries;
  };

  const buildNativeMenuItems = (msg: MessageViewDto): MenuButtonItem[] => {
    const items: MenuButtonItem[] = [{ id: "copy", label: t("common.copy"), icon: "doc.on.doc" }];
    if (msg.role === "assistant" && (msg.copy_text || msg.answer_text).trim()) {
      items.push({ id: "share", label: t("chat.shareReply"), icon: "square.and.arrow.up" });
    }
    if (msg.role === "assistant" && !msg.is_live) {
      if (speechCapabilities().serverReadAloudEnabled) {
        const isSpeaking = props.speakingMessageId === msg.id;
        items.push({
          id: "read-aloud",
          label: isSpeaking ? t("chat.message.stopSpeech") : t("chat.message.readAloud"),
          icon: isSpeaking ? "speaker.slash" : "speaker.wave.2",
        });
      }
    }
    if (msg.role === "user" && canEdit(msg)) {
      items.push({ id: "edit", label: t("chat.editMessage"), icon: "pencil" });
    }
    return items;
  };

  const handleNativeMenuSelect = (msg: MessageViewDto, actionId: string) => {
    triggerHaptic();
    const copyContent = msg.copy_text || msg.answer_text;
    switch (actionId) {
      case "copy":
        markCopied(msg.key, copyContent);
        break;
      case "share":
        props.onShareMessage(copyContent);
        break;
      case "read-aloud":
        props.onToggleReadAloud(msg);
        break;
      case "edit":
        if (canEdit(msg)) props.onEditUserMessage(msg);
        break;
    }
  };

  const bubbleRadiusStyle = () => {
    const metrics = lookMetrics();
    const r = metrics.radius.bubble;
    if (!props.isNativeMobile) {
      return {
        borderTopLeftRadius: r,
        borderTopRightRadius: r,
        borderBottomLeftRadius: r,
        borderBottomRightRadius: metrics.look === "mono" ? 2 : 4,
        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.2)",
      };
    }
    const tail = metrics.look === "mono" ? 3 : 6;
    return {
      borderTopLeftRadius: r,
      borderTopRightRadius: r,
      borderBottomLeftRadius: r,
      borderBottomRightRadius: tail,
      borderWidth: metrics.look === "mono" ? 1 : 0,
      borderColor: metrics.look === "mono" ? token("border") : undefined,
    };
  };

  const renderFileCards = (docs: DocumentArtifact[], alignEnd: boolean) => (
    <If when={docs.length > 0}>
      <View class={`${props.isNativeMobile ? "w-full gap-2.5 my-2" : "max-w-full flex-row flex-wrap gap-2"} ${alignEnd ? "justify-end" : "justify-start"}`}>
        {docs.map((doc) => {
          const kind = Object.hasOwn(fileIcons, doc.kind ?? "") ? doc.kind as keyof typeof fileIcons : "binary";
          const palette = () => legacyPalette(activeLook());
          const tile = () => palette().fileTiles[kind];
          const preview = () => props.onOpenDocument(doc, docs);
          const web = !props.isNativeMobile;
          const meta = [doc.type_label, doc.size_label, props.isNativeMobile && (doc.version ?? 0) > 1 ? `v${doc.version}` : ""]
            .filter(Boolean).join(" · ");
          return (
            <View
              class={`group min-w-0 max-w-full flex-row items-center rounded-(--radius-lg) bg-raised ${web ? "w-[300px] shadow-sm hover:shadow-md" : "w-full"}`}
              style={web ? {} : { borderWidth: nativeHairline(), borderColor: palette().colors.line }}
            >
              <BaseButton
                accessibilityLabel={t("files.openNamed", { name: doc.name })}
                onPress={preview}
                class={`flex-1 min-w-0 flex-row items-center gap-[11px] rounded-(--radius-lg) ${web ? "p-2" : "p-2.5"} active:bg-active`}
              >
                <View class="w-9 h-9 shrink-0 items-center justify-center rounded-(--radius-md)" style={{
                  backgroundColor: tile().fill,
                  borderColor: tile().border,
                  borderWidth: props.isNativeMobile ? nativeHairline() : 1,
                }}>
                  <Icon name={fileIcons[kind]} size={18} strokeWidth={1.7} color={tile().ink} />
                </View>
                <View class={`flex-1 min-w-0 ${web ? "" : "gap-px"}`}>
                  <Text class="text-sm font-medium text-foreground truncate" style={{
                    ...(web ? { fontSize: lookMetrics().fontSize.ui, lineHeight: lookMetrics().fontSize.ui * 1.5 }
                      : nativeTextStyle(palette().type.ui, "medium")), numberOfLines: 1,
                  }}>{doc.name}</Text>
                  <Text class="text-xs text-muted-foreground truncate" style={{
                    ...(web ? { fontSize: lookMetrics().fontSize.xs, lineHeight: lookMetrics().fontSize.xs * 1.5 }
                      : nativeTextStyle(palette().type.xs, "regular")), numberOfLines: 1,
                  }}>{meta}</Text>
                </View>
              </BaseButton>
              <If when={web}>
                <View class={`flex-row shrink-0 pr-1.5 ${props.isCompact ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"}`}>
                  <IconButton size="sm" icon="eye" accessibilityLabel={t("files.preview")} onPress={preview} />
                  <If when={canDownloadMedia(doc.url)}>
                    <IconButton size="sm" icon="download" accessibilityLabel={t("files.downloadName", { name: doc.name })} onPress={() => {
                      void downloadMedia(doc.url).catch(() => toast({ title: t("error.download"), tone: "danger" }));
                    }} />
                  </If>
                </View>
              </If>
            </View>
          );
        })}
      </View>
    </If>
  );

  const renderMessageRow = (msgAccessor: () => MessageViewDto, indexAccessor: () => number) => {
    const msg = () => msgAccessor();
    const isUser = () => msg().role === "user";
    const isLast = () => indexAccessor() === props.messages.length - 1;
    const isCopied = () => copiedMsgKey() === msg().key;
    const isSpeaking = () => props.speakingMessageId === msg().id;

    const persistedPhotos = () => props.toMediaPhotos(msg().attachments ?? []);
    const persistedDocs = () => props.toDocArtifacts(msg().attachments ?? []);
    const livePhotos = () => props.toMediaPhotos(msg().live_artifacts ?? []);
    const liveDocs = () => props.toDocArtifacts(msg().live_artifacts ?? []);
    const searchSources = () => props.extractSearchSources(msg().transcript_blocks);
    const hasUserFiles = () => persistedPhotos().length > 0 || persistedDocs().length > 0;
    const userGalleryWidth = () => {
      const count = persistedPhotos().length;
      const width = windowSize().width;
      if (props.isNativeMobile) return width * legacyPalette(activeLook()).userMessage.maxWidth / 100;
      return Math.min(count === 1 ? 360 : 420, width * (count === 1 ? 0.6 : 0.7));
    };
    const showDate = () => !props.isNativeMobile
      && (indexAccessor() === 0 || isUser())
      && needsDateSeparator(props.messages[indexAccessor() - 1]?.created_at, msg().created_at);
    const webRowPadding = () => {
      if (showDate()) return 0;
      if (indexAccessor() === 0) return 6;
      return isUser() ? 28 * lookMetrics().density : 16;
    };

    const metadataLine = () => {
      const parts: string[] = [];
      if (msg().model_name) parts.push(msg().model_name!);
      if (msg().effort) {
        parts.push(OchiInfo.effortLabel(msg().effort!, activeLocale()) || msg().effort!);
      }
      const duration = msg().process_header?.duration || msg().run_duration;
      if (duration) parts.push(duration);
      return parts.join(" · ");
    };

    const historicalDetail = () => {
      const rid = msg().run_id;
      return rid ? props.runDetails[rid] : undefined;
    };

    const inspectArtifactById = (artifactId: string) => {
      const all = [...(msg().live_artifacts ?? []), ...(msg().attachments ?? [])];
      const target = all.find((a) => a.id === artifactId);
      if (!target) return;
      if (target.kind === "image") {
        props.onOpenGallery(
          [{ id: target.id, url: props.resolveArtifactUrl(target.url), name: target.name }],
          0,
        );
      } else {
        props.onOpenDocument({
          id: target.id,
          name: target.name,
          mime_type: target.mime_type,
          kind: target.kind,
          type_label: target.type_label,
          size_label: target.size_label,
          url: props.resolveArtifactUrl(target.url),
          version: target.version,
        });
      }
    };

    const rowInner = (
      <View
        class={`group w-full self-center ${
          props.isNativeMobile || props.isCompact ? "max-w-[744px] px-3.5" : "max-w-[784px] px-5"
        } ${props.isNativeMobile ? (indexAccessor() === 0 ? "pt-1.5 pb-2" : "pt-5 pb-2") : ""} ${
          isUser() ? "items-end" : "items-start"
        }`}
        style={props.isNativeMobile ? undefined : { paddingTop: webRowPadding() }}
      >
        {/* User message */}
        <If when={isUser()}>
          <View class={`relative gap-1.5 items-end ${props.isNativeMobile ? "max-w-[84%]" : "max-w-[85%]"}`} style={{
            width: props.isNativeMobile && hasUserFiles() ? `${legacyPalette(activeLook()).userMessage.maxWidth}%` : undefined,
          }}>
            <If when={persistedPhotos().length > 0}>
              <PhotoGrid
                photos={persistedPhotos()}
                maxWidth={userGalleryWidth()}
                onPressPhoto={(idx) => props.onOpenGallery(persistedPhotos(), idx)}
              />
            </If>
            {renderFileCards(persistedDocs(), true)}

            <If when={(msg().answer_text || msg().copy_text).length > 0}>
              <View
                selectable={!props.isNativeMobile}
                class={`bg-user-bubble px-3.5 ${props.isNativeMobile ? "py-2.5" : "self-stretch py-[9px]"}`}
                style={bubbleRadiusStyle()}
              >
                <Text class="text-[15px] leading-[22px] text-user-bubble-foreground" style={props.isNativeMobile ? undefined : {
                  fontSize: lookMetrics().fontSize.ui,
                  lineHeight: lookMetrics().fontSize.ui * 1.5,
                  letterSpacing: lookMetrics().fontSize.ui * -0.003,
                }}>
                  {msg().answer_text || msg().copy_text}
                </Text>
              </View>
            </If>

            <If when={!props.isNativeMobile && !props.isCompact}>
              <View class="absolute right-0 top-full z-10 flex-row items-center gap-px pt-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <IconButton
                  icon={isCopied() ? "check" : "copy"}
                  size="sm"
                  accessibilityLabel={t("common.copy")}
                  onPress={() => markCopied(msg().key, msg().copy_text || msg().answer_text)}
                />
                <If when={canEdit(msg())}>
                  <IconButton icon="edit" size="sm" accessibilityLabel={t("chat.editMessage")} onPress={() => props.onEditUserMessage(msg())} />
                </If>
                <If when={canRetry(msg())}>
                  <IconButton icon="refresh" size="sm" accessibilityLabel={t("chat.message.resend")} onPress={() => props.onResendUserMessage(msg())} />
                </If>
              </View>
            </If>
          </View>
        </If>

        {/* Assistant message */}
        <If when={!isUser()}>
          <View class={`w-full min-w-0 ${props.isNativeMobile ? "gap-2" : "gap-3"}`}>
            <If when={msg().routine_header}>
              {(rh) => <Text class="text-[11px] font-mono text-muted-foreground">{rh()}</Text>}
            </If>

            {/* Chronological transcript blocks (process timelines + interim prose) */}
            <If
              when={msg().show_process && (msg().transcript_blocks?.length ?? 0) > 0}
              else={
                <If when={msg().show_process ? msg().process_header : null}>
                  {(hdr) => (
                    <ProcessTimeline
                      header={hdr()}
                      rows={historicalDetail()?.rows ?? []}
                      deferredRows={Boolean(msg().run_id) && !msg().is_live && (!historicalDetail() || Boolean(historicalDetail()?.loading || historicalDetail()?.failed))}
                      detailFailed={historicalDetail()?.failed}
                      createdAt={msg().created_at}
                      onExpandChange={(open) => props.onExpandHistoricalProcess(msg(), open)}
                      onInspectArtifact={inspectArtifactById}
                    />
                  )}
                </If>
              }
            >
              <View class={`min-w-0 ${props.isNativeMobile ? "gap-2" : "gap-3"}`}>
                {(msg().transcript_blocks ?? []).map((blk) => {
                  if (blk.kind === "prose") {
                    return (
                      <MarkdownView
                        markdown={blk.text}
                        streaming={blk.streaming}
                        selectable={assistantSelectable() && !blk.streaming}
                        selectionMenu={assistantSelectionMenu(msg())}
                        onImagePress={(img) =>
                          props.onOpenGallery([{ id: img.src, url: img.src, name: img.alt ?? "" }], 0)
                        }
                      />
                    );
                  }
                  const hdr: HeaderModel = msg().process_header ?? {
                    id: blk.key,
                    state: msg().is_live ? "running" : "done",
                    label: t("process.title"),
                    sub: "",
                    mono: false,
                    counted_tools: blk.rows.length,
                    families: [],
                    duration: "",
                  };
                  return (
                    <ProcessTimeline
                      header={hdr}
                      rows={blk.rows}
                      createdAt={msg().created_at}
                      onInspectArtifact={inspectArtifactById}
                    />
                  );
                })}
              </View>
            </If>

            <SearchSources sources={searchSources()} />

            <If when={!msg().show_process && msg().is_live && msg().work_status?.label}>
              <View class="flex-row items-center gap-2 py-1">
                <LoadingDots label={msg().work_status?.label} />
              </View>
            </If>

            <If
              when={
                msg().answer_text.length > 0 &&
                !(
                  msg().show_process &&
                  (msg().transcript_blocks ?? []).some((blk) => blk.kind === "prose")
                )
              }
            >
              <MarkdownView
                markdown={msg().answer_text}
                streaming={msg().is_live && !msg().waiting_card}
                selectable={assistantSelectable() && !(msg().is_live && !msg().waiting_card)}
                selectionMenu={assistantSelectionMenu(msg())}
                onImagePress={(img) =>
                  props.onOpenGallery([{ id: img.src, url: img.src, name: img.alt ?? "" }], 0)
                }
              />
            </If>

            {/* Humanized WaitingCard & settled DecisionReceipts */}
            <If when={msg().waiting_card}>
              {(wc) => (
                <WaitingCard
                  card={wc()}
                  submitting={props.waitingSubmittingId === wc().checkpoint_id}
                  onRespond={(answer) => props.onWaitingRespond(msg(), answer)}
                />
              )}
            </If>

            <If when={(msg().decisions?.length ?? 0) > 0}>
              <View class="gap-1">
                {(msg().decisions ?? []).map((dec) => (
                  <DecisionReceipt receipt={dec} />
                ))}
              </View>
            </If>

            {/* Assistant media / document attachments & live artifacts */}
            <If when={persistedPhotos().length > 0 || livePhotos().length > 0}>
              <PhotoGrid
                photos={[...livePhotos(), ...persistedPhotos()]}
                maxWidth={props.isNativeMobile ? windowSize().width - 28 : undefined}
                class={props.isNativeMobile ? "my-2" : "my-2.5"}
                onPressPhoto={(idx) =>
                  props.onOpenGallery([...livePhotos(), ...persistedPhotos()], idx)
                }
              />
            </If>

            {renderFileCards([...liveDocs(), ...persistedDocs()], false)}

            {/* Inline error or stopped status */}
            <If when={msg().error_message}>
              {(errText) => (
                <View
                  class={`flex-row items-center gap-2 rounded-(--radius-md) px-3 py-2 mt-1 ${
                    msg().run_status === "cancelled"
                      ? "bg-hover border border-border"
                      : "bg-danger-soft border border-danger-line"
                  }`}
                >
                  <Icon
                    name="alert-circle"
                    size={14}
                    tone={msg().run_status === "cancelled" ? "muted" : "destructive"}
                  />
                  <Text
                    class={`flex-1 text-[13px] ${
                      msg().run_status === "cancelled" ? "text-ink-2" : "text-destructive"
                    }`}
                  >
                    {errText()}
                  </Text>
                  <If when={canRetry(msg())}>
                    <Button
                      size="sm"
                      variant="secondary"
                      label={t("common.retry")}
                      onPress={() => props.onRetryFailedRun(msg())}
                    />
                  </If>
                </View>
              )}
            </If>

            {/* Assistant actions & metadata row (hidden while active unless speaking) */}
            <If when={!msg().is_live || isSpeaking()}>
              <View
                class={`flex-row items-center gap-1 mt-1.5 -ml-1.5 transition-opacity ${
                  props.isNativeMobile || isLast() || isSpeaking()
                    ? "opacity-100"
                    : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                }`}
              >
                <IconButton
                  icon={isCopied() ? "check" : "copy"}
                  size={props.isNativeMobile ? "md" : "sm"}
                  accessibilityLabel={t("chat.copyReply")}
                  onPress={() => markCopied(msg().key, msg().copy_text || msg().answer_text)}
                />

                <If when={props.isNativeMobile && (msg().copy_text || msg().answer_text).trim().length > 0}>
                  <IconButton
                    icon="share"
                    size={props.isNativeMobile ? "md" : "sm"}
                    accessibilityLabel={t("chat.shareReply")}
                    onPress={() => props.onShareMessage(msg().copy_text || msg().answer_text)}
                  />
                </If>

                <If
                  when={
                    speechCapabilities().serverReadAloudEnabled &&
                    (msg().copy_text || msg().answer_text).trim().length > 0
                  }
                >
                  <IconButton
                    icon={isSpeaking() ? "volume-x" : "volume"}
                    size={props.isNativeMobile ? "md" : "sm"}
                    selected={isSpeaking()}
                    loading={props.speakingLoading && isSpeaking()}
                    accessibilityLabel={
                      isSpeaking() ? t("chat.message.stopSpeech") : t("chat.message.readAloud")
                    }
                    onPress={() => props.onToggleReadAloud(msg())}
                  />
                </If>

                <If when={canRetry(msg())}>
                  <IconButton
                    icon="refresh"
                    size={props.isNativeMobile ? "md" : "sm"}
                    accessibilityLabel={t("chat.message.regenerate")}
                    onPress={() => props.onRequestRegenerate(msg())}
                  />
                </If>

                <If when={metadataLine().length > 0}>
                  <Text
                    class="ml-1.5 flex-1 text-[11px] font-mono text-subtle truncate"
                    style={{ numberOfLines: 1 }}
                  >
                    {metadataLine()}
                  </Text>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>
    );

    return (
      <View class="w-full">
        <If when={showDate()}>
          <ConversationDate at={msg().created_at} first={indexAccessor() === 0} />
        </If>
        <If
          when={!(isAndroidNative && !isUser())}
          else={rowInner}
        >
          <OchiContextMenu
            entries={buildDesktopMenuEntries(msg())}
            nativeItems={buildNativeMenuItems(msg())}
            onNativeSelect={(id) => handleNativeMenuSelect(msg(), id)}
            trigger={rowInner}
          />
        </If>
      </View>
    );
  };

  const renderEmptyHero = () => {
    if (props.isNativeMobile) {
      const short = () => windowSize().height < 460;
      const twoCols = () => windowSize().width >= 600;
      const nativeType = () => legacyPalette(activeLook()).type;
      const scaled = (size: number) => Math.round(size * nativeFontScale() * 10) / 10;
      const subtitleSize = () => scaled(nativeType().ui) + 1;
      const suggestionSize = () => scaled(nativeType().sm);

      return (
        <View class="flex-1 w-full items-center" style={{ paddingBottom: props.composerHeight }}>
          <View class={`w-full max-w-[640px] items-center px-5 ${short() ? "py-3" : "py-6"}`}>
            <View class="items-center gap-1.5">
              <Text
                role="header"
                class="font-semibold text-foreground text-center"
                style={{
                  numberOfLines: 2,
                  fontSize: Math.round((short() ? 22 : 26) * nativeFontScale()),
                  lineHeight: Math.round((short() ? 28 : 32) * nativeFontScale()),
                  letterSpacing: -0.4,
                }}
              >
                {props.greetingText}
              </Text>
              <Text class="text-muted-foreground text-center" style={{
                fontSize: subtitleSize(),
                lineHeight: Math.round(subtitleSize() * 1.45),
              }}>
                {t("chat.hero.sub")}
              </Text>
            </View>

            <If when={!short()}>
              <View
                class={`w-full mt-6 gap-2 ${
                  twoCols() ? "flex-row flex-wrap" : ""
                }`}
              >
                {props.suggestions.map((item) => (
                  <BaseButton
                    onPress={() => props.onSelectSuggestion(item.text)}
                    class="min-h-[44px] flex-row items-center gap-2.5 bg-raised px-3.5 py-2.5 active:bg-sunken"
                    style={{
                      borderRadius: lookMetrics().radius.md,
                      borderWidth: 1 / Math.max(1, pixelRatio()),
                      borderColor: legacyPalette(activeLook()).colors.line,
                      width: twoCols() ? undefined : "100%",
                      flexBasis: twoCols() ? "48%" : undefined,
                      flexGrow: twoCols() ? 1 : undefined,
                    }}
                  >
                    <Icon name={item.icon} size={16} strokeWidth={1.75} tone="muted" />
                    <Text
                      class="flex-1 min-w-0 font-normal text-ink-2"
                      style={{
                        numberOfLines: 2,
                        fontSize: suggestionSize(),
                        lineHeight: Math.round(suggestionSize() * 1.4),
                      }}
                    >
                      {item.text}
                    </Text>
                  </BaseButton>
                ))}
              </View>
            </If>
          </View>
        </View>
      );
    }

    const titleSize = () => Math.min(34, Math.max(26, windowSize().width * 0.034));
    const subtitleSize = () => lookMetrics().fontSize.ui + 1;
    const suggestionSize = () => lookMetrics().fontSize.sm;
    return (
      <View class="w-full items-center px-5 pb-7">
        <View class="w-full max-w-[680px] items-center">
          <Text
            role="header"
            class="font-semibold text-foreground text-center tracking-[-0.03em]"
            style={{
              fontSize: titleSize(),
              lineHeight: titleSize() * 1.15,
            }}
          >
            {props.greetingText}
          </Text>
          <Text class="mt-2 text-muted-foreground text-center" style={{
            fontSize: subtitleSize(),
            lineHeight: subtitleSize() * 1.5,
          }}>
            {t("chat.hero.sub")}
          </Text>

          <View class="mt-6 w-full max-w-[640px] flex-row flex-wrap justify-center gap-2">
            {props.suggestions.map((item) => (
              <BaseButton
                onPress={() => props.onSelectSuggestion(item.text)}
                class="h-[34px] max-w-full flex-row items-center gap-2 rounded-(--radius-pill) pl-[11px] pr-[13px] hover:bg-hover active:bg-active transition-colors"
                style={{ boxShadow: `0 0 0 1px ${token("line-strong")}` }}
              >
                <Icon name={item.icon} size={14} tone="muted" />
                <Text class="font-medium text-ink-2 shrink min-w-0" style={{
                  fontSize: suggestionSize(),
                  lineHeight: suggestionSize() * 1.5,
                  letterSpacing: lookMetrics().fontSize.ui * -0.003,
                }}>
                  {item.text}
                </Text>
              </BaseButton>
            ))}
          </View>
        </View>
      </View>
    );
  };

  const renderMessages = () => (
    <View class="flex-1 min-h-0 relative">
      <List
        testID="conversation-transcript"
        ref={(node) => {
          listRefLocal = node;
          props.setListRef(node);
        }}
        each={props.messages}
        keyExtractor={(item) => item.key}
        estimatedItemSize={116}
        initialScrollAtEnd
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={platform.os === "ios" ? "interactive" : props.isNativeMobile ? "on-drag" : undefined}
        maintainVisibleContentPosition={{
          autoscrollToBottomThreshold: 64,
          animated: true,
        }}
        onScroll={(e) => {
          const distFromBottom = e.contentSize.height - e.size.height - e.offset.y;
          scrolledAway.set(distFromBottom > 120);
        }}
        class="flex-1"
        contentClass={props.isNativeMobile ? "pt-3" : "pt-3.5"}
        contentStyle={{ paddingBottom: transcriptBottomInset(props.composerHeight, props.isNativeMobile) }}
        header={
          <If when={props.hasOlder}>
            <View class="items-center py-2">
              <If
                when={props.loadingOlder}
                else={
                  <Button
                    size="sm"
                    variant="ghost"
                    label={t("chat.message.loadEarlier")}
                    onPress={props.onLoadEarlier}
                  />
                }
              >
                <LoadingDots label={t("chat.message.loadEarlier")} />
              </If>
            </View>
          </If>
        }
        footer={
          <View class="w-full max-w-[744px] self-center px-4 pt-1 pb-3 gap-2">
            <RunInstructionStatus
              items={props.instructions}
              retryAvailable={props.retryInstructionAvailable}
              onRetry={props.onRetryInstruction}
            />

            <If when={props.activeBotSuggestion}>
              {(sug) => (
                <Card variant="raised" padding="sm" class="gap-2.5 border-accent-line">
                  <View class="flex-row items-center gap-2.5">
                    <BotAvatar
                      botId={sug().bot.id}
                      avatar={sug().bot.avatar}
                      size={28}
                      mood="idle"
                    />
                    <View class="flex-1 min-w-0">
                      <Text class="text-[13px] font-medium text-foreground truncate" style={{ numberOfLines: 1 }}>
                        {t("bots.handles", { name: sug().bot.name })}
                      </Text>
                      <Text class="text-xs text-muted-foreground truncate" style={{ numberOfLines: 1 }}>
                        {t("bots.suggestionLabel", { name: sug().bot.name })}
                      </Text>
                    </View>
                    <IconButton
                      icon="x"
                      size="sm"
                      accessibilityLabel={t("bots.dismiss")}
                      onPress={() => props.onDismissBotSuggestion(sug().messageId)}
                    />
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      label={t("bots.openDraftIn", { name: sug().bot.name })}
                      onPress={() => props.onOpenBotHandoffDirect(sug().bot.id)}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      label={t("bots.chooseContext")}
                      onPress={() => props.onOpenBotHandoffModal(sug().bot.id)}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      label={t("bots.keepHere")}
                      onPress={() => props.onDismissBotSuggestion(sug().messageId)}
                    />
                  </View>
                </Card>
              )}
            </If>
          </View>
        }
      >
        {(item, idx) => renderMessageRow(item, idx)}
      </List>

      {/* Floating circular Jump-to-latest pill */}
      <If when={scrolledAway() && props.messages.length > 0}>
        <View
          style={{ pointerEvents: "box-none", bottom: props.isNativeMobile ? props.composerHeight + 27 : Math.max(150, props.composerHeight + 12) }}
          class="absolute left-0 right-0 items-center"
        >
          <BaseButton
            accessibilityLabel={t("chat.latestMessages")}
            onPress={() => {
              scrolledAway.set(false);
              listRefLocal?.scrollToEnd({ animated: true });
            }}
            class="w-9 h-9 rounded-(--radius-pill) bg-raised border border-border items-center justify-center hover:bg-hover active:bg-active"
            style={{
              boxShadow: "0 4px 12px rgba(0,0,0,0.12)",
            }}
          >
            <Icon name="arrow-down" size={16} tone="foreground" />
          </BaseButton>
        </View>
      </If>
    </View>
  );

  return (
    <If
      when={props.messages.length > 0}
      else={
        <If when={props.loading} else={renderEmptyHero()}>
          <View class="flex-1 min-h-0 overflow-hidden">
            <View class="w-full max-w-[720px] self-center px-5 py-8 gap-3">
              <View class="self-end w-[46%] h-10 rounded-(--radius-bubble) bg-sunken" />
              <SkeletonRow class="w-[92%] h-4 rounded-(--radius-xs)" />
              <SkeletonRow class="w-[78%] h-4 rounded-(--radius-xs)" />
              <SkeletonRow class="w-[54%] h-4 rounded-(--radius-xs)" />
            </View>
          </View>
        </If>
      }
    >
      {renderMessages()}
    </If>
  );
}
