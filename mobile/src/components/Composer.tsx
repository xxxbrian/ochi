import { errorForDisplay, type DisplayError } from "../lib/errors";
import { t, useI18n, getLocale, thinkingLevelLabel } from "../lib/i18n";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type AccessibilityActionEvent,
  type TextInputInstance,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  Easing,
  cancelAnimation,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import {
  AlertCircle,
  ArrowUp,
  BookUser,
  Brain,
  Camera,
  Check,
  ChevronDown,
  File,
  ImageIcon,
  Mic,
  Monitor,
  Plus,
  RotateCw,
  SkipForward,
  Square,
  X,
} from "lucide-react-native";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import * as SecureStore from "expo-secure-store";
import { api } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { DEFAULT_LOOK, resolveTheme, type ResolvedTheme } from "../lib/theme";
import type { InstructionAcceptance } from "../../../shared/conversation/instructions";
import { contextLabel } from "../../../shared/conversation/models";
import type { Artifact, Message, Model, PendingRun, RunOptions } from "../lib/types";
import { useTheme } from "../providers/AppProvider";
import { GlassSurface } from "../ui/GlassSurface";
import { AnchoredMenu, type MenuItem } from "../ui/AnchoredMenu";
import { Sheet } from "../ui/Sheet";
import { switchPalette } from "../ui/Primitives";
import { IconButton } from "../ui/IconButton";
import {
  ActionIcon,
  AppText,
  Button,
  ErrorNotice,
  Field,
} from "./ScreenChrome";
import { ArtifactCards } from "./Artifacts";
import { ModelIcon } from "./ModelIcon";
import { QueuedTray, QUEUED_ROW_HEIGHT } from "./QueuedTray";
import { anchorGeometryKey } from "../ui/overlayGeometry";
import { appendDictation } from "../../../shared/speech";
import type { DictationActions } from "../hooks/useChatSpeech";
import { applyMention, filterMentions, mentionQuery, type MentionQuery } from "../../../shared/botMessages";
import { MentionPicker, type MentionAnchor, type MentionRow } from "../bots/chat/MentionPicker";

export type ComposerSubmission = {
  text: string;
  files: Artifact[];
  options: RunOptions;
};
type Props = {
  draftKey: string;
  models: Model[];
  modelId: string;
  effort: string;
  onModel: (id: string) => void;
  onEffort: (value: string) => void;
  computerEnabled: boolean;
  /** A Computer permission change is in flight; the switch is locked. */
  computerBusy?: boolean;
  /** The current run holds a one-run Computer grant without the session default. */
  computerOnce?: boolean;
  /** The current run is working with Computer access. */
  computerActive?: boolean;
  onComputer?: (enabled: boolean) => void;
  memoryEnabled: boolean;
  memoryGloballyEnabled: boolean;
  memoryFixed: boolean;
  onMemory: (enabled: boolean) => void;
  running?: boolean;
  stopping?: boolean;
  unavailable?: boolean;
  onStop: () => void;
  onSubmit: (value: ComposerSubmission) => Promise<void | boolean>;
  onSupplement?: (value: string) => Promise<boolean>;
  supplementBusy?: boolean;
  supplementAccepted?: InstructionAcceptance;
  freshDraft?: boolean;
  initialDraft?: string;
  initialFiles?: Artifact[];
  retainedDraft?: { current?: { text: string; files: Artifact[] } };
  /** Bot and group chats: "Message {name}" placeholder; the Bot owns Computer and memory. */
  botName?: string;
  /** Bot and group chats hide model and thinking (an administrator sets them); groups also hide attachments. */
  variant?: "session" | "bot" | "group";
  /** Context and reply chips above the input, inside the composer card. */
  accessory?: React.ReactNode;
  /** Group members for the `@` picker; absent disables it. */
  mentions?: readonly MentionRow[];
  /** "@everyone" row label and leading (group avatar). */
  everyone?: MentionRow;
  /** Focus the mounted input once, e.g. right after creating a Bot. */
  autoFocus?: boolean;
  /** Replaces the ordinary draft and focuses the mounted input once per nonce. */
  prefillRequest?: { text: string; nonce: number } | null;
  editingMessage?: Message | null;
  onCancelEdit?: () => void;
  availableHeight?: number;
  dictation?: DictationActions;
  pendingRuns?: PendingRun[];
  onEditQueued?: (item: PendingRun) => void;
  onDeleteQueued?: (item: PendingRun) => void;
};
type Rect = { x: number; y: number; width: number; height: number };
type InputMeasurement = { key: string; scope: string; height: number };
type NativeFile = { uri: string; name: string; mimeType?: string; size?: number };
type PendingUpload = {
  id: number;
  scope: string;
  target: "draft" | "edit";
  file: NativeFile;
  status: "uploading" | "error";
  error?: DisplayError;
  controller: AbortController;
};
type MenuKind = "attachments" | "models" | "efforts" | "memory" | "send";
type PrimaryMode = "idle" | "send" | "stop" | "stopping" | "hidden";

const TOOLBAR_GAP = 2;
const PRIMARY_SIZE = 38;
const noop = () => undefined;

