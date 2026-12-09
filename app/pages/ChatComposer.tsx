import {
  Canvas,
  Image,
  Path2D,
  Scroll,
  Text,
  View,
  effect,
  keymap,
  platform,
  signal,
  token,
  windowSize,
  type InputRef,
} from "nsh";
import {
  Button as BaseButton,
  Input as BaseInput,
  MenuButton,
  Tooltip,
  type MenuButtonItem,
} from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { OchiInfo } from "ochi/core";
import { sendKey } from "../lib/displayPreferences";
import { LOOK_METRICS, legacyPalette } from "../theme/looks";
import { activeLook, speechCapabilities } from "../lib/state";
import { nativeHairline } from "../shell/NativeSidebarChrome";
import { nativeComposerMaterial } from "../ui/ComposerDock";
import { ComposerPlaceholder, drawsComposerPlaceholder } from "../ui/ComposerPlaceholder";
import {
  Button,
  Icon,
  IconButton,
  LoadingDots,
  OchiMenu,
  OchiPopover,
  type OchiMenuEntry,
} from "../ui";
import { NativeComputerSwitch } from "../ui/NativeComputerSwitch";
import type { Attachments } from "./conversation/composer";
import type { Dictation } from "./conversation/dictation";
import type {
  ComposerAttachment,
  ComposerReasoning,
  ModelDto,
  PendingRunDto,
} from "./SessionChatTypes";

export interface ChatComposerProps {
  isNativeMobile: boolean;
  isCompact: boolean;
  inline?: boolean;
  draft: string;
  canSend: boolean;
  posting: boolean;
  isRunning: boolean;
  stopping: boolean;
  canSupplement: boolean;
  supportsModelPicker: boolean;
  threadIsPersisted: boolean;
  computerEnabled: boolean;
  effectiveMemoryOn: boolean;
  memoryBadgeLabel: string;
  accountMemoryOn: boolean;
  editingMessageId: string | null;
  queuedRuns: readonly PendingRunDto[];
  files: Attachments;
  resolvedModel: ModelDto | null;
  resolvedEffort: string;
  reasoning: ComposerReasoning | null;
  models: readonly ModelDto[];
  activeLocale: string;
  dictation: Dictation;
  errorMessage?: string | null;
  setInputRef: (ref: InputRef | null) => void;
  onChangeDraft: (next: string) => void;
  onSend: () => void;
  onSupplement: () => void;
  onStopAndSend?: () => void;
  onStopRun: () => void;
  onCancelEdit: () => void;
  onOpenQueuedEdit: (run: PendingRunDto) => void;
  onCancelQueued: (runId: string) => void;
  onToggleComputer: () => void;
  onSetMemory: (enabled: boolean) => void;
  onSelectModel: (model: ModelDto) => void;
  onSelectEffort: (effort: string) => void;
  onSelectBudget: (budget: number) => void;
  onToggleReasoning: () => void;
  onStartDictation: () => void;
}

const CPU_PATHS = [
  "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z",
  "M9 8h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z",
  "M12 2v2",
  "M12 20v2",
  "M17 2v2",
  "M17 20v2",
  "M7 2v2",
  "M7 20v2",
  "M2 12h2",
  "M2 17h2",
  "M2 7h2",
  "M20 12h2",
  "M20 17h2",
  "M20 7h2",
] as const;

const BOOK_USER_PATHS = [
  "M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20",
  "M12 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  "M15 13a3 3 0 1 0-6 0",
] as const;

const SKIP_FORWARD_PATHS = ["M6 4l12 8-12 8V4z", "M20 4v16"] as const;

function composerTooltip(label: string) {
  return (
    <Tooltip placement="top" class="bg-popover rounded-(--radius-sm) p-1.5">
      <Text class="text-xs text-foreground">{label}</Text>
    </Tooltip>
  );
}

const GLYPH_PATH_CACHE = new Map<string, Path2D>();
function cachedGlyphPath(d: string): Path2D {
  let p = GLYPH_PATH_CACHE.get(d);
  if (!p) {
    p = new Path2D(d);
    GLYPH_PATH_CACHE.set(d, p);
  }
  return p;
}

function renderStrokeGlyph(paths: readonly string[], size: number, color: string) {
  return (
    <Canvas
      style={{ width: size, height: size }}
      draw={(cx, dim) => {
        const w = dim.width || size;
        const h = dim.height || size;
        cx.save();
        cx.scale(Math.min(w, h) / 24, Math.min(w, h) / 24);
        cx.strokeStyle = color;
        cx.lineWidth = 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        for (const d of paths) {
          cx.stroke(cachedGlyphPath(d));
        }
        cx.restore();
      }}
    />
  );
}

