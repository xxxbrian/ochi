import { errorForDisplay, localizedError, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
  type ViewInstance,
} from "react-native";
import {
  Check,
  Download,
  Folder,
  Menu,
  Monitor,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react-native";
import {
  router,
  useIsFocused,
  useNavigation,
  type NativeStackNavigationProp,
} from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  KeyboardAvoidingView,
  useKeyboardContext,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Reanimated, {
  cancelAnimation,
  interpolate,
  interpolateColor,
  runOnJS,
  SlideInRight,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { api, getAPIBaseURL, isActiveStatus } from "../lib/api";
import { clearBotDraft, stageBotDraft, type StagedBotDraft } from "../lib/botDraft";
import type { Bot, BotDraft } from "../../../shared/contracts";
import type { HandoffExcerpt } from "../../../shared/botMessages";
import { runEnd } from "../../../shared/botDecisions";
import { useBotDirectory } from "../bots/data";
import type { BotChatPresentation } from "../bots/chat/context";
import { useRunCards } from "../bots/chat/RunCards";
import { ContextChip, HandoffSuggestion } from "../bots/chat/Handoff";
import { BotEmptyChat, BotHeaderPill } from "../bots/chat/BotChatHeader";
import { BotSettingsPanel } from "../bots/settings/BotSettingsPanel";
import { botSettingsTarget, requestBotSettingsPane, subscribeBotSettingsPane, takeBotSettingsPane, WIDE_WINDOW } from "../bots/settingsPane";
import { exportTranscript } from "../lib/exportTranscript";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { useApp, useSessionList } from "../providers/AppProvider";
import { useChatSpeech } from "../hooks/useChatSpeech";
import { useSessionChat } from "../hooks/useSessionChat";
import { useDrawerNavigation } from "../hooks/useDrawerNavigation";
import { BlurScene, GlassSurface } from "../ui/GlassSurface";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { Sheet } from "../ui/Sheet";
import { SessionTitleDialog } from "../ui/SessionTitleDialog";
import { anchorGeometryKey } from "../ui/overlayGeometry";
import { bezier, toast, uiFont, useTokens, withAlpha } from "../ui/Primitives";
import {
  AppText,
  Button,
  ErrorNotice,
  Field,
  LoadingState,
} from "../components/ScreenChrome";
import { Composer, type ComposerSubmission } from "../components/Composer";
import { RunInstructionStatus } from "../components/RunInstructionStatus";
import { ChatMessages } from "../components/ChatMessages";
import { BotHandoffSheet } from "../components/BotHandoffSheet";
import { SessionDrawer } from "../components/SessionDrawer";
import { EmptyChat } from "../components/EmptyChat";
import { ComputerEmbed } from "../components/ComputerEmbed";
import { brand } from "../../brand.config";
import type { Message, PendingRun, Session } from "../lib/types";

/** Wide shell geometry (pt). Mirrors Web's >=720 layout: persistent sidebar or icon rail beside the canvas. */
const WIDE_BREAKPOINT = WIDE_WINDOW;
const SIDEBAR_WIDTH = 264;
const RAIL_WIDTH = 56;
const PANE_MIN = 320;
const COMPUTER_MAX = 520;
const EDGE_WIDTH = 22;
/** Bot settings beside the chat on wide layouts (spec §4: Web 360px column). */
const SETTINGS_WIDTH = 360;

// Project names for the header breadcrumb, scoped by account so a sign-in switch never shows a stale name.
const projectNames = new Map<string, string>();

export function ChatScreen({
  sessionId,
  projectId,
  bot,
  initialBotDraft,
  autoFocus = false,
}: {
  sessionId?: string;
  projectId?: string;
  bot?: Bot;
  initialBotDraft?: StagedBotDraft;
  /** Focus the composer once (a just-created Bot). */
  autoFocus?: boolean;
}) {
  useI18n();
  const navigation =
    useNavigation<
      NativeStackNavigationProp<
        { "c/[sessionId]": { sessionId: string } },
        "c/[sessionId]"
      >
    >();
  const { user, colors, models, preferredModel, selectPreferredModel, preferences, refreshPreferences, invalidateLists } =
    useApp();
  const theme = useTokens();
  const sessionList = useSessionList();
  const focused = useIsFocused();
  const [composerGeneration, setComposerGeneration] = useState(0);
  const chat = useSessionChat(sessionId, focused, `${projectId ?? ""}:${composerGeneration}`);
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();
  const shortViewport = viewport.width > viewport.height && viewport.height < 600;
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { reanimated: keyboard } = useKeyboardContext();
  // Android's edge-to-edge root stays full height; use live IME insets, not a cached view frame.
  const androidKeyboardPadding = useAnimatedStyle(() => ({
    paddingBottom: Math.max(0, -keyboard.height.value),
  }));
  const reducedMotion = useReducedMotion();
  const wide = viewport.width >= WIDE_BREAKPOINT;
  const drawerWidth = Math.min(320 + insets.left, viewport.width * 0.84);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerDisplayed, setDrawerDisplayed] = useState(false);
  // The wide sidebar preference is independent of the compact drawer's open state.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [computerOpen, setComputerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [prefillRequest, setPrefillRequest] = useState<{ text: string; nonce: number } | null>(null);
  // In wide mode the persistent sidebar is always "open" for navigation admission.
  const drawerNavigation = useDrawerNavigation(wide || drawerOpen, sessionId);
  const railOuter = RAIL_WIDTH + insets.left;
  const expandedOuter = SIDEBAR_WIDTH + insets.left;
  // Bot settings and Computer share the right slot; opening one closes the other.
  const settingsShown = Boolean(bot) && wide && settingsOpen && !computerOpen;
  const rightPaneMin = settingsShown ? SETTINGS_WIDTH : PANE_MIN;
  const fitsSplit = (sidebar: number) => viewport.width - sidebar - rightPaneMin >= PANE_MIN;
  // An expanded sidebar that would squeeze Chat or its right pane below its minimum yields to the rail while the pane is open.
  const autoCollapsed = wide && (computerOpen || settingsShown) && !sidebarCollapsed && !fitsSplit(expandedOuter) && fitsSplit(railOuter);
  const railActive = wide && (sidebarCollapsed || autoCollapsed);
  const sidebarOuter = !wide ? 0 : railActive ? railOuter : expandedOuter;
  const computerMode: "none" | "split" | "overlay" =
    !computerOpen ? "none" : wide && fitsSplit(sidebarOuter) ? "split" : "overlay";
  const computerWidth = computerMode === "split"
    ? Math.max(PANE_MIN, Math.min(COMPUTER_MAX, Math.floor((viewport.width - sidebarOuter) / 2)))
    : 0;
  const settingsMode: "none" | "split" | "overlay" =
    !settingsShown ? "none" : fitsSplit(sidebarOuter) ? "split" : "overlay";
  const leftInset = wide ? 0 : insets.left;
  const rightInset = computerMode === "split" || settingsMode === "split" ? 0 : insets.right;
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState("");
  const [computerDraft, setComputerDraft] = useState(Boolean(projectId));
  const memoryDraftOwner = `${sessionId ?? "new"}:${projectId ?? ""}:${composerGeneration}`;
  const [memoryChoice, setMemoryChoice] = useState({ owner: memoryDraftOwner, enabled: true });
  const memoryDraft = memoryChoice.owner === memoryDraftOwner ? memoryChoice.enabled : true;
  useEffect(() => {
    setMemoryChoice((current) => current.owner === memoryDraftOwner ? current : { owner: memoryDraftOwner, enabled: true });
  }, [memoryDraftOwner]);
  const [computerOperation, setComputerOperation] = useState<number | null>(null);
  const [error, setError] = useState<DisplayError>("");
  const [botDraft, setBotDraft] = useState(initialBotDraft?.draft);
  const [keepBusy, setKeepBusy] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [dismissedSuggestion, setDismissedSuggestion] = useState("");
  const [menu, setMenu] = useState(false);
  const [anchor, setAnchor] = useState({ x: 0, y: 0, width: 44, height: 44 });
  const [renaming, setRenaming] = useState(false);
  const [editingQueue, setEditingQueue] = useState<PendingRun | null>(null);
  const [queueText, setQueueText] = useState("");
  const [queueOperation, setQueueOperation] = useState<number | null>(null);
  const [refreshOperation, setRefreshOperation] = useState<number | null>(null);
  const refreshOwner = useRef<number | null>(null);
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const speech = useChatSpeech(
    user ? JSON.stringify([getAPIBaseURL(), user.id]) : "",
    chat.ownerKey,
    JSON.stringify([chat.ownerKey, editingMessage?.id ?? ""]),
    focused,
    chat.messages,
    chat.run,
  );
  const instructions = chat.instructions;
  const [composerHeight, setComposerHeight] = useState(146);
  const [bodyHeight, setBodyHeight] = useState(0);
  const composerScroll = useRef<ScrollViewInstance>(null);
  const composerScrollSize = useRef({ viewport: 0, content: 0 });
  const revealComposerEnd = useCallback(() => {
    const size = composerScrollSize.current;
    if (shortViewport && size.viewport > 0 && size.content > size.viewport) {
      composerScroll.current?.scrollToEnd({ animated: false });
    }
  }, [shortViewport]);
  const geometry = `${anchorGeometryKey(viewport.width, insets)}:${wide}:${sidebarOuter}:${computerOpen}:${settingsShown}`;
  const menuGeometry = useRef(geometry);
  menuGeometry.current = geometry;
  useEffect(() => { setMenu(false); }, [geometry]);
  const shift = useSharedValue(0);
  const sidebarWidth = useSharedValue(wide ? sidebarOuter : drawerWidth);
  const menuRef = useRef<ViewInstance>(null);
  const mountedSession = useRef("");
  const actionEpoch = useRef(0);
  const actionSession = useRef(sessionId);
  if (actionSession.current !== sessionId) {
    actionSession.current = sessionId;
    actionEpoch.current += 1;
  }
  const computerBusy = computerOperation === actionEpoch.current;
  const queueBusy = queueOperation === actionEpoch.current;
  const refreshEpoch = actionEpoch.current;
  const refreshChat = useCallback(() => {
    if (!sessionId || actionSession.current !== sessionId || actionEpoch.current !== refreshEpoch) return;
    const owner = refreshEpoch;
    if (refreshOwner.current === owner) return;
    refreshOwner.current = owner;
    setError("");
    setRefreshOperation(owner);
    void chat.refresh().catch((reason) => {
      if (actionEpoch.current === owner) setError(errorForDisplay(reason, "error.refresh"));
    }).finally(() => {
      if (refreshOwner.current === owner) refreshOwner.current = null;
      setRefreshOperation((current) => current === owner ? null : current);
    });
  }, [chat.refresh, sessionId, refreshEpoch]);
  const drawerState = useRef(drawerOpen);
  drawerState.current = drawerOpen;
  const { colors: palette, radius, motion } = theme;
  const revealBorder = withAlpha(palette.line, 0);
  // Compact reveal card: the chat page rounds and gains a hairline as it slides off the sidebar.
  const mainFrameStyle = useAnimatedStyle(() => {
    const progress = drawerWidth > 0 ? Math.min(1, Math.max(0, shift.value / drawerWidth)) : 0;
    return {
      transform: [{ translateX: shift.value }],
      borderRadius: interpolate(progress, [0, 1], [0, radius.xl]),
    };
  });
  const mainStyle = useAnimatedStyle(() => {
    const progress = drawerWidth > 0 ? Math.min(1, Math.max(0, shift.value / drawerWidth)) : 0;
    return {
      borderRadius: interpolate(progress, [0, 1], [0, radius.xl]),
      borderColor: interpolateColor(progress, [0, 1], [revealBorder, palette.line]),
    };
  });
  const sidebarStyle = useAnimatedStyle(() => ({ width: sidebarWidth.value }));
  const hideDrawer = useCallback(() => {
    if (!drawerState.current) setDrawerDisplayed(false);
  }, []);
  const animateDrawer = useCallback((open: boolean) => {
    const target = open ? drawerWidth : 0;
    cancelAnimation(shift);
    if (reducedMotion) {
      shift.value = target;
      if (!open) hideDrawer();
      return;
    }
    shift.value = withTiming(target, { duration: motion.base, easing: bezier(motion.easeOut) }, (finished) => {
      if (finished && !open) runOnJS(hideDrawer)();
    });
  }, [drawerWidth, hideDrawer, motion.base, motion.easeOut, reducedMotion, shift]);
  function openDrawer() {
    if (!drawerNavigation.canHandleInput()) return;
    setDrawerDisplayed(true);
    setDrawerOpen(true);
  }
  function newChat() {
    if (bot) {
      setDrawerOpen(false);
      router.replace("/c/new");
      return;
    }
    actionEpoch.current += 1;
    setPrefillRequest(null);
    setComposerGeneration((current) => current + 1);
    setMenu(false);
    setDrawerOpen(false);
    setEditingMessage(null);
    setEditingQueue(null);
    setRenaming(false);
    setError("");
    setComputerOperation(null);
    setQueueOperation(null);
    setQueueText("");
    mountedSession.current = "";
    const selected = preferredModel;
    setModelId(selected?.id ?? "");
    setEffort(selected?.default_effort ?? "");
    navigation.setParams({ sessionId: "new" });
  }
  function requestNewChat() {
    if (drawerNavigation.canHandleInput()) newChat();
  }
  const active = isActiveStatus(chat.run?.status);
  // ---- Bot chat identity, receipts and run cards ----
  const directory = useBotDirectory(user?.id, bot ? 20_000 : false);
  const listedBot = bot ? directory.all.find((item) => item.id === bot.id) : undefined;
  const botName = listedBot?.name ?? bot?.name;
  const botAvatarValue = listedBot?.avatar ?? bot?.avatar;
  const selfBot = useMemo(() => bot ? { id: bot.id, avatar: botAvatarValue, name: botName ?? "" } : undefined, [bot?.id, botAvatarValue, botName]); // eslint-disable-line react-hooks/exhaustive-deps
  const groupNames = useMemo(() => selfBot ? directory.groups.filter((item) => item.members.includes(selfBot.id)).map((item) => item.name) : [],
    [directory.groups, selfBot]);
  const presentation = useMemo<BotChatPresentation | undefined>(() => selfBot ? {
    kind: "bot",
    self: selfBot,
    bots: directory.all,
    onOpenBot: (id) => { if (id !== selfBot.id) router.push(`/bots/${id}` as never); },
    groupNames,
    processVisible: directory.processVisible,
  } : undefined, [selfBot, directory.all, groupNames, directory.processVisible]);
  const runCards = useRunCards(chat.botRuns, chat.run?.run_id, chat.messages);
  const botBusy = Boolean(bot) && (active || (Boolean(listedBot?.run_status) && listedBot?.run_status !== "waiting_user") || chat.botRuns.some((item) => isActiveStatus(item.status) && item.status !== "waiting_user"));
  const botWaiting = Boolean(bot) && (chat.run?.status === "waiting_user" || chat.botRuns.some((item) => item.status === "waiting_user"));
  const model = models.find((item) => item.id === modelId);
  useEffect(() => setEditingMessage(null), [sessionId]);
  useEffect(() => {
    if (
      sessionId &&
      chat.session?.id === sessionId &&
      mountedSession.current !== chat.session.id
    ) {
      mountedSession.current = chat.session.id;
      const selected =
        models.find((item) => item.id === chat.session?.model_id) ??
        preferredModel;
      setModelId(selected?.id ?? "");
      setEffort(chat.session.effort ?? selected?.default_effort ?? "");
    } else if (!sessionId && preferredModel && !models.some((item) => item.id === modelId)) {
      setModelId(preferredModel.id);
      setEffort(preferredModel.default_effort ?? "");
    }
  }, [chat.session, models, preferredModel, sessionId, modelId]);
  useEffect(() => {
    if (!sessionId)
      setComputerDraft(
        projectId ? true : (preferences?.computer_default ?? false),
      );
  }, [preferences?.computer_default, projectId, sessionId]);
  useEffect(() => {
    if (wide) return;
    animateDrawer(drawerOpen);
  }, [drawerOpen, animateDrawer, wide]);
  useEffect(() => {
    // Crossing into wide mode retires the compact drawer: no animation, open state, gesture or Back interception.
    if (!wide) return;
    cancelAnimation(shift);
    shift.value = 0;
    setDrawerOpen(false);
    setDrawerDisplayed(false);
  }, [wide, shift]);
  useEffect(() => {
    const target = wide ? sidebarOuter : drawerWidth;
    cancelAnimation(sidebarWidth);
    if (!wide || reducedMotion) sidebarWidth.value = target;
    else sidebarWidth.value = withTiming(target, { duration: motion.base, easing: bezier(motion.easeOut) });
  }, [wide, sidebarOuter, drawerWidth, reducedMotion, motion.base, motion.easeOut, sidebarWidth]);
  useEffect(() => {
    if ((computerMode !== "overlay" && settingsMode !== "overlay") || !focused) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!navigation.isFocused()) return false;
      setComputerOpen(false);
      setSettingsOpen(false);
      return true;
    });
    return () => back.remove();
  }, [computerMode, settingsMode, focused, navigation]);
  useEffect(() => {
    if (!drawerOpen || !focused || wide) return;
    Keyboard.dismiss();
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!navigation.isFocused()) return false;
      if (drawerNavigation.canHandleInput()) setDrawerOpen(false);
      return true;
    });
    return () => back.remove();
  }, [drawerOpen, focused, navigation, drawerNavigation.canHandleInput, wide]);
  // Compact edge gesture: closed it only begins in the left edge strip; open it drags the page back from anywhere.
  const drag = useRef({ allowed: false, startOpen: false });
  const edgeGesture = useMemo(() => {
    const canHandleInput = drawerNavigation.canHandleInput;
    return Gesture.Pan()
      .runOnJS(true)
      .enabled(!wide && focused && computerMode === "none")
      .hitSlop(drawerOpen ? undefined : { left: 0, width: EDGE_WIDTH + insets.left })
      .activeOffsetX(drawerOpen ? [-25, 25] : [-1000, 25])
      .failOffsetY([-20, 20])
      .onStart(() => {
        drag.current = { allowed: canHandleInput(), startOpen: drawerState.current };
        if (!drag.current.allowed) return;
        cancelAnimation(shift);
        if (!drag.current.startOpen) {
          Keyboard.dismiss();
          setDrawerDisplayed(true);
        }
      })
      .onUpdate((event) => {
        if (!drag.current.allowed) return;
        const origin = drag.current.startOpen ? drawerWidth : 0;
        shift.value = Math.min(drawerWidth, Math.max(0, origin + event.translationX));
      })
      .onEnd((event, success) => {
        if (!drag.current.allowed) return;
        if (!success) return;
        drag.current.allowed = false;
        const open = drag.current.startOpen
          ? !(event.translationX < -45 || event.velocityX < -500)
          : event.translationX > 55 || event.velocityX > 500;
        if (!canHandleInput()) {
          animateDrawer(drawerState.current);
          return;
        }
        if (open !== drawerState.current) setDrawerOpen(open);
        else animateDrawer(open);
      })
      .onFinalize(() => {
        if (!drag.current.allowed) return;
        drag.current.allowed = false;
        animateDrawer(drawerState.current);
      });
  }, [wide, focused, computerMode, drawerOpen, insets.left, drawerWidth, drawerNavigation.canHandleInput, animateDrawer, shift]);
  const submit = useCallback(
    async ({ text, files, options }: ComposerSubmission) => {
      const owner = actionEpoch.current;
      let acceptedCreated = false;
      setError("");
      try {
        if (sessionId) {
          const sent = await chat.send(text, {
            ...options,
            attachments: files,
            source_session_id: botDraft?.source_session_id,
            source_message_ids: botDraft?.source_message_ids,
            ...(editingMessage ? { edit_message_id: editingMessage.id } : {}),
          });
          if (owner !== actionEpoch.current) return false;
          if (sent && botDraft && initialBotDraft && user) {
            clearBotDraft(user.id, initialBotDraft);
            setBotDraft(undefined);
          }
          setEditingMessage((current) =>
            current?.id === editingMessage?.id ? null : current,
          );
          return true;
        } else {
          const result = await chat.createAndSend(text, {
            ...options, model_id: modelId, effort, project_id: projectId,
            computer_enabled: computerDraft, memory_enabled: memoryDraft, attachments: files,
          });
          if (!result || owner !== actionEpoch.current) return false;
          acceptedCreated = true;
          navigation.setParams({ sessionId: result.session.id });
          invalidateLists();
          if (result.error) {
            setError(errorForDisplay(result.error, "error.send"));
            throw result.error;
          }
          return true;
        }
      } catch (reason) {
        if (acceptedCreated || owner === actionEpoch.current) throw reason;
        return false;
      }
    },
    [
      sessionId,
      chat.send,
      chat.createAndSend,
      modelId,
      effort,
      projectId,
      computerDraft,
      memoryDraft,
      invalidateLists,
      navigation,
      editingMessage,
      botDraft,
      initialBotDraft,
      user,
    ],
  );
  async function setComputer(enabled: boolean) {
    if (computerBusy) return;
    const owner = actionEpoch.current;
    setComputerOperation(owner);
    setError("");
    try {
      if (sessionId)
        await chat.updateSession({
          computer_enabled: enabled,
          remember_computer_default:
            !chat.session?.project_id &&
            !(
              !chat.session?.computer_enabled &&
              active &&
              chat.run?.computer_granted
            ),
        });
      else {
        setComputerDraft(enabled);
        if (!projectId) {
          await api.updatePreferences({ computer_default: enabled });
          await refreshPreferences();
        }
      }
    } catch (reason) {
      if (owner === actionEpoch.current)
        setError(errorForDisplay(reason, "error.action"));
    } finally {
      if (owner === actionEpoch.current) setComputerOperation(null);
    }
  }
  async function retry(message: Message) {
    const source =
      chat.messages.find(
        (item) => item.role === "user" && item.run_id === message.run_id,
      ) ?? [...chat.messages].reverse().find((item) => item.role === "user");
    if (!source) throw localizedError("error.originalMessageMissing");
    await chat.send(source.content, {
      model_id: modelId,
      effort,
      retry_run_id: message.run_id,
    });
  }
  function deleteChat() {
    const owner = actionEpoch.current;
    setMenu(false);
    Alert.alert(t("chat.deleteConfirm"), chat.session?.title || t("chat.new"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () => {
          if (sessionId)
            void api
              .deleteSession(sessionId)
              .then(() => {
                invalidateLists();
                if (owner === actionEpoch.current) router.replace("/");
              })
              .catch((reason) => {
                if (owner === actionEpoch.current)
                  setError(errorForDisplay(reason, "error.delete"));
              });
        },
      },
    ]);
  }
  function toggleComputer() {
    if (!drawerNavigation.canHandleInput()) return;
    void haptics.tap();
    setMenu(false);
    setSettingsOpen(false);
    setComputerOpen((open) => !open);
  }
  function toggleSettings() {
    if (!bot || !drawerNavigation.canHandleInput()) return;
    void haptics.tap();
    if (!wide) {
      router.push(`/bots/${bot.id}/settings` as never);
      return;
    }
    setComputerOpen(false);
    setSettingsOpen((open) => !open);
  }
  // A settings link or menu action on a wide window lands here (spec §4): show the pane beside this chat.
  const botId = bot?.id;
  useEffect(() => {
    if (!botId || !wide || !focused) return;
    const claim = () => {
      if (!takeBotSettingsPane(botId)) return;
      setComputerOpen(false);
      setSettingsOpen(true);
    };
    claim();
    return subscribeBotSettingsPane(claim);
  }, [botId, wide, focused]);
  const { canAct: drawerCanAct, pushDestination } = drawerNavigation;
  const navigateFromDrawer = useCallback((path: string) => {
    const target = wide ? botSettingsTarget(path) : null;
    if (!target) return pushDestination(path);
    if (target === botId) {
      if (!drawerCanAct()) return false;
      setComputerOpen(false);
      setSettingsOpen(true);
      return true;
    }
    const opened = pushDestination(`/bots/${encodeURIComponent(target)}`);
    if (opened) requestBotSettingsPane(target);
    return opened;
  }, [wide, botId, drawerCanAct, pushDestination]);
  const openComputer = useCallback(() => {
    void haptics.tap();
    setComputerOpen(true);
  }, []);
  function toggleSidebar() {
    // Expanding while the rail was forced by the Computer split closes Computer instead of squeezing both panes.
    if (autoCollapsed) {
      setComputerOpen(false);
      setSidebarCollapsed(false);
    } else setSidebarCollapsed((collapsed) => !collapsed);
  }
  const listedSession = sessionId ? sessionList.page?.items.find((item) => item.id === sessionId) : undefined;
  const isPinned = Boolean((chat.session ?? listedSession)?.pinned_at);
  function togglePin() {
    if (!sessionId) return;
    const owner = actionEpoch.current;
    setMenu(false);
    void chat
      .updateSession({ pinned: !isPinned })
      .then((updated) => {
        if (!updated) return;
        sessionList.cache.updateSession(updated);
        if (owner !== actionEpoch.current) return;
        void haptics.select();
        toast(t(updated.pinned_at ? "sidebar.pinnedToast" : "sidebar.unpinned"), { icon: "check" });
      })
      .catch((reason) => {
        if (owner !== actionEpoch.current) return;
        void haptics.error();
        setError(errorForDisplay(reason, "error.action"));
      });
  }
  const exportSession = useCallback((id: string, title: string) => {
    void exportTranscript(id, title || t("chat.new"))
      .then(() => {
        void haptics.success();
        toast(t("sidebar.exported"), { icon: "check" });
      })
      .catch(() => {
        void haptics.error();
        toast(t("sidebar.exportFailed"), { icon: "error" });
      });
  }, []);
  // Single header status line, in the same priority order as Web's chat header.
  // Bot chats let a newer turn proceed while an older run waits. That run arrives in botRuns rather
  // than the snapshot, and it owns the header state once the latest turn is idle (Web: App.tsx).
  const parkedWait = bot && !chat.posting && !isActiveStatus(chat.run?.status)
    ? chat.botRuns.find((item) => item.status === "waiting_user" && item.run_id !== chat.run?.run_id) : undefined;
  const runStatus = parkedWait ? parkedWait.status : chat.run?.status;
  const waitingKind = (parkedWait ? parkedWait.waiting_input : chat.run?.waiting_input)?.kind;
  // A cancelled run reads as expired when its last recorded decision says the wait expired.
  const runExpired = runEnd(chat.run?.status, chat.run?.decisions?.length ? chat.run.decisions
    : chat.messages.find((item) => item.role === "assistant" && item.run_id === chat.run?.run_id)?.decisions) === "expired";
  const status: { text: string; tone: "muted" | "done" | "danger" } = chat.reconnecting
    ? { text: t("chat.reconnecting"), tone: "muted" }
    : runStatus === "waiting_user"
      ? { text: t(waitingKind === "computer_permission" ? "status.waitingPermission" : "status.waitingReply"), tone: "muted" }
      : runStatus === "queued"
        ? { text: t("status.queued"), tone: "muted" }
        : runStatus === "waiting_resource"
          ? { text: t("status.waitingWorkspace"), tone: "muted" }
          : runStatus === "cancelling"
            ? { text: t("status.stopping"), tone: "muted" }
            : chat.posting || runStatus === "running"
              ? { text: t("status.working"), tone: "muted" }
              : runStatus === "completed"
                ? { text: t("status.completed"), tone: "done" }
                : runStatus === "failed"
                  ? { text: t("status.failed"), tone: "danger" }
                  : runStatus === "cancelled"
                    ? { text: t(runExpired ? "status.expired" : "status.stopped"), tone: "muted" }
                    : runStatus === "interrupted"
                      ? { text: t("status.interrupted"), tone: "muted" }
                      : { text: "", tone: "muted" };
  const breadcrumbProject = chat.session?.project_id ?? (sessionId ? undefined : projectId);
  const projectKey = breadcrumbProject ? `${user?.id ?? ""}:${breadcrumbProject}` : "";
  const [projectLabel, setProjectLabel] = useState<{ key: string; name: string } | null>(null);
  useEffect(() => {
    if (!breadcrumbProject || projectNames.has(projectKey)) return;
    let current = true;
    void api.project(breadcrumbProject).then((project) => {
      if (projectNames.size > 32) projectNames.clear();
      projectNames.set(projectKey, project.name);
      if (current) setProjectLabel({ key: projectKey, name: project.name });
    }).catch(() => undefined);
    return () => { current = false; };
  }, [breadcrumbProject, projectKey]);
  const projectName = !breadcrumbProject
    ? ""
    : projectNames.get(projectKey) ??
      (projectLabel?.key === projectKey ? projectLabel.name : "") ??
      "";
  const breadcrumbName = projectName || (chat.session?.project_id === breadcrumbProject ? chat.session?.project_name ?? "" : "");
  const computerOn = sessionId
    ? Boolean(
        chat.session?.computer_enabled ||
          (active && chat.run?.computer_granted),
      )
    : computerDraft;
  const composer = (
    <View
      onLayout={(event) => {
        const height = Math.ceil(event.nativeEvent.layout.height);
        setComposerHeight((current) => current === height ? current : height);
      }}
      style={[
        styles.composerArea,
        { maxHeight: bodyHeight || undefined },
      ]}
    >
      <ScrollView
        ref={composerScroll}
        style={{ flexGrow: 0 }}
        contentContainerStyle={{ paddingBottom: keyboardVisible ? 6 : Math.max(insets.bottom, 8) }}
        keyboardShouldPersistTaps="always"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        onLayout={(event) => {
          const height = Math.round(event.nativeEvent.layout.height);
          if (composerScrollSize.current.viewport === height) return;
          composerScrollSize.current.viewport = height;
          revealComposerEnd();
        }}
        onContentSizeChange={(_width, height) => {
          const content = Math.ceil(height);
          if (composerScrollSize.current.content === content) return;
          composerScrollSize.current.content = content;
          revealComposerEnd();
        }}
      >
      <RunInstructionStatus items={instructions.items} error={instructions.error} syncError={instructions.syncError}
        retryPending={instructions.retryPending} submitting={instructions.submitting} onRetry={instructions.retry} onRefresh={instructions.refresh} />
      <Composer
        key={composerGeneration}
        freshDraft={composerGeneration > 0}
        prefillRequest={prefillRequest}
        initialDraft={initialBotDraft?.draft.message}
        initialFiles={initialBotDraft?.draft.files}
        retainedDraft={initialBotDraft?.composer}
        botName={botName}
        variant={bot ? "bot" : "session"}
        autoFocus={autoFocus}
        accessory={bot && botDraft ? (
          <ContextChip title={initialBotDraft?.context.title} excerpts={botDraft.source_message_ids.length ? initialBotDraft?.context.excerpts ?? [] : []}
            files={botDraft.files.length}
            onRemove={() => {
              if (initialBotDraft && user) clearBotDraft(user.id, initialBotDraft);
              setBotDraft(undefined);
            }} />
        ) : null}
        draftKey={sessionId ?? `new-${projectId ?? "chat"}`}
        models={models}
        modelId={modelId}
        effort={effort}
        onModel={(id) => {
          setModelId(id);
          setEffort(
            models.find((item) => item.id === id)?.default_effort ?? "",
          );
          // Only Sessions offer a model; Bots use the administrator's.
          void selectPreferredModel(id).catch((reason) =>
            setError(errorForDisplay(reason, "error.rememberModel")),
          );
        }}
        onEffort={setEffort}
        computerEnabled={computerOn}
        computerBusy={computerBusy}
        computerOnce={Boolean(sessionId && active && chat.run?.computer_granted && !chat.session?.computer_enabled)}
        computerActive={Boolean(active && computerOn)}
        onComputer={bot ? undefined : (enabled) => void setComputer(enabled)}
        memoryEnabled={chat.session?.memory_enabled ?? memoryDraft}
        memoryGloballyEnabled={preferences?.memory_enabled ?? true}
        memoryFixed={Boolean(sessionId || chat.session)}
        onMemory={(enabled) => {
          if (!sessionId && !chat.session && !chat.posting)
            setMemoryChoice({ owner: memoryDraftOwner, enabled });
        }}
        running={active}
        stopping={chat.run?.status === "cancelling"}
        unavailable={chat.loading || chat.posting}
        onStop={() =>
          void chat
            .stop()
            .catch((reason) =>
              setError(errorForDisplay(reason, "error.stop")),
            )
        }
        onSubmit={submit}
        onSupplement={instructions.canSend && !editingMessage ? instructions.send : undefined}
        supplementBusy={instructions.submitting}
        supplementAccepted={instructions.accepted}
        editingMessage={editingMessage}
        onCancelEdit={() => setEditingMessage(null)}
        dictation={speech.dictation}
        pendingRuns={chat.pending}
        onEditQueued={(item) => {
          setEditingQueue(item);
          setQueueText(item.message);
        }}
        onDeleteQueued={(item) =>
          void chat
            .cancelQueued(item.run_id)
            .catch((reason) => setError(errorForDisplay(reason, "error.action")))
        }
        availableHeight={bodyHeight ? Math.max(0, bodyHeight - 20 - (instructions.items.length || instructions.error || instructions.syncError ? 36 : 0)) : undefined}
      />
      </ScrollView>
    </View>
  );
  const suggestion = !bot && !active && chat.messages.at(-1)?.role === "assistant" ? chat.messages.at(-1) : undefined;
  const suggestedBot = suggestion?.id !== dismissedSuggestion ? suggestion?.bot_suggestion : undefined;
  const suggestedListing = suggestedBot ? directory.all.find((item) => item.id === suggestedBot) : undefined;
  const suggestionName = suggestedListing?.name ?? suggestion?.bot_suggestion_name ?? "";
  const suggestedRequest = chat.messages.find((item) => item.run_id === suggestion?.run_id && item.role === "user")?.content ?? "";
  useEffect(() => {
    if (suggestedBot && !suggestedListing) void directory.refresh();
  }, [suggestedBot]); // eslint-disable-line react-hooks/exhaustive-deps
  function openHandoff(draft: BotDraft, excerpts: HandoffExcerpt[]) {
    if (!user) return;
    stageBotDraft(user.id, draft, { title: chat.session?.title, excerpts });
    setHandoffOpen(false);
    setDismissedSuggestion(suggestion?.id ?? "");
    router.push(`/bots/${draft.botId}` as never);
  }
  function keepHere() {
    if (keepBusy) return;
    setKeepBusy(true);
    setDismissedSuggestion(suggestion?.id ?? "");
    void chat.send(t("bot.continueRequest")).catch((reason) => {
      setDismissedSuggestion("");
      setError(errorForDisplay(reason, "error.send"));
    }).finally(() => setKeepBusy(false));
  }
  const suggestionCard = suggestedBot && sessionId ? (
    <View style={{ width: "100%", maxWidth: 780, alignSelf: "center" }}>
      <HandoffSuggestion bot={{ id: suggestedBot, avatar: suggestedListing?.avatar }} name={suggestionName}
        description={suggestedListing?.description} busy={keepBusy}
        onOpenDraft={() => openHandoff({ botId: suggestedBot, message: suggestedRequest, source_session_id: sessionId, source_message_ids: [], files: [] }, [])}
        onChooseContext={() => setHandoffOpen(true)}
        onKeepHere={keepHere}
        onDismiss={() => setDismissedSuggestion(suggestion?.id ?? "")} />
    </View>
  ) : null;
  const conversation = (
    <View style={{ flex: 1, minHeight: 0, paddingLeft: leftInset, paddingRight: rightInset }} onLayout={(event) => {
      const height = Math.round(event.nativeEvent.layout.height);
      setBodyHeight((current) => current === height ? current : height);
    }}>
      <BlurScene overlay={composer}>
        {chat.loading ? (
          <LoadingState />
        ) : sessionId ? (
          <ChatMessages
            sessionKey={sessionId}
            messages={chat.messages}
            run={chat.run}
            hasOlder={chat.hasOlder}
            loadingOlder={chat.loadingOlder}
            loadOlder={chat.loadOlder}
            refreshing={refreshOperation === actionEpoch.current}
            onRefresh={refreshChat}
            resume={chat.resume}
            onRetry={bot ? undefined : retry}
            onEdit={bot ? undefined : setEditingMessage}
            footer={suggestionCard}
            presentation={presentation}
            runCards={runCards}
            resumeRun={(runId, answer, waiting) => chat.resume(answer, runId, waiting.id)}
            onStopRun={(runId) => chat.stop(runId)}
            empty={selfBot ? <BotEmptyChat bot={selfBot} description={listedBot?.description ?? bot?.description} /> : null}
            onOpenComputer={openComputer}
            readAloud={speech.readAloud}
            bottomInset={composerHeight + 20}
          />
        ) : (
          <View style={[styles.home, { paddingBottom: composerHeight }]}>
            <EmptyChat
              userName={user?.display_name || user?.username}
              compact={shortViewport}
              onPickPrompt={(text) => setPrefillRequest((previous) => ({ text, nonce: (previous?.nonce ?? 0) + 1 }))}
            />
          </View>
        )}
      </BlurScene>
    </View>
  );
  const openMenu = () => {
    const measuredGeometry = menuGeometry.current;
    menuRef.current?.measureInWindow((x, y, width, height) => {
      if (measuredGeometry !== menuGeometry.current) return;
      setAnchor({ x, y, width, height });
      setMenu(true);
    });
  };
  const statusColor = status.tone === "danger" ? palette.danger : palette.muted;
  const header = (
    <View
      style={[
        styles.header,
        { paddingTop: insets.top + 3, paddingLeft: leftInset + 12, paddingRight: rightInset + 12 },
        shortViewport && { paddingBottom: 4 },
      ]}
    >
      {!wide && (
        <HeaderGlassAction
          icon={Menu}
          label={t("chat.openSidebar")}
          color={colors.text}
          onPress={openDrawer}
        />
      )}
      {bot && wide && <View style={styles.headerSingleAction} />}
      {bot ? (
        <BotHeaderPill bot={selfBot} name={botName ?? ""} busy={botBusy} waiting={botWaiting} selected={settingsShown}
          label={t("bot.settings")} onPress={toggleSettings}
          status={status.text && status.tone !== "done" ? status.text : ""} statusTone={status.tone === "danger" ? "danger" : "muted"} />
      ) : <View style={styles.titleBlock}>
        {breadcrumbProject && breadcrumbName ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={breadcrumbName}
            hitSlop={6}
            onPress={() => {
              if (drawerNavigation.canHandleInput()) router.push(`/projects/${breadcrumbProject}` as never);
            }}
            style={styles.breadcrumb}
          >
            <Folder size={12} color={palette.muted} strokeWidth={1.8} />
            <AppText
              size={12}
              numberOfLines={1}
              style={[styles.breadcrumbText, { color: palette.muted, fontFamily: uiFont(theme) }]}
            >
              {breadcrumbName}
            </AppText>
          </Pressable>
        ) : null}
        <AppText weight="medium" size={sessionId ? 15 : 17} numberOfLines={1}>
          {sessionId ? (chat.session?.title || t("chat.new")) : brand.displayName}
        </AppText>
        <View accessibilityLiveRegion="polite" style={styles.status}>
          {status.text ? (
            <>
              {status.tone === "done" ? <Check size={11} color={palette.subtle} strokeWidth={2} /> : null}
              <AppText
                size={11}
                numberOfLines={1}
                style={{ color: statusColor, fontFamily: uiFont(theme) }}
              >
                {status.text}
              </AppText>
            </>
          ) : null}
        </View>
      </View>}
      <GlassSurface interactive style={[bot ? styles.headerSingleAction : styles.headerActions, { borderRadius: radius.pill }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("computer.title")}
          accessibilityState={{ selected: computerOpen }}
          onPress={toggleComputer}
          style={[
            styles.headerAction,
            { borderRadius: radius.pill },
            computerOpen && { backgroundColor: palette.active },
          ]}
        >
          <Monitor size={20} color={computerOpen ? palette.accent : colors.text} strokeWidth={computerOpen ? 2.1 : 1.8} />
        </Pressable>
        {!bot && <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("chat.new")}
          onPress={requestNewChat}
          style={styles.headerAction}
        >
          <SquarePen size={21} color={colors.text} strokeWidth={1.8} />
        </Pressable>}
        {bot ? null : sessionId ? (
          <View ref={menuRef} collapsable={false}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("chat.options")}
              onPress={openMenu}
              style={styles.headerAction}
            >
              <MoreHorizontal size={21} color={colors.text} strokeWidth={1.8} />
            </Pressable>
          </View>
        ) : null}
      </GlassSurface>
    </View>
  );
  return (
    <GestureDetector gesture={edgeGesture}>
    <View style={[styles.root, { backgroundColor: palette.sidebar }]}>
      {/* Slot 0: persistent wide sidebar/rail, or the compact drawer revealed under the chat page. */}
      <Reanimated.View
        collapsable={false}
        style={[
          wide
            ? [styles.sidebar, { borderRightColor: palette.line }]
            : styles.drawer,
          sidebarStyle,
        ]}
        pointerEvents={wide || drawerOpen ? "auto" : "none"}
        accessibilityElementsHidden={!wide && !drawerOpen}
        importantForAccessibility={wide || drawerOpen ? "auto" : "no-hide-descendants"}
      >
        {(wide || drawerDisplayed) && (
          // Inner content keeps its target width while only the clipped outer width animates.
          <View style={{ width: wide ? sidebarOuter : drawerWidth, flex: 1 }}>
            <SessionDrawer
              open={wide || drawerOpen}
              canAct={drawerNavigation.canAct}
              onNavigate={navigateFromDrawer}
              onSelectSession={(id) => {
                const opened = bot
                  ? drawerNavigation.pushDestination(`/c/${id}`)
                  : drawerNavigation.selectSession(id);
                if (opened && !wide) setDrawerOpen(false);
              }}
              onNewChat={() => {
                if (drawerNavigation.canAct()) newChat();
              }}
              onDeletedSession={(id) => {
                if (actionSession.current === id) newChat();
              }}
              activeId={sessionId}
              wide={wide}
              collapsed={railActive}
              onToggleCollapse={toggleSidebar}
              computerOpen={computerOpen}
              onToggleComputer={toggleComputer}
              onExportSession={(item: Session) => exportSession(item.id, item.title)}
            />
          </View>
        )}
      </Reanimated.View>
      {/* Slot 1: the single Chat column. It never remounts across breakpoints, so input focus and scroll survive. */}
      <View
        collapsable={false}
        pointerEvents="box-none"
        accessibilityElementsHidden={drawerOpen || computerMode === "overlay"}
        importantForAccessibility={drawerOpen || computerMode === "overlay" ? "no-hide-descendants" : "auto"}
        style={styles.chatColumn}
      >
        <Reanimated.View
          collapsable={false}
          style={[
            styles.mainFrame,
            { backgroundColor: palette.canvas },
            drawerDisplayed && !wide && { boxShadow: theme.shadow.card },
            mainFrameStyle,
          ]}
        >
          <Reanimated.View style={[styles.main, { backgroundColor: palette.canvas }, mainStyle]}>
            {header}
            <ErrorNotice
              error={error || chat.error}
              retry={
                sessionId
                  ? () => void chat.refresh().catch(() => undefined)
                  : undefined
              }
            />
            {Platform.OS === "android" ? (
              <Reanimated.View style={[{ flex: 1 }, androidKeyboardPadding]}>
                {conversation}
              </Reanimated.View>
            ) : (
              <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1 }}>
                {conversation}
              </KeyboardAvoidingView>
            )}
            {!keyboardVisible && insets.bottom > 0 && (
              <View
                pointerEvents="none"
                accessibilityElementsHidden
                importantForAccessibility="no"
                style={[styles.bottomFill, { height: insets.bottom, backgroundColor: palette.canvas }]}
              />
            )}
            {drawerOpen && (
              <Pressable
                style={StyleSheet.absoluteFill}
                accessibilityLabel={t("chat.closeSidebar")}
                onPress={() => {
                  if (drawerNavigation.canHandleInput()) setDrawerOpen(false);
                }}
              />
            )}
          </Reanimated.View>
        </Reanimated.View>
      </View>
      {/* Slot 2: one Computer instance, docked right in a wide split or laid over Chat; changing mode never reloads it. */}
      {computerOpen && (
        <View
          style={
            computerMode === "split"
              ? [styles.computerPane, { width: computerWidth, borderLeftColor: palette.line, backgroundColor: palette.canvas }]
              : [styles.computerOverlay, { left: wide ? sidebarOuter : 0, backgroundColor: palette.canvas }]
          }
        >
          <ComputerEmbed showHeader sessionId={bot?.session_id} onClose={() => setComputerOpen(false)} applySafeBottom applySafeRight />
        </View>
      )}
      {settingsShown && bot && (
        <>
          {settingsMode === "overlay" && (
            <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: palette.scrim, zIndex: 9 }]} accessibilityLabel={t("common.close")}
              onPress={() => setSettingsOpen(false)} />
          )}
          <Reanimated.View
            entering={reducedMotion ? undefined : SlideInRight.springify().damping(motion.springs.settle.damping).stiffness(motion.springs.settle.stiffness)}
            style={[
              settingsMode === "split"
                ? [styles.computerPane, { width: SETTINGS_WIDTH, borderLeftColor: palette.line }]
                : [styles.computerOverlay, { left: undefined, width: Math.min(SETTINGS_WIDTH, viewport.width - sidebarOuter), boxShadow: theme.shadow.pop }],
              { backgroundColor: palette.canvas, paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom },
            ]}
          >
            <BotSettingsPanel botId={bot.id} presentation="pane" onClose={() => setSettingsOpen(false)} />
          </Reanimated.View>
        </>
      )}
      <AnchoredMenu
        visible={menu}
        onClose={() => setMenu(false)}
        anchor={anchor}
        items={[
          {
            key: "pin",
            title: t(isPinned ? "sidebar.unpin" : "sidebar.pin"),
            icon: isPinned ? PinOff : Pin,
            onPress: togglePin,
          },
          {
            key: "export",
            title: t("sidebar.export"),
            icon: Download,
            onPress: () => {
              setMenu(false);
              if (sessionId) exportSession(sessionId, chat.session?.title ?? "");
            },
          },
          {
            key: "rename",
            title: t("chat.rename"),
            icon: Pencil,
            onPress: () => {
              setMenu(false);
              setRenaming(true);
            },
          },
          {
            key: "delete",
            title: t("common.delete"),
            icon: Trash2,
            danger: true,
            separatorBefore: true,
            onPress: deleteChat,
          },
        ]}
        width={252}
      />
      <SessionTitleDialog
        visible={renaming}
        title={chat.session?.title ?? ""}
        onClose={() => setRenaming(false)}
        onSave={async (title: string) => {
          await chat.updateSession({ title });
        }}
      />
      <Sheet
        visible={Boolean(editingQueue)}
        title={t("chat.editQueued")}
        onClose={() => setEditingQueue(null)}
        height={350}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 18 }}>
          <Field
            label={t("chat.message")}
            value={queueText}
            onChangeText={setQueueText}
            multiline
          />
          <Button
            busy={queueBusy}
            disabled={!queueText.trim()}
            onPress={() => {
              if (!editingQueue) return;
              const owner = actionEpoch.current;
              setQueueOperation(owner);
              void chat
                .updateQueued(editingQueue.run_id, queueText)
                .then(() => {
                  if (owner === actionEpoch.current) setEditingQueue(null);
                })
                .catch((reason) => {
                  if (owner === actionEpoch.current) setError(
                    errorForDisplay(reason, "error.save"),
                  );
                })
                .finally(() => {
                  if (owner === actionEpoch.current) setQueueOperation(null);
                });
            }}
          >
            {t("common.save")}</Button>
        </ScrollView>
      </Sheet>
      {handoffOpen && suggestedBot && sessionId && <BotHandoffSheet botId={suggestedBot} name={suggestionName} sessionId={sessionId}
        message={suggestedRequest} messages={chat.messages} onOpen={openHandoff} onClose={() => setHandoffOpen(false)} />}
    </View>
    </GestureDetector>
  );
}