export const Composer = memo(function Composer({
  draftKey,
  models,
  modelId,
  effort,
  onModel,
  onEffort,
  computerEnabled,
  computerBusy,
  computerOnce,
  computerActive,
  onComputer,
  memoryEnabled,
  memoryGloballyEnabled,
  memoryFixed,
  onMemory,
  running,
  stopping,
  unavailable,
  onStop,
  onSubmit,
  onSupplement,
  supplementBusy,
  supplementAccepted,
  freshDraft = false,
  initialDraft,
  initialFiles,
  retainedDraft,
  botName,
  variant = "session",
  accessory,
  mentions,
  everyone,
  autoFocus = false,
  prefillRequest,
  editingMessage,
  onCancelEdit,
  availableHeight,
  dictation,
  pendingRuns,
  onEditQueued,
  onDeleteQueued,
}: Props) {
  useI18n();
  const { fonts, dark, look, resolvedTheme } = useTheme();
  const theme = useMemo(
    () => resolvedTheme ?? resolveTheme({ dark, look: look ?? DEFAULT_LOOK }),
    [resolvedTheme, dark, look],
  );
  const c = theme.colors;
  const reducedMotion = useReducedMotion();
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const shortViewport = width > height && height < 600;
  const compact = width < 430;
  const supplementAvailable = Boolean(onSupplement) && !editingMessage;
  const compactSupplementTools = supplementAvailable && (width < 360 || shortViewport);
  const toolbarWidth = Math.min(780, width - insets.left - insets.right) - 30;
  const compactVoiceTools = Boolean(dictation?.enabled && toolbarWidth < 380);
  const inlineSupplement = supplementAvailable && !(dictation?.enabled && toolbarWidth < 324);
  const voice = dictation?.enabled ? dictation.status : null;
  const inputScope = `${draftKey}:${editingMessage?.id ?? "draft"}`;
  const [draft, setDraft] = useState(retainedDraft?.current?.text ?? initialDraft ?? "");
  const [files, setFiles] = useState<Artifact[]>(retainedDraft?.current?.files ?? initialFiles ?? []);
  const [editDraft, setEditDraft] = useState("");
  const [editFiles, setEditFiles] = useState<Artifact[]>([]);
  const [initializedEditId, setInitializedEditId] = useState<string>();
  const [inputWidth, setInputWidth] = useState(0);
  const [inputMeasurements, setInputMeasurements] = useState<{
    draft?: InputMeasurement;
    edit?: InputMeasurement;
  }>({});
  const [posting, setPosting] = useState(false);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [focused, setFocused] = useState(false);
  const [voiceDone, setVoiceDone] = useState(0);
  const [error, setError] = useState<DisplayError>("");
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const lastMenuKind = useRef<MenuKind>("models");
  if (menu) lastMenuKind.current = menu;
  // Closing keeps the current menu geometry/content until its exit finishes.
  const menuKind = menu ?? lastMenuKind.current;
  const [anchor, setAnchor] = useState<Rect>({
    x: 0,
    y: 0,
    width: 44,
    height: 44,
  });
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budget, setBudget] = useState("2048");
  const attachmentRef = useRef<ViewInstance>(null);
  const modelRef = useRef<ViewInstance>(null);
  const effortRef = useRef<ViewInstance>(null);
  const memoryRef = useRef<ViewInstance>(null);
  const sendRef = useRef<ViewInstance>(null);
  const inputRef = useRef<TextInputInstance>(null);
  const cardRef = useRef<ViewInstance>(null);
  const groupChat = variant === "group";
  const modelChoice = variant === "session";
  const [caret, setCaret] = useState(-1);
  const [mentionAnchor, setMentionAnchor] = useState<MentionAnchor | null>(null);
  const [dismissedMention, setDismissedMention] = useState(-1);
  const draftVersion = useRef(0);
  const hydrationEpoch = useRef(0);
  const mounted = useRef(true);
  const uploadSequence = useRef(0);
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;
  const progressListeners = useRef(new Map<number, (progress: number) => void>());
  const progressLatest = useRef(new Map<number, number>());
  const editReady = initializedEditId === editingMessage?.id;
  const displayedDraft = editingMessage ? (editReady ? editDraft : editingMessage.content) : draft;
  const displayedFiles = editingMessage ? (editReady ? editFiles : editingMessage.attachments ?? []) : files;
  const updateDraft = (next: string | ((current: string) => string)) => {
    hydrationEpoch.current += 1;
    setDraft(next);
  };
  const changeDraft = editingMessage ? setEditDraft : updateDraft;
  const changeFiles = editingMessage ? setEditFiles : setFiles;
  const scopeUploads = uploads.filter((item) => item.scope === inputScope);
  const uploading = scopeUploads.some((item) => item.status === "uploading");
  const currentInputScope = useRef(inputScope);
  currentInputScope.current = inputScope;
  const latestInput = useRef({ text: displayedDraft, files: displayedFiles });
  latestInput.current = { text: displayedDraft, files: displayedFiles };
  const queuedRows = pendingRuns?.length ? Math.min(pendingRuns.length, shortViewport ? 1 : 3) : 0;
  const inputLimit = shortViewport ? 72 : editingMessage ? 224 : 136;
  const accessoryHeight = (editingMessage ? 40 : 0) +
    (displayedFiles.length || scopeUploads.length ? 88 : 0) + queuedRows * QUEUED_ROW_HEIGHT;
  const maximumInputHeight = availableHeight && availableHeight > 0
    ? Math.max(32, Math.min(inputLimit, availableHeight - accessoryHeight - (shortViewport ? 30 : 100)))
    : inputLimit;
  const inputMeasurementKey = JSON.stringify([
    inputScope, displayedDraft, inputWidth, fonts.regular, fontScale, maximumInputHeight,
  ]);
  const latestMeasurementKey = useRef(inputMeasurementKey);
  latestMeasurementKey.current = inputMeasurementKey;
  const measurementKind = editingMessage ? "edit" : "draft";
  const inputMeasurement = inputMeasurements[measurementKind];
  // Keep the previous measured height while typing; cancel restores the separate draft measurement.
  const inputHeight = displayedDraft && inputMeasurement?.scope === inputScope
    ? Math.min(maximumInputHeight, inputMeasurement.height)
    : 32;
  const geometry = anchorGeometryKey(width, insets);
  const menuGeometry = useRef(geometry);
  menuGeometry.current = geometry;
  useEffect(() => { setMenu(null); }, [geometry]);
  useEffect(() => { setMenu(null); }, [draftKey]);
  // ---- group `@` picker: the input keeps focus; rows only rewrite the draft and caret ----
  const activeMention: MentionQuery | null = mentions && !editingMessage && !voice && caret >= 0
    ? mentionQuery(displayedDraft, caret) : null;
  const mentionRows = useMemo(() => {
    if (!activeMention || !mentions) return [];
    const pool = everyone ? [everyone, ...mentions] : [...mentions];
    return filterMentions(pool, activeMention.query, "")
      .map((item) => pool.find((row) => row.id === item.id))
      .filter((row): row is MentionRow => Boolean(row));
  }, [activeMention?.query, activeMention?.start, mentions, everyone]); // eslint-disable-line react-hooks/exhaustive-deps
  const mentionOpen = Boolean(focused && activeMention && mentionRows.length && dismissedMention !== activeMention.start);
  useEffect(() => {
    if (!mentionOpen) return;
    const measured = geometry;
    const frame = requestAnimationFrame(() => cardRef.current?.measureInWindow((x, y, cardWidth, height) => {
      if (mounted.current && measured === menuGeometry.current) setMentionAnchor({ x, y, width: cardWidth, height });
    }));
    return () => cancelAnimationFrame(frame);
  }, [mentionOpen, geometry, inputHeight, accessoryHeight]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setMentionAnchor(null); }, [geometry]);
  useEffect(() => {
    if (activeMention === null && dismissedMention !== -1) setDismissedMention(-1);
  }, [activeMention === null]); // eslint-disable-line react-hooks/exhaustive-deps
  function pickMention(row: MentionRow) {
    if (!activeMention) return;
    const next = applyMention(displayedDraft, activeMention, row.name);
    changeDraft(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => inputRef.current?.setNativeProps({ selection: { start: next.caret, end: next.caret } }));
  }
  useEffect(() => {
    if (!autoFocus) return;
    // After the push transition settles; the input is never remounted for this.
    const timer = setTimeout(() => { if (mounted.current && !inputRef.current?.isFocused()) inputRef.current?.focus(); }, 380);
    return () => clearTimeout(timer);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  function measureInputHeight(value: number) {
    if (!mounted.current || latestMeasurementKey.current !== inputMeasurementKey) return;
    const height = Math.min(maximumInputHeight, Math.max(32, Math.ceil(value)));
    setInputMeasurements((current) => {
      if (!mounted.current || latestMeasurementKey.current !== inputMeasurementKey) return current;
      const previous = current[measurementKind];
      const measuredHeight = previous?.key === inputMeasurementKey ? Math.max(previous.height, height) : height;
      return previous?.key === inputMeasurementKey && previous.height === measuredHeight
        ? current
        : { ...current, [measurementKind]: { key: inputMeasurementKey, scope: inputScope, height: measuredHeight } };
    });
  }
  const model = models.find((item) => item.id === modelId);
  const busy = posting || uploading || Boolean(unavailable) || Boolean(supplementBusy) || Boolean(voice);
  const pickerBusy = posting || Boolean(unavailable) || Boolean(voice);
  const memoryStatus = !memoryEnabled ? t("sessionMemory.off")
    : !memoryGloballyEnabled ? t("sessionMemory.globalOff") : t("sessionMemory.on");
  const canThink =
    Boolean(model?.effort_parameter) &&
    ["effort", "toggle", "budget"].includes(model?.reasoning_kind ?? "");
  const effortValues =
    model?.reasoning_kind === "toggle" ? ["on", "off"] : (model?.efforts ?? []);
  const budgetValue = effort.startsWith("budget:")
    ? effort.slice(7)
    : String(model?.reasoning_budget_default ?? 2048);
  const groupedModels = useMemo(() => {
    const order: string[] = [];
    const groups = new Map<string, Model[]>();
    for (const item of models) {
      const key = item.provider_id || item.provider_name || "";
      if (!groups.has(key)) { groups.set(key, []); order.push(key); }
      groups.get(key)!.push(item);
    }
    return order.flatMap((key, group) => groups.get(key)!.map((item, index) => ({
      item, groupStart: group > 0 && index === 0,
    })));
  }, [models]);
  function abortUploads(predicate: (item: PendingUpload) => boolean) {
    const removed = uploadsRef.current.filter(predicate);
    if (!removed.length) return;
    for (const item of removed) {
      item.controller.abort();
      progressListeners.current.delete(item.id);
      progressLatest.current.delete(item.id);
    }
    setUploads((current) => current.filter((item) => !removed.some((gone) => gone.id === item.id)));
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      draftVersion.current += 1;
      for (const item of uploadsRef.current) item.controller.abort();
    };
  }, []);
  useEffect(() => {
    const version = ++draftVersion.current;
    const hydration = ++hydrationEpoch.current;
    const saved = retainedDraft?.current;
    setFiles(saved?.files ?? initialFiles ?? []);
    setError("");
    setPosting(false);
    // Changing conversations cancels the old composer's uploads.
    abortUploads(() => true);
    setDraft(saved?.text ?? initialDraft ?? "");
    if (saved) return;
    const key = `draft.${draftKey.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
    const startsFresh = freshDraft && draftKey.startsWith("new-");
    if (startsFresh) void SecureStore.deleteItemAsync(key).catch(() => undefined);
    else
      void SecureStore.getItemAsync(key)
        .then((value) => {
          if (version === draftVersion.current && hydration === hydrationEpoch.current && value)
            setDraft(initialDraft && initialDraft !== value ? `${value}\n\n${initialDraft}` : value);
        })
        .catch(() => undefined);
  }, [draftKey, initialDraft, initialFiles, retainedDraft, freshDraft]);
  useEffect(() => {
    if (retainedDraft) retainedDraft.current = { text: draft, files };
  }, [retainedDraft, draft, files]);
  useEffect(() => {
    // Draft uploads continue under an edit; a replaced revision's uploads do not.
    abortUploads((item) => item.target === "edit" && item.scope !== inputScope);
  }, [inputScope]);
  useEffect(() => {
    setInitializedEditId(editingMessage?.id);
    if (!editingMessage) return;
    // Revision input is separate from the ordinary draft, so cancel is lossless.
    setEditDraft(editingMessage.content);
    setEditFiles(editingMessage.attachments ?? []);
    setError("");
    const timer = setTimeout(() => {
      if (currentInputScope.current !== inputScope) return;
      const input = inputRef.current;
      if (!input) return;
      // Reset draft scroll position without remounting or cycling native focus.
      if (!input.isFocused()) input.focus();
      input.setNativeProps({ selection: { start: 0, end: 0 } });
    }, 80);
    return () => clearTimeout(timer);
  }, [editingMessage?.id]);
  useEffect(() => {
    if (!prefillRequest || editingMessage) return;
    // Starter prompts fill the same mounted input; focus is never cycled.
    hydrationEpoch.current += 1;
    setDraft(prefillRequest.text);
    const input = inputRef.current;
    if (input && !input.isFocused()) input.focus();
  }, [prefillRequest?.nonce]);
  useEffect(() => {
    const timer = setTimeout(() => {
      const key = `draft.${draftKey.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
      void (
        draft
          ? SecureStore.setItemAsync(key, draft)
          : SecureStore.deleteItemAsync(key)
      ).catch(() => undefined);
    }, 300);
    return () => clearTimeout(timer);
  }, [draft, draftKey]);
  useEffect(() => {
    const current = latestInput.current;
    if (supplementAccepted && !editingMessage && !current.files.length && current.text.trim() === supplementAccepted.content)
      setDraft("");
  }, [supplementAccepted?.id]);
  useEffect(() => {
    if (voice?.phase === "failed") void haptics.error();
  }, [voice?.phase]);
  useEffect(() => {
    if (!voiceDone) return;
    const timer = setTimeout(() => { if (mounted.current) setVoiceDone(0); }, 1200);
    return () => clearTimeout(timer);
  }, [voiceDone]);
  function openMenu(
    kind: MenuKind,
    ref: React.RefObject<ViewInstance | null>,
  ) {
    const measuredGeometry = menuGeometry.current;
    ref.current?.measureInWindow((x, y, width, height) => {
      if (!mounted.current || measuredGeometry !== menuGeometry.current || currentInputScope.current !== inputScope) return;
      setAnchor({ x, y, width, height });
      setMenu(kind);
    });
  }
  function subscribeProgress(id: number, listener: (progress: number) => void) {
    progressListeners.current.set(id, listener);
    listener(progressLatest.current.get(id) ?? 0);
    return () => {
      if (progressListeners.current.get(id) === listener) progressListeners.current.delete(id);
    };
  }
  async function runUpload(entry: PendingUpload) {
    const { id, controller } = entry;
    progressLatest.current.set(id, 0);
    try {
      const uploaded = await api.upload(entry.file, {
        signal: controller.signal,
        onProgress: (progress) => {
          progressLatest.current.set(id, progress);
          progressListeners.current.get(id)?.(progress);
        },
      });
      if (!mounted.current || controller.signal.aborted) return;
      progressLatest.current.delete(id);
      progressListeners.current.delete(id);
      setUploads((current) => current.filter((item) => item.id !== id));
      if (entry.target === "draft") setFiles((current) => [...current, uploaded]);
      else if (entry.scope === currentInputScope.current) setEditFiles((current) => [...current, uploaded]);
    } catch (reason) {
      if (!mounted.current || controller.signal.aborted || (reason as Error | undefined)?.name === "AbortError") return;
      // One failure stays on its own tile; sibling files continue.
      const display = errorForDisplay(reason, "error.upload");
      setUploads((current) => current.map((item) => item.id === id ? { ...item, status: "error", error: display } : item));
      if (currentInputScope.current === entry.scope) setError(display);
      void haptics.error();
    }
  }
  function removeUpload(id: number) {
    void haptics.select();
    abortUploads((item) => item.id === id);
  }
  function retryUpload(id: number) {
    const previous = uploadsRef.current.find((item) => item.id === id);
    if (!previous || previous.status !== "error") return;
    const next: PendingUpload = { ...previous, status: "uploading", error: undefined, controller: new AbortController() };
    setUploads((current) => current.map((item) => item.id === id ? next : item));
    setError("");
    void haptics.tap();
    void runUpload(next);
  }
  async function pick(kind: "camera" | "photos" | "files") {
    if (currentInputScope.current !== inputScope) return;
    const version = draftVersion.current;
    const isCurrent = () => version === draftVersion.current && currentInputScope.current === inputScope;
    setMenu(null);
    setError("");
    try {
      let chosen: NativeFile[] = [];
      if (kind === "files") {
        const result = await DocumentPicker.getDocumentAsync({
          multiple: true,
          copyToCacheDirectory: true,
        });
        if (!isCurrent()) return;
        if (result.canceled) return;
        chosen = result.assets.map((file) => ({
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
        }));
      } else {
        const permission =
          kind === "camera"
            ? await ImagePicker.requestCameraPermissionsAsync()
            : await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!isCurrent()) return;
        if (!permission.granted) {
          setError(kind === "camera" ? t("error.cameraPermission") : t("error.photosPermission"));
          return;
        }
        const result =
          kind === "camera"
            ? await ImagePicker.launchCameraAsync({ quality: 0.92 })
            : await ImagePicker.launchImageLibraryAsync({
                mediaTypes: ["images", "videos"],
                allowsMultipleSelection: true,
                quality: 0.92,
              });
        if (!isCurrent()) return;
        if (result.canceled) return;
        chosen = result.assets.map((file, index) => ({
          uri: file.uri,
          name: file.fileName ?? `image-${Date.now()}-${index}.jpg`,
          mimeType: file.mimeType ?? "image/jpeg",
          size: file.fileSize,
        }));
      }
      const target = editingMessage ? "edit" : "draft";
      const entries: PendingUpload[] = chosen.map((file) => ({
        id: ++uploadSequence.current, scope: inputScope, target, file,
        status: "uploading", controller: new AbortController(),
      }));
      // Draft batches belong to the conversation so entering edit mode never strands remaining files.
      const isBatchCurrent = () =>
        mounted.current &&
        version === draftVersion.current &&
        (target === "draft" || currentInputScope.current === inputScope);
      setUploads((current) => [...current, ...entries]);
      // Additions upload in order; each file owns its abort and failure state.
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!;
        if (!isBatchCurrent()) {
          const remaining = new Set(entries.slice(index).map((item) => item.id));
          abortUploads((item) => remaining.has(item.id));
          return;
        }
        if (entry.controller.signal.aborted) continue;
        await runUpload(entry);
      }
    } catch (reason) {
      if (isCurrent()) setError(errorForDisplay(reason, "error.upload"));
    }
  }
  async function submit(stopCurrent = false) {
    const text = displayedDraft.trim();
    if ((!text && !displayedFiles.length) || busy) return;
    const version = draftVersion.current;
    const revising = Boolean(editingMessage);
    setPosting(true);
    setError("");
    void (stopCurrent || running ? haptics.confirm() : haptics.tap());
    try {
      const accepted = await onSubmit({
        text,
        files: displayedFiles,
        options: {
          // Bots run on the administrator's model; only Sessions send a selection.
          ...(modelChoice ? { model_id: modelId, effort } : {}),
          attachment_ids: displayedFiles.map((file) => file.id),
          ...(stopCurrent ? { stop_current: true } : {}),
          ...(modelChoice && model?.reasoning_kind === "budget"
            ? { budget_tokens: Number(budgetValue) }
            : {}),
          ...(modelChoice && model?.reasoning_kind === "toggle"
            ? { reasoning_enabled: effort !== "off" }
            : {}),
        },
      });
      if (!mounted.current || accepted === false) return;
      const sameScope = currentInputScope.current === inputScope;
      const unchanged = () =>
        version === draftVersion.current &&
        currentInputScope.current === inputScope &&
        latestInput.current.text === displayedDraft &&
        latestInput.current.files === displayedFiles;
      // Adoption can replace the input scope, but its accepted turn still owns the origin cache.
      if (!unchanged() && !(accepted === true && !sameScope && !revising)) return;
      if (!revising) {
        await SecureStore.deleteItemAsync(
          `draft.${draftKey.replace(/[^a-zA-Z0-9._-]/g, "-")}`,
        ).catch(() => undefined);
      }
      if (!mounted.current || !unchanged()) return;
      if (revising) {
        setEditDraft("");
        setEditFiles([]);
      } else {
        setDraft("");
        setFiles([]);
      }
    } catch (reason) {
      if (mounted.current && version === draftVersion.current && currentInputScope.current === inputScope) {
        setError(errorForDisplay(reason, "error.send"));
        void haptics.error();
      }
    } finally {
      if (mounted.current && version === draftVersion.current) setPosting(false);
    }
  }
  async function supplement() {
    const text = displayedDraft.trim();
    if (!onSupplement || !text || displayedFiles.length || editingMessage || busy) return;
    const version = draftVersion.current;
    setPosting(true);
    try {
      const accepted = await onSupplement(text);
      if (accepted && mounted.current && version === draftVersion.current && currentInputScope.current === inputScope &&
        latestInput.current.text === displayedDraft && !latestInput.current.files.length) setDraft("");
    } finally {
      if (mounted.current && version === draftVersion.current && currentInputScope.current === inputScope) setPosting(false);
    }
  }
  function stop() {
    void haptics.confirm();
    onStop();
  }
  const hasContent = Boolean(displayedDraft.trim() || displayedFiles.length);
  // Stop stays one tap while running; a draft adds a separate queue arrow beside it.
  const showSecondary = hasContent && (Boolean(editingMessage) || Boolean(running));
  const primaryMode: PrimaryMode = running
    ? (stopping ? "stopping" : "stop")
    : showSecondary ? "hidden" : hasContent ? "send" : "idle";
  const canStopAndSend = Boolean(running) && !stopping && hasContent && !editingMessage && !busy;
  const memoryChip = !botName && !voice && !running && !supplementAvailable && width >= 360;
  const computerLabel = !compactSupplementTools && !compactVoiceTools && toolbarWidth >= 400;
  const menuItems: MenuItem[] =
    menuKind === "attachments"
      ? [
          {
            key: "camera",
            title: t("attachment.camera"),
            icon: Camera,
            disabled: pickerBusy,
            onPress: () => void pick("camera"),
          },
          {
            key: "photos",
            title: t("attachment.photos"),
            icon: ImageIcon,
            disabled: pickerBusy,
            onPress: () => void pick("photos"),
          },
          {
            key: "files",
            title: t("attachment.file"),
            icon: File,
            disabled: pickerBusy,
            onPress: () => void pick("files"),
          },
          ...(supplementAvailable && !inlineSupplement ? [{
            key: "supplement",
            title: t("chat.addInstructions"),
            disabled: !displayedDraft.trim() || displayedFiles.length > 0 || busy,
            onPress: () => { setMenu(null); void supplement(); },
          }] : []),
          ...(!botName ? [{
            key: "memory",
            title: memoryStatus,
            icon: BookUser,
            separatorBefore: true,
            onPress: () => {
              if (currentInputScope.current === inputScope) setMenu("memory");
            },
          }] : []),
        ]
      : menuKind === "memory"
        ? memoryFixed ? [] : [true, false].map((enabled) => ({
            key: String(enabled),
            title: enabled ? t("sessionMemory.enable") : t("sessionMemory.disable"),
            selected: memoryEnabled === enabled,
            disabled: busy,
            onPress: () => {
              if (currentInputScope.current !== inputScope) return;
              void haptics.select();
              onMemory(enabled);
              setMenu(null);
            },
          }))
      : menuKind === "models"
        ? groupedModels.map(({ item, groupStart }) => ({
            key: item.id,
            title: item.name,
            subtitle: [
              item.provider_name || item.provider_id,
              Number.isFinite(item.context_window) && item.context_window > 0 ? contextLabel(item.context_window) : "",
            ].filter(Boolean).join(" · "),
            leading: <ModelIcon model={item} size={22} />,
            selected: item.id === modelId,
            separatorBefore: groupStart,
            onPress: () => {
              void haptics.select();
              onModel(item.id);
              setMenu(null);
            },
          }))
      : menuKind === "send"
        ? [{
            key: "stopAndSend",
            title: t("composer.stopAndSend"),
            icon: SkipForward,
            disabled: !canStopAndSend,
            onPress: () => {
              if (currentInputScope.current === inputScope) void submit(true);
            },
          }]
        : [
            {
              key: "default",
              title: t("common.default"),
              selected: !effort,
              onPress: () => {
                void haptics.select();
                onEffort("");
                setMenu(null);
              },
            },
            ...effortValues.map((value) => ({
              key: value,
              title: thinkingLevelLabel(value),
              selected: effort === value,
              onPress: () => {
                void haptics.select();
                onEffort(value);
                setMenu(null);
              },
            })),
          ];
  const chipText = { fontFamily: theme.uiFonts.regular, color: c.muted, fontSize: theme.scaledType.sm };
  return (
    <View style={styles.outer}>
      <ErrorNotice error={error} />
      <ErrorNotice error={voice?.phase === "failed" ? voice.error : undefined} />
      {pendingRuns && pendingRuns.length > 0 && (
        <QueuedTray
          items={pendingRuns}
          visibleRows={shortViewport ? 1 : 3}
          onEdit={onEditQueued ?? noop}
          onDelete={onDeleteQueued ?? noop}
        />
      )}
      <View ref={cardRef} collapsable={false} style={[styles.card, { borderRadius: theme.radius.composer, boxShadow: theme.shadow.composer }]}>
      <GlassSurface
        interactive
        style={[styles.composer, shortViewport && styles.composerCompact, { borderRadius: theme.radius.composer }]}
      >
        {editingMessage && (
          <View style={[styles.editHeading, { borderBottomColor: c.line }]}>
            <AppText muted size={12} maxFontSizeMultiplier={1.35}>{t("chat.editMessage")}</AppText>
            <ActionIcon icon={X} label={t("chat.cancelEdit")} size={17} disabled={posting || uploading} onPress={onCancelEdit ?? noop} style={styles.editCancel} />
          </View>
        )}
        {accessory}
        {(displayedFiles.length > 0 || scopeUploads.length > 0) && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always">
            <View style={styles.attachments}>
              {displayedFiles.length > 0 && (
                <ArtifactCards
                  files={displayedFiles}
                  compact
                  onRemove={(id) =>
                    changeFiles((current) => current.filter((file) => file.id !== id))
                  }
                />
              )}
              {scopeUploads.map((entry) => (
                <UploadTile
                  key={entry.id}
                  entry={entry}
                  theme={theme}
                  reducedMotion={reducedMotion}
                  subscribe={subscribeProgress}
                  onRemove={removeUpload}
                  onRetry={retryUpload}
                />
              ))}
            </View>
          </ScrollView>
        )}
        <View style={[styles.entry, shortViewport && styles.entryCompact]}>
        <TextInput
          ref={inputRef}
          accessibilityLabel={editingMessage ? t("chat.editMessage") : t("chat.message")}
          testID="chat-input"
          placeholder={supplementAvailable ? t("chat.supplementPlaceholder") : botName ? t(groupChat ? "bot.messageGroup" : "bot.message", { name: botName }) : t("chat.placeholder")}
          accessibilityHint={supplementAvailable ? t("chat.busyHint") : undefined}
          placeholderTextColor={c.subtle}
          selectionColor={c.accent}
          cursorColor={c.accent}
          textBreakStrategy="simple"
          lineBreakStrategyIOS="none"
          maxFontSizeMultiplier={1.5}
          multiline
          disableFullscreenUI
          value={displayedDraft}
          onChangeText={changeDraft}
          onSelectionChange={mentions ? (event) => {
            const { start, end } = event.nativeEvent.selection;
            setCaret(start === end ? start : -1);
          } : undefined}
          onFocus={() => { if (mounted.current) setFocused(true); }}
          onBlur={() => { if (mounted.current) setFocused(false); }}
          onLayout={(event) => {
            if (mounted.current && currentInputScope.current === inputScope)
              setInputWidth(event.nativeEvent.layout.width);
          }}
          style={[
            styles.input,
            shortViewport && styles.inputCompact,
            {
              maxHeight: maximumInputHeight,
              height: inputHeight,
              color: c.ink,
              fontFamily: fonts.regular,
            },
          ]}
        />
        {inputWidth > 0 && (
          <View
            key={inputMeasurementKey}
            testID="chat-input-measure-container"
            collapsable={false}
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={styles.inputProbe}
          >
            <Text
              testID="chat-input-measure"
              textBreakStrategy="simple"
              lineBreakStrategyIOS="none"
              maxFontSizeMultiplier={1.5}
              style={[styles.input, { width: inputWidth, fontFamily: fonts.regular }]}
              // Native frame height includes an empty caret line that iOS glyph metrics omit.
              onLayout={(event) => measureInputHeight(event.nativeEvent.layout.height)}
              onTextLayout={(event) => {
                const bottom = event.nativeEvent.lines.reduce(
                  (value, line) => Math.max(value, line.y + line.height), 0,
                );
                measureInputHeight(bottom + styles.input.paddingBottom);
              }}
            >
              {displayedDraft}
            </Text>
          </View>
        )}
        <View style={[styles.toolbar, shortViewport && styles.toolbarCompact]}>
          {dictation && voice && (
            <View style={[styles.dictationControls, shortViewport && styles.dictationControlsCompact]}>
              <View style={styles.dictationStatus} accessibilityLiveRegion="polite">
                {voice.phase === "recording" ? (
                  <>
                    <View style={[styles.recordingDot, { backgroundColor: c.danger, borderRadius: theme.radius.pill }]} />
                    <AppText muted size={12} numberOfLines={1} maxFontSizeMultiplier={1.35} style={styles.dictationLabel}>{t("speech.recording")}</AppText>
                    <RecordingClock startedAt={voice.startedAt} maxSeconds={voice.maxSeconds} />
                  </>
                ) : voice.phase === "failed" ? null : (
                  <>
                    <DictationWave theme={theme} reducedMotion={reducedMotion} />
                    <AppText muted size={12} numberOfLines={1} maxFontSizeMultiplier={1.35} style={styles.dictationLabel}>
                      {t(voice.phase === "starting" ? "speech.starting" : "speech.transcribing")}
                    </AppText>
                  </>
                )}
              </View>
              <ActionIcon icon={X} label={t(voice.phase === "failed" ? "common.close" : "speech.cancelRecording")} size={18}
                onPress={() => { if (voice.phase !== "failed") void haptics.warning(); dictation.cancel(); }} />
              {voice.phase === "recording" && (
                <ActionIcon icon={Check} label={t("speech.finishRecording")} size={20} onPress={() => { void haptics.tap(); dictation.finish(); }} />
              )}
              {voice.phase === "failed" && voice.retry && (
                <ActionIcon icon={RotateCw} label={t("speech.retryTranscription")} size={18} onPress={dictation.retry} />
              )}
            </View>
          )}
          {!voice && !groupChat && <View ref={attachmentRef} collapsable={false}>
          <Pressable
            onPress={() => openMenu("attachments", attachmentRef)}
            accessibilityRole="button"
            accessibilityLabel={t("chat.composerOptions")}
            accessibilityValue={botName ? undefined : { text: memoryStatus }}
            style={styles.iconTarget}
          >
            <Plus size={22} color={c.ink} strokeWidth={1.8} />
          </Pressable>
          </View>}
          {!voice && modelChoice && <View ref={modelRef} collapsable={false} style={{ minWidth: 0, flexShrink: 1 }}>
            <Pressable
              onPress={() => openMenu("models", modelRef)}
              accessibilityRole="button"
              accessibilityLabel={t("model.current", { name: model?.name ?? t("model.select") })}
              disabled={busy}
              hitSlop={2}
              style={({ pressed }) => [
                styles.modelTrigger,
                { borderRadius: theme.radius.md, backgroundColor: pressed ? c.hover : "transparent" },
              ]}
            >
              <ModelIcon model={model} size={18} />
              {!compact && !compactSupplementTools && !compactVoiceTools && (
                <>
                  <AppText
                    size={13}
                    weight="medium"
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.35}
                    style={{ maxWidth: 88, minWidth: 0, flexShrink: 1, fontFamily: theme.uiFonts.medium }}
                  >
                    {model?.name ?? t("model.label")}
                  </AppText>
                  <ChevronDown size={12} color={c.muted} />
                </>
              )}
            </Pressable>
          </View>}
          {!voice && canThink && modelChoice && (
            <View ref={effortRef} collapsable={false}>
              <Pressable
                onPress={() => {
                  if (model?.reasoning_kind === "budget") {
                    setBudget(budgetValue);
                    setBudgetOpen(true);
                  } else openMenu("efforts", effortRef);
                }}
                accessibilityRole="button"
                accessibilityLabel={t("model.currentThinkingLevel", { level: thinkingLevelLabel(effort) })}
                disabled={busy}
                hitSlop={2}
                style={({ pressed }) => [styles.effortTrigger, { borderRadius: theme.radius.md, backgroundColor: pressed ? c.hover : "transparent" }]}
              >
                <Brain size={17} color={c.muted} />
                {!compactSupplementTools && !compactVoiceTools && <Text maxFontSizeMultiplier={1.35} numberOfLines={1} style={chipText}>
                  {model?.reasoning_kind === "budget"
                    ? Number(budgetValue).toLocaleString(getLocale())
                    : thinkingLevelLabel(effort)}
                </Text>}
              </Pressable>
            </View>
          )}
          {memoryChip && (
            <View ref={memoryRef} collapsable={false}>
              <Pressable
                onPress={() => openMenu("memory", memoryRef)}
                accessibilityRole="button"
                accessibilityLabel={memoryStatus}
                style={({ pressed }) => [styles.iconTarget, { borderRadius: theme.radius.md, backgroundColor: pressed ? c.hover : "transparent" }]}
              >
                <BookUser size={17} color={memoryEnabled && memoryGloballyEnabled ? c.ink2 : c.subtle} />
              </Pressable>
            </View>
          )}
          {!voice && <View style={{ flex: shortViewport ? 0 : 1, minWidth: 2 }} />}
          {!voice && onComputer && <View style={styles.computer}>
            <Monitor size={16} color={computerEnabled || computerOnce ? c.ink2 : c.muted} />
            {computerLabel && (
              <Text maxFontSizeMultiplier={1.35} numberOfLines={1} style={[chipText, computerOnce && { color: c.ink2 }]}>
                {computerOnce ? t("computer.once") : computerEnabled ? t("model.on") : t("model.off")}
              </Text>
            )}
            <View style={styles.switchTarget}>
              <Switch
                testID="computer-toggle"
                accessibilityLabel={t("permission.allowComputer")}
                accessibilityHint={computerOnce ? t("computer.once") : undefined}
                value={computerEnabled}
                disabled={computerBusy || Boolean(unavailable)}
                onValueChange={(value) => { void haptics.select(); onComputer(value); }}
                {...switchPalette(theme, computerEnabled)}
                hitSlop={{ top: 20, bottom: 20, left: 12, right: 12 }}
                style={styles.switch}
              />
            </View>
            {(computerBusy || computerActive) && <SweepLine theme={theme} reducedMotion={reducedMotion} />}
          </View>}
          {!voice && inlineSupplement && (
            <Pressable accessibilityRole="button" accessibilityLabel={t("chat.addInstructions")}
              accessibilityHint={displayedFiles.length ? t("chat.instructionsNoAttachments") : undefined}
              accessibilityState={{ disabled: !displayedDraft.trim() || displayedFiles.length > 0 || busy }}
              disabled={!displayedDraft.trim() || displayedFiles.length > 0 || busy}
              onPress={() => void supplement()} style={({ pressed }) => [styles.supplement,
                { borderRadius: theme.radius.md, backgroundColor: pressed ? c.hover : "transparent", opacity: !displayedDraft.trim() || displayedFiles.length || busy ? 0.4 : 1 }]}>
              <Text maxFontSizeMultiplier={1.35} numberOfLines={1} style={chipText}>{t("chat.addDetails")}</Text>
            </Pressable>
          )}
          {!voice && dictation?.enabled && (
            <ActionIcon icon={Mic} label={t("speech.voiceInput")} size={18} color={voiceDone ? c.accent : undefined}
              disabled={busy || Boolean(editingMessage && !editReady)}
              onPress={() => {
                void haptics.tap();
                dictation.start((text) => {
                  if (!mounted.current || currentInputScope.current !== inputScope) return;
                  changeDraft((current) => appendDictation(current, text));
                  void haptics.success();
                  setVoiceDone(Date.now());
                });
              }}
            />
          )}
          {showSecondary && (
            <IconButton
              icon={ArrowUp}
              label={editingMessage ? t("chat.resend") : t("chat.queue")}
              size={40}
              iconSize={21}
              variant={editingMessage ? "filled" : "plain"}
              disabled={busy}
              onPress={() => void submit()}
            />
          )}
          <View ref={sendRef} collapsable={false}>
            <PrimaryButton
              mode={primaryMode}
              pending={posting || uploading}
              theme={theme}
              reducedMotion={reducedMotion}
              label={running ? t("common.stop") : editingMessage ? t("chat.resend") : t("common.send")}
              disabled={primaryMode === "idle" || primaryMode === "stopping" || primaryMode === "hidden" ||
                (primaryMode === "send" && busy)}
              onPress={() => {
                if (primaryMode === "stop") stop();
                else if (primaryMode === "send") void submit();
              }}
              onLongPress={canStopAndSend ? () => { void haptics.longPress(); openMenu("send", sendRef); } : undefined}
              stopAndSendLabel={canStopAndSend ? t("composer.stopAndSend") : undefined}
              onStopAndSend={() => void submit(true)}
            />
          </View>
        </View>
        </View>
      </GlassSurface>
      <FocusRing focused={focused} theme={theme} reducedMotion={reducedMotion} />
      </View>
      {mentions ? (
        <MentionPicker
          visible={mentionOpen && Boolean(mentionAnchor)}
          anchor={mentionAnchor}
          rows={mentionRows}
          onPick={pickMention}
          onDismiss={() => setDismissedMention(activeMention?.start ?? -1)}
        />
      ) : null}
      <AnchoredMenu
        visible={Boolean(menu)}
        anchor={anchor}
        onClose={() => setMenu(null)}
        items={menuItems}
        width={menuKind === "models" || menuKind === "memory" ? 292 : 260}
        heading={menuKind === "memory" ? memoryStatus : undefined}
        description={menuKind === "memory" ? [
          memoryFixed ? t("sessionMemory.fixed") : t("sessionMemory.beforeSend"),
          memoryEnabled && !memoryGloballyEnabled ? t("sessionMemory.globalHint")
            : memoryEnabled ? t("sessionMemory.onHint") : t("sessionMemory.offHint"),
        ].join("\n\n") : undefined}
        preserveKeyboard
      />
      <Sheet
        visible={budgetOpen}
        title={t("model.thinkingBudget")}
        onClose={() => setBudgetOpen(false)}
        height={280}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20 }}>
          <Field
            label={t("model.tokens")}
            value={budget}
            onChangeText={setBudget}
            keyboardType="number-pad"
          />
          <Button
            onPress={() => {
              const number = Math.min(
                model?.reasoning_budget_max ?? 32000,
                Math.max(
                  model?.reasoning_budget_min ?? 1024,
                  Number(budget) || 2048,
                ),
              );
              onEffort(`budget:${number}`);
              setBudgetOpen(false);
            }}
          >
            {t("common.done")}</Button>
        </ScrollView>
      </Sheet>
    </View>
  );
});

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/** One persistent control that morphs between muted send, filled send and stop. */
const PrimaryButton = memo(function PrimaryButton({
  mode, pending, theme, reducedMotion, label, disabled, onPress, onLongPress, stopAndSendLabel, onStopAndSend,
}: {
  mode: PrimaryMode; pending: boolean; theme: ResolvedTheme; reducedMotion: boolean; label: string; disabled: boolean;
  onPress: () => void; onLongPress?: () => void; stopAndSendLabel?: string; onStopAndSend: () => void;
}) {
  const c = theme.colors;
  const isStop = mode === "stop" || mode === "stopping";
  const filled = useSharedValue(mode === "idle" ? 0 : 1);
  const stopness = useSharedValue(isStop ? 1 : 0);
  const presence = useSharedValue(mode === "hidden" ? 0 : 1);
  const scale = useSharedValue(1);
  const sweep = useSharedValue(0);
  const sweeping = mode === "stopping" || (pending && mode !== "hidden");
  useEffect(() => {
    const spring = theme.motion.springs.press;
    const settle = (value: { value: number }, target: number) => {
      value.value = reducedMotion ? target : withSpring(target, spring);
    };
    settle(filled, mode === "idle" ? 0 : 1);
    settle(stopness, isStop ? 1 : 0);
    settle(presence, mode === "hidden" ? 0 : 1);
  }, [mode, reducedMotion]);
  useEffect(() => {
    cancelAnimation(sweep);
    if (!sweeping) { sweep.value = 0; return; }
    if (reducedMotion) { sweep.value = 0.5; return; }
    sweep.value = 0;
    sweep.value = withRepeat(
      withTiming(1, { duration: theme.motion.slower * 2, easing: Easing.bezier(...theme.motion.easeInOut) }),
      -1,
      false,
    );
    return () => cancelAnimation(sweep);
  }, [sweeping, reducedMotion]);
  const idle = c.hover, ink = c.accent;
  const wrapper = useAnimatedStyle(() => ({
    width: (PRIMARY_SIZE + 4) * presence.value,
    opacity: presence.value,
  }));
  const surface = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(filled.value, [0, 1], [idle, ink]),
    transform: [{ scale: scale.value * (0.7 + 0.3 * presence.value) }],
  }));
  const idleArrow = useAnimatedStyle(() => ({ opacity: (1 - filled.value) * (1 - stopness.value) }));
  const sendArrow = useAnimatedStyle(() => ({
    opacity: filled.value * (1 - stopness.value),
    transform: [{ translateY: 4 * stopness.value }, { scale: 1 - 0.3 * stopness.value }],
  }));
  const stopIcon = useAnimatedStyle(() => ({
    opacity: stopness.value,
    transform: [{ scale: 0.6 + 0.4 * stopness.value }],
  }));
  const bar = useAnimatedStyle(() => ({ left: `${-40 + sweep.value * 140}%` }));
  const press = (value: number) => {
    if (!reducedMotion && !disabled) scale.value = withSpring(value, theme.motion.springs.press);
  };
  return (
    <Animated.View style={[styles.primarySlot, wrapper]} pointerEvents={mode === "hidden" ? "none" : "auto"}
      accessibilityElementsHidden={mode === "hidden"} importantForAccessibility={mode === "hidden" ? "no-hide-descendants" : "auto"}>
      <AnimatedPressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, busy: sweeping }}
        accessibilityActions={stopAndSendLabel ? [{ name: "stopAndSend", label: stopAndSendLabel }] : undefined}
        onAccessibilityAction={(event: AccessibilityActionEvent) => {
          if (event.nativeEvent.actionName === "stopAndSend" && stopAndSendLabel) onStopAndSend();
        }}
        disabled={disabled}
        onPress={onPress}
        onLongPress={onLongPress}
        delayLongPress={380}
        onPressIn={() => press(0.92)}
        onPressOut={() => press(1)}
        hitSlop={3}
        style={[styles.primary, { borderRadius: theme.radius.pill }, surface]}
      >
        <Animated.View style={[styles.layer, idleArrow]}><ArrowUp size={20} color={c.subtle} /></Animated.View>
        <Animated.View style={[styles.layer, sendArrow]}><ArrowUp size={20} color={c.accentInk} /></Animated.View>
        <Animated.View style={[styles.layer, stopIcon]}><Square size={13} color={c.accentInk} fill={c.accentInk} /></Animated.View>
        {sweeping && (
          <View style={[styles.sweepTrack, { borderRadius: theme.radius.pill }]}>
            <Animated.View style={[styles.sweepBar, { backgroundColor: mode === "idle" ? c.muted : c.accentInk }, bar]} />
          </View>
        )}
      </AnimatedPressable>
    </Animated.View>
  );
});