function filePreviewDataUrl(att: ComposerAttachment): string | null {
  if (!att.mimeType.startsWith("image/")) return null;
  if (att.artifact?.url) return att.artifact.url;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function" && typeof Blob !== "undefined") {
    return URL.createObjectURL(new Blob([new Uint8Array(att.bytes)], { type: att.mimeType }));
  }
  return null;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function ChatComposer(props: ChatComposerProps) {
  const attachments = () => props.files.items();
  const efforts = () => props.resolvedModel?.efforts ?? [];
  const dictationState = () => props.dictation.state();
  const speechAvailable = () => speechCapabilities().resolvedDictationSource !== "unavailable";
  const toggleDictation = () => {
    const state = dictationState();
    if (state === "recording" || state === "starting") void props.dictation.finish();
    else props.onStartDictation();
  };
  const focused = signal(false);
  const dragging = signal(false);
  const memoryOpen = signal(false);
  const modelSearchOpen = signal(false);
  const modelQuery = signal("");
  const budgetOpen = signal(false);
  const budgetDraft = signal<string | null>(null);

  const handlePrimarySubmit = () => {
    if (props.isNativeMobile && canAddInstruction()) {
      props.onSupplement();
      return;
    }
    if (readyToSend()) props.onSend();
  };

  // Support "mod" (Cmd/Ctrl+Enter) send key on desktop/Web while composer is focused.
  effect(() => {
    if (props.isNativeMobile || !focused() || sendKey() !== "mod") {
      return;
    }
    return keymap.bind(
      "mod+enter",
      () => {
        handlePrimarySubmit();
      },
      { when: "always", overFocused: true },
    );
  });

  const triggerHaptic = () => {
    if (props.isNativeMobile) Haptics.selection();
  };

  const vpWidth = () => windowSize().width;
  const showChipLabels = () => vpWidth() >= 560;
  const isQuiet = () => activeLook() === "quiet";
  const composerRadius = () => LOOK_METRICS_RADIUS_COMPOSER(activeLook());
  const nativeColors = () => legacyPalette(activeLook()).colors;
  const isIOS = platform.os === "ios";
  const composerShadow = () => {
    const shadow = legacyPalette(activeLook()).shadow.composer;
    if (props.isNativeMobile) return shadow;
    const outline = `0 0 0 1px ${token(focused() ? "accent-line" : "line-strong")}`;
    if (!focused()) return `${outline}, ${shadow}`;
    return `${outline}, 0 0 0 4px ${token("accent-soft")}, ${shadow}`;
  };
  const webInputSize = () => LOOK_METRICS[activeLook()].fontSize.ui + 1;
  const webSendSize = () => vpWidth() <= 760 ? 40 : 32;

  const bottomPadding = () => {
    if (props.inline || props.isNativeMobile) return 0;
    return props.isCompact ? 10 : 18;
  };

  const horizontalPadding = () => {
    if (props.inline) return 0;
    if (props.isNativeMobile) return 10;
    return props.isCompact ? 10 : 20;
  };

  const readyToSend = () =>
    props.canSend &&
    !attachments().some((a) => a.status === "uploading") &&
    dictationState() !== "starting" &&
    dictationState() !== "recording" &&
    dictationState() !== "transcribing" &&
    !props.posting;

  const canAddInstruction = () =>
    props.isRunning &&
    props.canSupplement &&
    props.draft.trim().length > 0 &&
    attachments().length === 0 &&
    readyToSend();

  // ── Menus / Native MenuButton Items ────────────────────────────────────────

  const attachMenuEntries = (): OchiMenuEntry[] => [
    {
      id: "file",
      label: t("composer.uploadFile"),
      icon: "file",
      onSelect: () => void props.files.pickFiles(),
    },
    {
      id: "image",
      label: t("composer.uploadImage"),
      icon: "image",
      onSelect: () => void props.files.pickImages(),
    },
  ];

  const attachNativeItems = (): MenuButtonItem[] => {
    const items: MenuButtonItem[] = [];
    items.push(
      {
        id: "photos",
        label: t("files.attachment.photos"),
        icon: "photo.on.rectangle",
      },
      {
        id: "files",
        label: t("files.attachment.file"),
        icon: "doc",
      },
    );
    return items;
  };

  const memoryNativeItems = (): MenuButtonItem[] => [
    {
      id: "mem-on",
      label: t("chat.sessionMemory.on"),
      icon: "brain",
      checked: props.effectiveMemoryOn,
      disabled: props.threadIsPersisted,
    },
    {
      id: "mem-off",
      label: t("chat.sessionMemory.off"),
      icon: "brain",
      checked: !props.effectiveMemoryOn,
      disabled: props.threadIsPersisted,
    },
  ];

  const availableModels = () => props.models.filter((m) => m.enabled && m.available);

  const filteredModelGroups = () => {
    const query = modelQuery().trim().toLowerCase();
    const groups = new Map<string, ModelDto[]>();
    for (const model of availableModels()) {
      const provider = model.provider_name ?? "";
      if (query && ![model.name, model.remote_model, provider].some((value) => value.toLowerCase().includes(query))) continue;
      const group = groups.get(provider);
      if (group) group.push(model);
      else groups.set(provider, [model]);
    }
    return [...groups];
  };

  const modelNativeItems = (): MenuButtonItem[] => {
    const list = availableModels();
    if (list.length === 0) {
      return [{ id: "empty", label: t("composer.noModels"), disabled: true }];
    }
    const activeId = props.resolvedModel?.id;
    return [
      {
        id: "models-group",
        label: t("composer.chooseModel"),
        inline: true,
        singleSelection: true,
        items: list.map((m) => ({
          id: m.id,
          label: m.context_window > 0 ? `${m.name} (${OchiInfo.contextLabel(m.context_window)})` : m.name,
          checked: m.id === activeId,
        })),
      },
    ];
  };

  const effortMenuEntries = (): OchiMenuEntry[] =>
    ["", ...efforts().filter(Boolean)].map((eff) => ({
      id: eff || "default-effort",
      label: eff ? OchiInfo.effortLabel(eff, props.activeLocale) || eff : t("common.default"),
      checked: eff === props.resolvedEffort,
      onSelect: () => props.onSelectEffort(eff),
    }));

  const effortNativeItems = (): MenuButtonItem[] => [
    {
      id: "efforts-group",
      label: t("chat.model.thinkingLevel"),
      inline: true,
      singleSelection: true,
      items: efforts().map((eff) => ({
        id: eff,
        label: OchiInfo.effortLabel(eff, props.activeLocale) || eff,
        checked: eff === props.resolvedEffort,
      })),
    },
  ];

  const renderAttachControl = () => {
    const triggerBtn = (
      <BaseButton
        accessibilityLabel={t("composer.addFile")}
        class={`${props.isNativeMobile ? "w-9 h-9" : "w-7.5 h-7.5"} rounded-(--radius-md) items-center justify-center hover:bg-hover active:bg-active transition-colors`}
      >
        <Icon name="plus" size={props.isNativeMobile ? 17 : 15} tone="muted" />
      </BaseButton>
    );

    if (props.isNativeMobile) {
      return (
        <MenuButton
          accessibilityLabel={t("composer.addFile")}
          items={attachNativeItems()}
          onSelect={({ id }) => {
            triggerHaptic();
            if (id === "photos") void props.files.pickImages();
            else if (id === "files") void props.files.pickFiles();
          }}
          class="w-9 h-9 rounded-(--radius-md) items-center justify-center active:bg-active"
        >
          <Icon name="plus" size={17} tone="muted" />
        </MenuButton>
      );
    }

    return (
      <OchiMenu
        placement="top"
        align="start"
        entries={attachMenuEntries()}
        trigger={triggerBtn}
      />
    );
  };

  const renderMemoryControl = () => {
    if (props.isNativeMobile) {
      return (
        <MenuButton
          title={t("chat.sessionMemory.title")}
          accessibilityLabel={t("chat.sessionMemory.title")}
          items={memoryNativeItems()}
          onSelect={({ id }) => {
            triggerHaptic();
            if (id === "mem-on") props.onSetMemory(true);
            else if (id === "mem-off") props.onSetMemory(false);
          }}
          class={`h-9 px-2 rounded-(--radius-md) flex-row items-center gap-1.5 active:bg-active ${
            props.effectiveMemoryOn ? "" : "opacity-65"
          }`}
        >
          <Icon
            name="brain"
            size={15}
            tone={props.effectiveMemoryOn ? "primary" : "muted"}
          />
          <If when={showChipLabels()}>
            <Text class="text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
              {props.memoryBadgeLabel}
            </Text>
          </If>
        </MenuButton>
      );
    }

    return (
      <OchiPopover
        open={memoryOpen()}
        placement="top"
        align="start"
        onOpenChange={(open) => memoryOpen.set(open)}
        popupClass="w-[280px] p-2 gap-1.5"
        trigger={
          <BaseButton
            accessibilityLabel={t("chat.sessionMemory.title")}
            class={`h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1.5 shrink-0 hover:bg-hover active:bg-active transition-colors ${
              props.effectiveMemoryOn ? "" : "opacity-65"
            }`}
          >
            {renderStrokeGlyph(
              BOOK_USER_PATHS,
              14,
              props.effectiveMemoryOn ? token("muted-foreground") : token("subtle"),
            )}
            <If when={showChipLabels()}>
              <Text class="text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
                {props.memoryBadgeLabel}
              </Text>
            </If>
          </BaseButton>
        }
      >
        <View class="gap-1.5">
          <Text class="px-2 pt-1 text-[12px] font-semibold text-foreground">
            {props.memoryBadgeLabel}
          </Text>
          <Text class="px-2 pb-1 text-[11px] leading-[16px] text-muted-foreground">
            {props.effectiveMemoryOn
              ? props.accountMemoryOn
                ? t("chat.sessionMemory.onHint")
                : t("chat.sessionMemory.globalHint")
              : t("chat.sessionMemory.offHint")}
          </Text>
          <BaseButton
            disabled={props.threadIsPersisted}
            onPress={() => {
              props.onSetMemory(true);
              memoryOpen.set(false);
            }}
            class="flex-row items-center justify-between px-2.5 py-2 rounded-(--radius-item) hover:bg-hover disabled:opacity-45"
          >
            <Text class="text-[12.5px] font-medium text-foreground">
              {t("chat.sessionMemory.enable")}
            </Text>
            <If when={props.effectiveMemoryOn}>
              <Icon name="check" size={13} tone="primary" />
            </If>
          </BaseButton>
          <BaseButton
            disabled={props.threadIsPersisted}
            onPress={() => {
              props.onSetMemory(false);
              memoryOpen.set(false);
            }}
            class="flex-row items-center justify-between px-2.5 py-2 rounded-(--radius-item) hover:bg-hover disabled:opacity-45"
          >
            <Text class="text-[12.5px] font-medium text-foreground">
              {t("chat.sessionMemory.disable")}
            </Text>
            <If when={!props.effectiveMemoryOn}>
              <Icon name="check" size={13} tone="primary" />
            </If>
          </BaseButton>
          <Text class="px-2 pt-1 text-[11px] leading-[15px] text-subtle">
            {props.threadIsPersisted
              ? t("chat.sessionMemory.fixed")
              : t("chat.sessionMemory.beforeSend")}
          </Text>
        </View>
      </OchiPopover>
    );
  };

  const renderModelControl = () => {
    const activeName = () => props.resolvedModel?.name ?? t("composer.chooseModel");
    if (props.isNativeMobile) {
      return (
        <MenuButton
          title={t("chat.model.title")}
          accessibilityLabel={t("composer.chooseModel")}
          items={modelNativeItems()}
          onSelect={({ id }) => {
            triggerHaptic();
            const chosen = availableModels().find((m) => m.id === id);
            if (chosen) props.onSelectModel(chosen);
          }}
          class="h-9 px-2 rounded-(--radius-md) flex-row items-center gap-1 max-w-[140px] active:bg-active"
        >
          <Text class="text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
            {activeName()}
          </Text>
          <Icon name="chevron-down" size={12} tone="subtle" />
        </MenuButton>
      );
    }

    return (
      <OchiPopover
        open={modelSearchOpen()}
        placement="top"
        align="end"
        onOpenChange={(open) => {
          modelSearchOpen.set(open);
          if (!open) modelQuery.set("");
        }}
        popupClass="w-[270px] p-1.5 gap-1"
        trigger={
          <BaseButton
            accessibilityLabel={t("composer.chooseModel")}
            class={`h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1.5 min-w-0 shrink ${
              showChipLabels() ? "max-w-[216px]" : "max-w-[148px]"
            } hover:bg-hover active:bg-active transition-colors`}
          >
            {renderStrokeGlyph(CPU_PATHS, 14, token("muted-foreground"))}
            <Text class="text-[12px] font-medium text-ink-2 truncate min-w-0 shrink" style={{ numberOfLines: 1 }}>
              {activeName()}
            </Text>
            <Icon name="chevron-down" size={12} tone="subtle" />
          </BaseButton>
        }
      >
        <View class="gap-1">
          <View class="px-1.5 pt-0.5 pb-1">
            <BaseInput
              value={modelQuery()}
              accessibilityLabel={t("composer.searchModels")}
              placeholder={t("composer.searchModels")}
              onChange={({ value }) => modelQuery.set(value)}
              class="h-8 px-2.5 rounded-(--radius-field) bg-sunken border border-border text-[12.5px] text-foreground"
            />
          </View>
          <Scroll class="max-h-[240px]" contentClass="gap-0.5">
            <If
              when={filteredModelGroups().length > 0}
              else={
                <Text class="px-2.5 py-3 text-[12px] text-muted-foreground text-center">
                  {t("composer.noModels")}
                </Text>
              }
            >
              {filteredModelGroups().map(([provider, group]) => (
                <View class="gap-0.5">
                  <If when={provider}>
                    <Text class="px-2.5 pt-1 text-[11px] text-subtle">{provider}</Text>
                  </If>
                  {group.map((m) => (
                    <BaseButton
                      selected={m.id === props.resolvedModel?.id}
                      onPress={() => {
                        props.onSelectModel(m);
                        modelSearchOpen.set(false);
                        modelQuery.set("");
                      }}
                      class="flex-row items-center justify-between gap-2 px-2.5 py-2 rounded-(--radius-item) hover:bg-hover active:bg-active"
                    >
                      <Text class="flex-1 text-[12.5px] font-medium text-foreground truncate" style={{ numberOfLines: 1 }}>
                        {m.name}
                      </Text>
                      <If when={m.context_window > 0}>
                        <Text class="text-[11px] font-mono text-subtle shrink-0">{OchiInfo.contextLabel(m.context_window)}</Text>
                      </If>
                      <If when={m.id === props.resolvedModel?.id}>
                        <Icon name="check" size={13} tone="primary" />
                      </If>
                    </BaseButton>
                  ))}
                </View>
              ))}
            </If>
          </Scroll>
        </View>
      </OchiPopover>
    );
  };

  const renderEffortControl = () => {
    const label = () => props.resolvedEffort
      ? OchiInfo.effortLabel(props.resolvedEffort, props.activeLocale) || props.resolvedEffort
      : t("common.default");
    if (props.isNativeMobile) {
      return (
        <MenuButton
          title={t("chat.model.thinkingLevel")}
          accessibilityLabel={t("chat.model.thinkingLevel")}
          items={effortNativeItems()}
          onSelect={({ id }) => {
            triggerHaptic();
            props.onSelectEffort(id);
          }}
          class="h-9 px-2 rounded-(--radius-md) flex-row items-center gap-1 active:bg-active"
        >
          <Text class="text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
            {label()}
          </Text>
        </MenuButton>
      );
    }

    return (
      <OchiMenu
        placement="top"
        align="end"
        entries={effortMenuEntries()}
        trigger={
          <BaseButton
            accessibilityLabel={t("chat.model.thinkingLevel")}
            tooltip={composerTooltip(t("process.reasoning.effortValue", { level: label() }))}
            class="h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1 shrink-0 hover:bg-hover active:bg-active transition-colors"
          >
            <Icon name="brain" size={14} tone="muted" />
            <If when={showChipLabels()}>
              <Text class="text-[12px] font-medium text-ink-2 truncate" style={{ numberOfLines: 1 }}>
                {label()}
              </Text>
            </If>
          </BaseButton>
        }
      />
    );
  };

  const sendButtonRadius = () =>
    props.isNativeMobile ? 999 : isQuiet() ? 14 : 7;

  const composing = signal(false);
  const placeholder = () =>
    props.isRunning && props.canSupplement
      ? t("composer.supplementPlaceholder")
      : props.isNativeMobile
        ? t("chat.placeholder")
        : t("composer.placeholder");

  const commitBudget = () => {
    const reasoning = props.reasoning;
    const draft = budgetDraft();
    if (reasoning?.kind !== "budget" || draft === null) return;
    budgetDraft.set(null);
    const parsed = Number(draft);
    if (!draft.trim() || !Number.isFinite(parsed)) return;
    props.onSelectBudget(Math.min(reasoning.max, Math.max(reasoning.min, Math.round(parsed))));
  };

  const renderBudgetControl = () => {
    const current = () => props.reasoning?.kind === "budget" ? props.reasoning.value : 0;
    const label = () => current().toLocaleString(props.activeLocale);
    return (
      <OchiPopover
        placement="top"
        align="end"
        open={budgetOpen()}
        onOpenChange={(open) => {
          if (!open) commitBudget();
          budgetOpen.set(open);
        }}
        trigger={
          <BaseButton
            accessibilityLabel={t("process.reasoning.budget")}
            tooltip={composerTooltip(t("process.reasoning.budgetValue", { count: label() }))}
            disabled={props.posting}
            class="h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1 shrink-0 hover:bg-hover active:bg-active"
          >
            <Icon name="brain" size={14} tone="muted" />
            <If when={showChipLabels()}>
              <Text class="text-[12px] font-medium text-ink-2">{label()}</Text>
            </If>
          </BaseButton>
        }
      >
        <View class="gap-1.5">
          <Text class="text-[12px] font-medium text-ink-2">{t("process.reasoning.budget")}</Text>
          <View class="flex-row items-center gap-2">
            <BaseInput
              accessibilityLabel={t("process.reasoning.budget")}
              keyboardType="numeric"
              value={budgetDraft() ?? String(current())}
              onChange={({ value }) => budgetDraft.set(value)}
              onBlur={commitBudget}
              onSubmit={commitBudget}
              class="w-24 h-8 rounded-(--radius-field) bg-sunken border border-border px-2 text-[12.5px] text-foreground"
            />
            <Text class="text-[11px] text-subtle">{t("common.tokens")}</Text>
          </View>
        </View>
      </OchiPopover>
    );
  };

  const reasoningOn = () => props.reasoning?.kind === "toggle" && props.reasoning.enabled;

  const renderMobileToolbar = () => {
    const compactModel = () => vpWidth() < 430;
    const showComputerText = () => vpWidth() >= 430;
    const showMemoryIcon = () => !props.isRunning && vpWidth() >= 360;
    const activeName = () => props.resolvedModel?.name ?? t("composer.chooseModel");
    const effortLabel = () =>
      OchiInfo.effortLabel(props.resolvedEffort, props.activeLocale) || props.resolvedEffort;

    return (
      <View class="flex-row items-center min-w-0" style={{ gap: 2 }}>
        <View class="flex-row items-center min-w-0 shrink" style={{ gap: 2 }}>
        <MenuButton
          accessibilityLabel={t("composer.addFile")}
          items={attachNativeItems()}
          onSelect={({ id }) => {
            triggerHaptic();
            if (id === "photos") void props.files.pickImages();
            else if (id === "files") void props.files.pickFiles();
          }}
          class="w-11 h-11 rounded-(--radius-md) items-center justify-center active:bg-hover"
        >
          <Icon name="plus" size={22} strokeWidth={1.8} tone="foreground" />
        </MenuButton>

        <If when={props.supportsModelPicker}>
          <MenuButton
            title={t("chat.model.title")}
            accessibilityLabel={t("composer.chooseModel")}
            items={modelNativeItems()}
            onSelect={({ id }) => {
              triggerHaptic();
              const chosen = availableModels().find((m) => m.id === id);
              if (chosen) props.onSelectModel(chosen);
            }}
            class={`min-h-[40px] min-w-[40px] shrink min-w-0 rounded-(--radius-md) flex-row items-center justify-center gap-1.5 px-2.5 active:bg-hover ${
              compactModel() ? "" : "max-w-[140px]"
            }`}
          >
            {renderStrokeGlyph(CPU_PATHS, 18, token("foreground"))}
            <If when={!compactModel()}>
              <Text
                class="text-[13px] font-medium text-foreground truncate max-w-[88px] shrink min-w-0"
                style={{ numberOfLines: 1 }}
              >
                {activeName()}
              </Text>
              <Icon name="chevron-down" size={12} tone="muted" />
            </If>
          </MenuButton>
        </If>

        <If when={props.supportsModelPicker && efforts().length > 0}>
          <MenuButton
            title={t("chat.model.thinkingLevel")}
            accessibilityLabel={t("chat.model.thinkingLevel")}
            items={effortNativeItems()}
            onSelect={({ id }) => {
              triggerHaptic();
              props.onSelectEffort(id);
            }}
            class="min-h-[44px] min-w-[44px] px-[5px] rounded-(--radius-md) flex-row items-center justify-center gap-1 active:bg-hover"
          >
            <Icon name="brain" size={17} strokeWidth={1.8} tone="muted" />
            <Text class="text-[12.5px] font-medium text-muted-foreground truncate" style={{ numberOfLines: 1 }}>
              {effortLabel()}
            </Text>
          </MenuButton>
        </If>

        <If when={showMemoryIcon()}>
          <MenuButton
            title={t("chat.sessionMemory.title")}
            accessibilityLabel={t("chat.sessionMemory.title")}
            items={memoryNativeItems()}
            onSelect={({ id }) => {
              triggerHaptic();
              if (id === "mem-on") props.onSetMemory(true);
              else if (id === "mem-off") props.onSetMemory(false);
            }}
            class="w-11 h-11 rounded-(--radius-md) items-center justify-center active:bg-hover"
          >
            {renderStrokeGlyph(
              BOOK_USER_PATHS,
              17,
              props.effectiveMemoryOn && props.accountMemoryOn ? token("ink-2") : token("subtle"),
            )}
          </MenuButton>
        </If>

        </View>

        <View class="flex-1 min-w-[2px]" />

        <View class="flex-row items-center shrink-0" style={{ gap: 2 }}>
        <View class="flex-row items-center min-h-[44px]" style={{ gap: 2 }}>
          <Icon
            name="monitor"
            size={16}
            strokeWidth={1.8}
            tone={props.computerEnabled ? "ink2" : "muted"}
          />
          <If when={showComputerText()}>
            <Text
              class={`text-[12.5px] font-medium ${
                props.computerEnabled ? "text-ink-2" : "text-muted-foreground"
              }`}
            >
              {props.computerEnabled ? t("chat.model.on") : t("chat.model.off")}
            </Text>
          </If>
          <NativeComputerSwitch
            checked={props.computerEnabled}
            disabled={props.posting}
            accessibilityLabel={t("computer.allow")}
            onChange={() => {
              triggerHaptic();
              props.onToggleComputer();
            }}
          />
        </View>

        <If when={speechAvailable()}>
          <IconButton
            icon={dictationState() === "recording" ? "square" : "mic"}
            size="md"
            selected={dictationState() === "recording"}
            accessibilityLabel={t("composer.voiceInput")}
            onPress={toggleDictation}
          />
        </If>

        <If when={props.isRunning && canAddInstruction()}>
          <Button
            size="sm"
            variant="secondary"
            label={t("composer.supplement")}
            accessibilityLabel={t("composer.supplementLabel")}
            onPress={props.onSupplement}
          />
        </If>

        <If when={props.isRunning && readyToSend()}>
          <IconButton
            icon="arrow-up"
            size="md"
            variant="secondary"
            accessibilityLabel={t("composer.queue")}
            onPress={props.onSend}
          />
        </If>

        <If
          when={props.isRunning}
          else={
            <BaseButton
              accessibilityLabel={t("common.send")}
              disabled={!readyToSend()}
              onPress={props.onSend}
              class="items-center justify-center shrink-0 transition-colors disabled:opacity-100"
              style={{
                width: 38,
                height: 38,
                marginRight: 2,
                borderRadius: 999,
                backgroundColor: readyToSend() ? token("primary") : token("hover"),
              }}
            >
              <Icon
                name="arrow-up"
                size={20}
                strokeWidth={2}
                color={readyToSend() ? token("primary-foreground") : token("subtle")}
              />
            </BaseButton>
          }
        >
          <BaseButton
            accessibilityLabel={t("composer.stopTask")}
            disabled={props.stopping || props.posting}
            onPress={props.onStopRun}
            class="items-center justify-center shrink-0 bg-destructive hover:bg-destructive/90 active:bg-destructive/85 disabled:opacity-50 transition-colors"
            style={{
              width: 38,
              height: 38,
              marginRight: 2,
              borderRadius: 999,
            }}
          >
            <Icon name="square" size={13} tone="primaryForeground" />
          </BaseButton>
        </If>
        </View>
      </View>
    );
  };

  return (
    <View
      class="w-full"
      style={{
        paddingTop: props.isNativeMobile && !props.inline ? 5 : 0,
        paddingLeft: horizontalPadding(),
        paddingRight: horizontalPadding(),
        paddingBottom: bottomPadding(),
      }}
    >
      <View class={`w-full ${props.inline ? "" : "max-w-[744px] self-center"}`}>
        {/* Inline error banner above composer */}
        <If when={props.errorMessage}>
          {(err) => (
            <View class="mb-2 flex-row items-center gap-2 rounded-(--radius-md) bg-danger-soft border border-danger-line px-3 py-2">
              <Icon name="alert-circle" size={14} tone="destructive" />
              <Text class="flex-1 text-[12.5px] text-destructive">{err()}</Text>
            </View>
          )}
        </If>

        {/* Queued turns tray attached above composer top edge */}
        <If when={props.queuedRuns.length > 0}>
          <View class="mx-3 -mb-2 pb-3 pt-1.5 px-3 rounded-t-(--radius-lg) bg-sunken border border-border overflow-hidden">
            <Scroll class="max-h-[164px]" contentClass="gap-1">
              {props.queuedRuns.map((qr, idx) => (
                <View
                  class={`flex-row items-center gap-2 min-h-[30px] ${
                    idx > 0 ? "border-t border-border/70 pt-1" : ""
                  }`}
                >
                  <Icon name="clock" size={13} tone="muted" />
                  <Text
                    class="flex-1 text-[12.5px] text-ink-2 truncate"
                    style={{ numberOfLines: 1 }}
                  >
                    {qr.message}
                  </Text>
                  <If when={(qr.attachments?.length ?? 0) > 0}>
                    <Text class="text-[11px] font-mono text-subtle shrink-0">
                      {`+${qr.attachments?.length}`}
                    </Text>
                  </If>
                  <IconButton
                    icon="edit"
                    size="sm"
                    accessibilityLabel={t("chat.editQueued")}
                    onPress={() => props.onOpenQueuedEdit(qr)}
                  />
                  <IconButton
                    icon="x"
                    size="sm"
                    accessibilityLabel={t("chat.cancelQueued")}
                    onPress={() => props.onCancelQueued(qr.run_id)}
                  />
                </View>
              ))}
            </Scroll>
          </View>
        </If>

        {/* Main Floating Composer Card */}
        <View
          onFileDragEnter={() => dragging.set(true)}
          onFileDragLeave={() => dragging.set(false)}
          onFileDrop={(e) => {
            dragging.set(false);
            const dropped = e.files
              .map((entry) => entry.file)
              .filter((f): f is File => Boolean(f));
            if (dropped.length > 0) {
              for (const file of dropped) void props.files.add(file);
            }
          }}
          class="relative transition-colors"
          ios={props.isNativeMobile && isIOS ? { backdropMaterial: "regular" } : undefined}
          style={{
            borderRadius: composerRadius(),
            ...(props.isNativeMobile ? nativeComposerMaterial() : { backgroundColor: token("raised") }),
            borderWidth: props.isNativeMobile ? nativeHairline() : 0,
            borderColor: dragging()
              ? token("primary")
              : focused()
                ? token("accent-line")
                : nativeColors().glass.border,
            paddingTop: 12,
            paddingBottom: props.isNativeMobile ? 5 : 8,
            paddingLeft: props.isNativeMobile ? 5 : props.isCompact ? 12 : 16,
            paddingRight: props.isNativeMobile ? 5 : props.isCompact ? 8 : 12,
            boxShadow: composerShadow(),
          }}
        >
          {/* File Drop Target Overlay */}
          <If when={dragging()}>
            <View
              class="absolute inset-0 z-10 items-center justify-center flex-row gap-2.5 bg-raised/95 border-2 border-primary"
              style={{ borderRadius: composerRadius(), pointerEvents: "none" }}
            >
              <Icon name="upload" size={18} tone="primary" />
              <Text class="text-[13.5px] font-medium text-primary">
                {t("composer.dropFiles")}
              </Text>
            </View>
          </If>

          {/* Edit message banner */}
          <If when={props.editingMessageId}>
            <View class="flex-row items-center justify-between gap-2 pb-1.5 mb-1.5 border-b border-border/70">
              <View class="flex-row items-center gap-1.5">
                <Icon name="edit" size={12} tone="primary" />
                <Text class="text-[12px] font-medium text-primary">
                  {t("chat.editMessage")}
                </Text>
              </View>
              <IconButton
                icon="x"
                size="sm"
                accessibilityLabel={t("chat.cancelEdit")}
                onPress={props.onCancelEdit}
              />
            </View>
          </If>

          {/* Horizontal attachment strip */}
          <If when={attachments().length > 0}>
            <Scroll
              horizontal
              scrollbar={false}
              class="mb-2"
              contentClass="flex-row items-center gap-2"
            >
              {attachments().map((att) => {
                const imgSrc = filePreviewDataUrl(att);
                return (
                  <View class="flex-row items-center gap-2 max-w-[220px] p-1.5 rounded-(--radius-md) bg-sunken border border-border">
                    <If
                      when={imgSrc}
                      else={
                        <View class="w-8 h-8 rounded-(--radius-xs) bg-raised border border-border/60 items-center justify-center shrink-0">
                          <Icon name="file" size={14} tone="muted" />
                        </View>
                      }
                    >
                      {(src) => (
                        <Image
                          src={src()}
                          class="w-8 h-8 rounded-(--radius-xs) shrink-0"
                          style={{ objectFit: "cover" }}
                        />
                      )}
                    </If>

                    <View class="flex-1 min-w-0">
                      <Text class="text-[12px] font-medium text-foreground truncate" style={{ numberOfLines: 1 }}>
                        {att.name}
                      </Text>
                      <Text
                        class={`text-[10.5px] font-mono truncate ${
                          att.status === "error" ? "text-destructive" : "text-subtle"
                        }`}
                        style={{ numberOfLines: 1 }}
                      >
                        {att.status === "uploading"
                          ? `${att.progressPct}%`
                          : att.status === "error"
                            ? att.error ?? t("common.failed")
                            : OchiInfo.formatBytes(att.size)}
                      </Text>
                    </View>

                    <If when={att.status === "error"}>
                      <IconButton
                        icon="refresh"
                        size="sm"
                        accessibilityLabel={t("composer.retryUpload")}
                        onPress={() => void props.files.upload(att.localId)}
                      />
                    </If>
                    <IconButton
                      icon="x"
                      size="sm"
                      accessibilityLabel={t("admin.remove")}
                      onPress={() => props.files.remove(att.localId)}
                    />
                  </View>
                );
              })}
            </Scroll>
          </If>

          {/* Dictation live / transcribing / error strip */}
          <If when={dictationState() !== "idle"}>
            <View class="flex-row items-center justify-between gap-2 mb-2 px-2.5 py-1.5 rounded-(--radius-sm) bg-sunken border border-border">
              <If
                when={dictationState() === "recording"}
                else={<LoadingDots label={t("composer.transcribing")} />}
              >
                <View class="flex-row items-center gap-2">
                  <View class="w-2 h-2 rounded-(--radius-pill) bg-destructive" />
                  <Text class="text-[12px] font-medium text-foreground">
                    {t("composer.recording")}
                  </Text>
                  <Text
                    class="text-[12px] font-mono text-muted-foreground"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {formatElapsed(props.dictation.elapsedMs())}
                  </Text>
                </View>
              </If>
              <View class="flex-row items-center gap-1">
                <If when={dictationState() === "recording"}>
                  <IconButton
                    icon="check"
                    size="sm"
                    variant="primary"
                    accessibilityLabel={t("composer.finishRecording")}
                    onPress={() => void props.dictation.finish()}
                  />
                </If>
                <IconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel={t("composer.cancelRecording")}
                  onPress={props.dictation.abort}
                />
              </View>
            </View>
          </If>

          <If when={props.dictation.error() && props.dictation.canRetry()}>
            <View class="flex-row items-center justify-between gap-2 mb-2 px-2.5 py-1.5 rounded-(--radius-sm) bg-warning-soft border border-warning-line">
              <Text class="flex-1 text-[12px] text-warning-ink truncate" style={{ numberOfLines: 1 }}>
                {props.dictation.error() ?? ""}
              </Text>
              <Button
                size="sm"
                variant="secondary"
                label={t("common.retry")}
                onPress={props.dictation.retry}
              />
            </View>
          </If>

          {/* Growing Multiline Input */}
          <ComposerPlaceholder text={placeholder()} empty={!props.draft && !composing()} inset={10}>
            <BaseInput
              ref={(r) => props.setInputRef(r)}
              multiline
              accessibilityLabel={t("composer.messageLabel")}
              placeholder={drawsComposerPlaceholder() ? "" : placeholder()}
              value={props.draft}
              submitBehavior={
                props.isNativeMobile || sendKey() === "mod" ? "newline" : "submit"
              }
              onChange={({ value }) => props.onChangeDraft(value)}
              onCompositionChange={(e) => composing.set(e.composing)}
              onFocus={() => focused.set(true)}
              onBlur={() => focused.set(false)}
              onSubmit={handlePrimarySubmit}
              onPaste={(e) => {
                if (e.files && e.files.length > 0) {
                  for (const file of e.files) void props.files.add(file);
                }
              }}
              class={
                props.isNativeMobile
                  ? "text-[16px] leading-[24px] text-foreground placeholder:text-subtle bg-transparent"
                  : "w-full text-foreground placeholder:text-subtle bg-transparent"
              }
              style={
                props.isNativeMobile
                  ? {
                      minHeight: 32,
                      maxHeight: 160,
                      marginLeft: 10,
                      marginRight: 10,
                      paddingTop: 0,
                      paddingBottom: 4,
                      paddingLeft: 0,
                      paddingRight: 0,
                    }
                  : {
                      minHeight: 26,
                      maxHeight: 220,
                      fontSize: webInputSize(),
                      lineHeight: webInputSize() * 1.55,
                      paddingTop: 2,
                      paddingBottom: 2,
                      paddingLeft: 0,
                      paddingRight: 0,
                    }
              }
            />
          </ComposerPlaceholder>

          {/* Bottom Toolbar (Mobile parity vs Web/Desktop) */}
          <If when={props.isNativeMobile} else={
          <View class="w-full flex-row items-center gap-0.5 mt-1.5 min-w-0">
            {renderAttachControl()}

            <BaseButton
              accessibilityLabel={t("computer.allow")}
              selected={props.computerEnabled}
              onPress={() => {
                triggerHaptic();
                props.onToggleComputer();
              }}
              class={`h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1.5 shrink-0 transition-colors ${
                props.computerEnabled
                  ? "bg-accent-soft text-primary"
                  : "hover:bg-hover active:bg-active text-ink-2"
              }`}
            >
              <Icon
                name="monitor"
                size={14}
                tone={props.computerEnabled ? "primary" : "muted"}
              />
              <If when={showChipLabels()}>
                <Text
                  class={`text-[12px] font-medium ${
                    props.computerEnabled ? "text-primary" : "text-ink-2"
                  }`}
                >
                  {t("computer.title")}
                </Text>
              </If>
            </BaseButton>

            {renderMemoryControl()}

            <View class="flex-1 min-w-1" />

            <If when={props.supportsModelPicker}>
              {renderModelControl()}
            </If>

            <If when={props.supportsModelPicker && !props.reasoning && efforts().length > 0}>
              {renderEffortControl()}
            </If>
            <If when={props.reasoning?.kind === "toggle"}>
              <BaseButton
                accessibilityLabel={t("process.reasoning.thinking")}
                tooltip={composerTooltip(t(reasoningOn() ? "process.reasoning.on" : "process.reasoning.off"))}
                selected={reasoningOn()}
                disabled={props.posting}
                onPress={props.onToggleReasoning}
                class="h-7.5 px-2 rounded-(--radius-md) flex-row items-center gap-1 shrink-0 hover:bg-hover active:bg-active"
              >
                <Icon name="brain" size={14} tone="muted" />
                <If when={showChipLabels()}>
                  <Text class="text-[12px] font-medium text-ink-2">{t(reasoningOn() ? "chat.model.on" : "chat.model.off")}</Text>
                </If>
              </BaseButton>
            </If>
            <If when={props.reasoning?.kind === "budget"}>
              {renderBudgetControl()}
            </If>

            <If when={speechAvailable()}>
              <IconButton
                icon={dictationState() === "recording" ? "square" : "mic"}
                size="sm"
                selected={dictationState() === "recording"}
                accessibilityLabel={t("composer.voiceInput")}
                onPress={toggleDictation}
              />
            </If>

            <If when={props.isRunning && canAddInstruction()}>
              <Button
                size="sm"
                variant="secondary"
                label={t("composer.supplement")}
                accessibilityLabel={t("composer.supplementLabel")}
                onPress={props.onSupplement}
              />
            </If>

            <If when={props.onStopAndSend && readyToSend()}>
              <BaseButton
                accessibilityLabel={t("composer.stopAndSend")}
                tooltip={composerTooltip(t("composer.stopAndSend"))}
                onPress={props.onStopAndSend}
                class="w-7 h-7 rounded-(--radius-item) items-center justify-center shrink-0 hover:bg-hover active:bg-active focus-visible:ring-2 focus-visible:ring-ring"
              >
                {renderStrokeGlyph(SKIP_FORWARD_PATHS, 14, token("ink-2"))}
              </BaseButton>
            </If>
            <If when={props.isRunning && readyToSend()}>
              <IconButton
                icon="arrow-up"
                size="sm"
                variant="secondary"
                accessibilityLabel={t("composer.queue")}
                onPress={props.onSend}
              />
            </If>

            <If
              when={props.isRunning}
              else={
                <BaseButton
                  accessibilityLabel={t("common.send")}
                  disabled={!readyToSend()}
                  onPress={props.onSend}
                  class="items-center justify-center ml-1 shrink-0 transition-colors disabled:opacity-100"
                  style={{
                    width: webSendSize(),
                    height: webSendSize(),
                    borderRadius: sendButtonRadius(),
                    backgroundColor: readyToSend() ? token("primary") : token("active"),
                  }}
                >
                  <Icon
                    name="arrow-up"
                    size={16}
                    color={readyToSend() ? token("primary-foreground") : token("subtle")}
                  />
                </BaseButton>
              }
            >
              <BaseButton
                accessibilityLabel={t("composer.stopTask")}
                tooltip={composerTooltip(t("common.stop"))}
                disabled={props.stopping || props.posting}
                onPress={props.onStopRun}
                class="items-center justify-center ml-1 shrink-0 rounded-full bg-primary hover:bg-primary/90 active:bg-primary/85 disabled:opacity-50 transition-colors"
                style={{
                  width: webSendSize(),
                  height: webSendSize(),
                }}
              >
                <Icon name="square" size={13} tone="primaryForeground" />
              </BaseButton>
            </If>
          </View>
          }>
            {renderMobileToolbar()}
          </If>
        </View>
      </View>
    </View>
  );
}

function LOOK_METRICS_RADIUS_COMPOSER(look: "mono" | "quiet"): number {
  return LOOK_METRICS[look].radius.composer;
}