// Use UIKit glass here: SwiftUI Button AX frames can retain the drawer offset after Settings returns.
function HeaderGlassAction({
  icon: Icon,
  label,
  color,
  onPress,
}: {
  icon: LucideIcon;
  label: string;
  color: string;
  onPress: () => void;
}) {
  const { radius } = useTokens();
  return (
    <GlassSurface interactive style={[styles.headerSingleAction, { borderRadius: radius.pill }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={styles.headerAction}
      >
        <Icon size={22} color={color} strokeWidth={1.8} />
      </Pressable>
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: "row", overflow: "hidden" },
  drawer: { position: "absolute", left: 0, top: 0, bottom: 0 },
  sidebar: { overflow: "hidden", borderRightWidth: StyleSheet.hairlineWidth },
  chatColumn: { flex: 1, minWidth: 0 },
  mainFrame: { flex: 1 },
  main: { flex: 1, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 10,
  },
  titleBlock: { flex: 1, minWidth: 0, justifyContent: "center" },
  breadcrumb: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", maxWidth: "100%" },
  breadcrumbText: { flexShrink: 1 },
  status: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 0 },
  headerSingleAction: { width: 44, height: 44 },
  headerActions: { flexDirection: "row", height: 44 },
  headerAction: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  home: { flex: 1 },
  bottomFill: { position: "absolute", left: 0, right: 0, bottom: 0 },
  computerPane: { borderLeftWidth: StyleSheet.hairlineWidth },
  computerOverlay: { position: "absolute", top: 0, right: 0, bottom: 0, zIndex: 10 },
  composerArea: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    paddingTop: 6,
  },
});