/** Hairline 2pt progress that travels along a control's bottom edge. */
function SweepLine({ theme, reducedMotion }: { theme: ResolvedTheme; reducedMotion: boolean }) {
  const sweep = useSharedValue(reducedMotion ? 0.5 : 0);
  useEffect(() => {
    if (reducedMotion) { sweep.value = 0.5; return; }
    sweep.value = withRepeat(withTiming(1, { duration: theme.motion.slower * 2, easing: Easing.bezier(...theme.motion.easeInOut) }), -1, false);
    return () => cancelAnimation(sweep);
  }, [reducedMotion]);
  const bar = useAnimatedStyle(() => ({ left: `${-40 + sweep.value * 140}%` }));
  return (
    <View pointerEvents="none" style={[styles.computerTrack, { borderRadius: theme.radius.pill }]}>
      <Animated.View style={[styles.sweepBar, { backgroundColor: theme.colors.accent }, bar]} />
    </View>
  );
}

function FocusRing({ focused, theme, reducedMotion }: { focused: boolean; theme: ResolvedTheme; reducedMotion: boolean }) {
  const progress = useSharedValue(focused ? 1 : 0);
  useEffect(() => {
    progress.value = reducedMotion
      ? (focused ? 1 : 0)
      : withTiming(focused ? 1 : 0, { duration: theme.motion.base, easing: Easing.bezier(...theme.motion.easeOut) });
  }, [focused, reducedMotion]);
  const rest = theme.colors.line, active = theme.colors.lineStrong, hairline = StyleSheet.hairlineWidth;
  const style = useAnimatedStyle(() => ({
    borderColor: interpolateColor(progress.value, [0, 1], [rest, active]),
    borderWidth: hairline + progress.value * (1 - hairline),
  }));
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: theme.radius.composer }, style]} />;
}

/** Three-dot wave shown while speech is prepared or transcribed. */
function DictationWave({ theme, reducedMotion }: { theme: ResolvedTheme; reducedMotion: boolean }) {
  const phase = useSharedValue(0);
  useEffect(() => {
    if (reducedMotion) { phase.value = 0; return; }
    phase.value = withRepeat(withTiming(1, { duration: theme.motion.slower * 2, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(phase);
  }, [reducedMotion]);
  const dot = (offset: number) => () => {
    "worklet";
    const wave = Math.max(0, Math.sin(((phase.value + offset) % 1) * Math.PI * 2));
    return { opacity: 0.35 + 0.65 * wave, transform: [{ translateY: -3 * wave }] };
  };
  const first = useAnimatedStyle(dot(0));
  const second = useAnimatedStyle(dot(2 / 3));
  const third = useAnimatedStyle(dot(1 / 3));
  const base = [styles.waveDot, { backgroundColor: theme.colors.muted, borderRadius: theme.radius.pill }];
  return (
    <View style={styles.wave} accessible={false}>
      <Animated.View style={[base, first]} />
      <Animated.View style={[base, second]} />
      <Animated.View style={[base, third]} />
    </View>
  );
}

/** A file still uploading or failed; ready files render as ArtifactCards. */
function UploadTile({ entry, theme, reducedMotion, subscribe, onRemove, onRetry }: {
  entry: PendingUpload; theme: ResolvedTheme; reducedMotion: boolean;
  subscribe: (id: number, listener: (progress: number) => void) => () => void;
  onRemove: (id: number) => void; onRetry: (id: number) => void;
}) {
  const c = theme.colors;
  const progress = useSharedValue(0);
  const failed = entry.status === "error";
  useEffect(() => {
    if (failed) return;
    return subscribe(entry.id, (value) => {
      progress.value = reducedMotion ? value : withTiming(value, { duration: theme.motion.fast });
    });
  }, [entry.id, failed, reducedMotion]);
  const bar = useAnimatedStyle(() => ({ transform: [{ scaleX: progress.value }] }));
  return (
    <View
      accessibilityLabel={`${entry.file.name}, ${failed ? (typeof entry.error === "string" && entry.error ? entry.error : t("error.upload")) : t("composer.uploading")}`}
      style={[styles.tile, { borderRadius: theme.radius.md, borderColor: failed ? c.dangerLine : c.line, backgroundColor: c.sunken }]}
    >
      <View style={styles.tileBody}>
        {failed ? <AlertCircle size={16} color={c.danger} /> : <File size={16} color={c.muted} />}
        <View style={styles.tileText}>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.35} style={{ color: c.ink, fontFamily: theme.uiFonts.medium, fontSize: theme.scaledType.sm }}>
            {entry.file.name}
          </Text>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.35} style={{ color: failed ? c.danger : c.muted, fontFamily: theme.fonts.monoRegular, fontSize: theme.scaledType.xs }}>
            {failed ? t("error.upload") : t("composer.uploading")}
          </Text>
        </View>
        {failed && <ActionIcon icon={RotateCw} size={16} label={t("composer.retryUpload")} onPress={() => onRetry(entry.id)} style={styles.tileAction} />}
        <ActionIcon icon={X} size={16} label={t("file.removeNamed", { name: entry.file.name })} onPress={() => onRemove(entry.id)} style={styles.tileAction} />
      </View>
      {!failed && (
        <View style={[styles.tileTrack, { backgroundColor: c.line }]}>
          <Animated.View style={[styles.tileBar, { backgroundColor: c.accent }, bar]} />
        </View>
      )}
    </View>
  );
}

function RecordingClock({ startedAt, maxSeconds }: { startedAt: number; maxSeconds: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.min(maxSeconds, Math.max(0, Math.floor((Date.now() - startedAt) / 1_000)))), 250);
    return () => clearInterval(timer);
  }, [startedAt, maxSeconds]);
  return <AppText muted size={12} maxFontSizeMultiplier={1.35} style={styles.recordingClock}>
    {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
  </AppText>;
}

const styles = StyleSheet.create({
  outer: {
    width: "100%",
    maxWidth: 780,
    alignSelf: "center",
    paddingHorizontal: 10,
    paddingTop: 5,
  },
  card: { position: "relative" },
  composer: {
    paddingHorizontal: 5,
    paddingTop: 12,
    paddingBottom: 5,
    overflow: "hidden",
  },
  composerCompact: { paddingTop: 5 },
  attachments: { flexDirection: "row", alignItems: "center", gap: 6 },
  entry: { minWidth: 0 },
  entryCompact: { flexDirection: "row", alignItems: "center" },
  inputCompact: { flex: 1, minWidth: 64 },
  // A separate native Text probe sizes controlled revisions without remounting the input.
  input: {
    minHeight: 32,
    fontSize: 16,
    lineHeight: 24,
    marginHorizontal: 10,
    paddingTop: 0,
    paddingBottom: 4,
    paddingHorizontal: 0,
    includeFontPadding: false,
    textAlignVertical: "top",
  },
  // Android Text ignores pointerEvents; a real View gates the invisible probe.
  inputProbe: { position: "absolute", top: 0, left: 0, opacity: 0 },
  toolbar: { flexDirection: "row", alignItems: "center", gap: TOOLBAR_GAP },
  toolbarCompact: { flexShrink: 0 },
  iconTarget: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  dictationControls: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: 44 },
  dictationControlsCompact: { flex: 0, width: 200 },
  dictationStatus: { flex: 1, minWidth: 0, paddingLeft: 10, flexDirection: "row", gap: 6, alignItems: "center" },
  dictationLabel: { flexShrink: 1, minWidth: 0 },
  recordingClock: { fontVariant: ["tabular-nums"] },
  recordingDot: { width: 7, height: 7 },
  wave: { flexDirection: "row", alignItems: "center", gap: 3, height: 16, paddingHorizontal: 2 },
  waveDot: { width: 4, height: 4 },
  supplement: { minWidth: 40, minHeight: 44, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  editHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: -10, marginBottom: 6, paddingLeft: 10, paddingRight: 1, borderBottomWidth: StyleSheet.hairlineWidth },
  editCancel: { width: 44, height: 44 },
  modelTrigger: {
    minHeight: 40,
    minWidth: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
  },
  effortTrigger: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 5,
  },
  computer: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    gap: TOOLBAR_GAP,
  },
  computerTrack: { position: "absolute", left: 0, right: 0, bottom: 4, height: 2, overflow: "hidden" },
  switchTarget: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  // iOS Switch defaults to flex-start, overriding its parent's alignItems.
  switch: { alignSelf: "center", transform: [{ scale: 0.65 }] },
  primarySlot: { height: 44, alignItems: "flex-end", justifyContent: "center", overflow: "visible" },
  primary: {
    width: PRIMARY_SIZE,
    height: PRIMARY_SIZE,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 2,
    overflow: "hidden",
  },
  layer: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center" },
  sweepTrack: { position: "absolute", left: 9, right: 9, bottom: 7, height: 2, overflow: "hidden" },
  sweepBar: { position: "absolute", top: 0, bottom: 0, width: "40%" },
  tile: { width: 196, minHeight: 64, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", justifyContent: "center" },
  tileBody: { flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10 },
  tileText: { flex: 1, minWidth: 0 },
  tileAction: { width: 44, height: 44 },
  tileTrack: { position: "absolute", left: 0, right: 0, bottom: 0, height: 2 },
  tileBar: { height: 2, width: "100%", transformOrigin: "left" },
});
