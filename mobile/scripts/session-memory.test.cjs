const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { create, act } = require("react-test-renderer");
const { createLoader } = require("../../shared/conversation/test-loader.cjs");
const { testI18n } = require("./helpers/i18n.cjs");
const viewer = require("./helpers/viewer.cjs");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const root = path.resolve(__dirname, "../..");
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const primitive = new Proxy({}, { get: (_target, key) => key });

function fixture(screen = "ChatScreen") {
  const calls = { creates: [], sends: [], preferences: [], params: [], speech: [], routes: [] };
  let focused = true;
  const model = { id: "model", default_effort: "high" };
  const app = {
    user: { id: "account" }, dark: false, colors: {}, models: [model], preferredModel: model,
    preferences: { memory_enabled: true }, invalidateLists() {}, refreshPreferences: async () => {},
    selectPreferredModel: async () => {},
  };
  const chat = {
    session: null, loading: false, posting: false, pending: [], messages: [], botRuns: [],
    instructions: { items: [], canSend: false }, updateSession: async () => {},
    createAndSend: async (text, options) => {
      calls.creates.push({ text, options });
      const session = { id: "created", memory_enabled: options.memory_enabled, model_id: "model", effort: "high" };
      chat.session = session;
      return { session };
    },
    send: async (text, options) => calls.sends.push({ text, options }),
  };
  const navigation = { setParams: (value) => calls.params.push(value) };
  class Value { interpolate() { return 0; } }
  const native = {
    ...primitive,
    ...Object.fromEntries(["View", "Pressable", "ScrollView", "FlatList", "ActivityIndicator"].map((key) => [key, key])),
    Platform: { OS: "android" }, StyleSheet: { create: (value) => value, hairlineWidth: 0.5 },
    useWindowDimensions: () => ({ width: 393, height: 852 }),
    Animated: { Value, View: "AnimatedView", timing: () => ({ start() {}, stop() {} }) },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    BackHandler: { addEventListener: () => ({ remove() {} }) }, Keyboard: { dismiss() {} },
  };
  const api = {
    updatePreferences: async (value) => calls.preferences.push(value),
    project: async () => ({ id: "project", name: "Project" }), sessionsPage: async () => ({ items: [] }),
    createSession: async (...args) => { calls.creates.push(args); return { id: "created", memory_enabled: args[4] }; },
    startRun: async (...args) => calls.sends.push(args),
  };
  const load = createLoader(require("typescript"), require, {
    "react-native": native, "lucide-react-native": primitive,
    "expo-router": { router: { push() {}, replace: (route) => calls.routes.push(route) }, useNavigation: () => navigation, useIsFocused: () => focused },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    "react-native-keyboard-controller": {
      KeyboardAwareScrollView: "KeyboardAwareScrollView", KeyboardAvoidingView: "KeyboardAvoidingView",
      useKeyboardState: (selector) => selector({ isVisible: true }),
      useKeyboardContext: () => ({ reanimated: { height: { value: 0 } } }),
    },
    "react-native-reanimated": { ...viewer.reanimatedStub, interpolate: () => 0, interpolateColor: (_v, _i, out) => out[0] },
    "react-native-gesture-handler": { GestureDetector: ({ children }) => children, Gesture: { Pan: () => new Proxy({}, { get: (_t, key, self) => () => self }) } },
    [path.join(root, "mobile/src/lib/exportTranscript.ts")]: { exportTranscript: async () => {} },
    [path.join(root, "mobile/src/components/EmptyChat.tsx")]: { EmptyChat: "EmptyChat" },
    [path.join(root, "mobile/src/components/ComputerEmbed.tsx")]: { ComputerEmbed: "ComputerEmbed" },
    [path.join(root, "mobile/src/lib/i18n.ts")]: testI18n.native,
    [path.join(root, "mobile/src/lib/errors.ts")]: { errorForDisplay: (value) => value, localizedError: (value) => new Error(value) },
    [path.join(root, "mobile/src/lib/haptics.ts")]: viewer.viewerImports["../lib/haptics"],
    [path.join(root, "mobile/src/lib/reducedMotion.ts")]: { useReducedMotion: () => true },
    [path.join(root, "mobile/src/lib/sessionList.ts")]: { sessionActivity: () => null },
    [path.join(root, "mobile/src/ui/Primitives.tsx")]: viewer.primitivesStub(),
    [path.join(root, "mobile/src/lib/api.ts")]: { api, isActiveStatus: () => false, getAPIBaseURL: () => "https://example.invalid" },
    [path.join(root, "mobile/src/providers/AppProvider.tsx")]: { useApp: () => ({ ...viewer.appTheme(), ...app }), useTheme: () => viewer.appTheme(), useSessionList: () => ({ page: null, cache: { updateSession() {} } }) },
    [path.join(root, "mobile/src/hooks/useSessionChat.ts")]: { useSessionChat: () => chat },
    [path.join(root, "mobile/src/hooks/useChatSpeech.ts")]: {
      useChatSpeech: (...args) => { calls.speech.push(args); return { dictation: { enabled: args[3] } }; },
    },
    [path.join(root, "mobile/src/hooks/useDrawerNavigation.ts")]: { useDrawerNavigation: () => ({
      canHandleInput: () => true, canAct: () => true,
      pushDestination: (route) => { calls.routes.push(route); return true; },
    }) },
    [path.join(root, "mobile/src/ui/GlassSurface.tsx")]: {
      GlassSurface: "GlassSurface",
      BlurScene: ({ children, overlay }) => React.createElement(React.Fragment, {}, children, overlay),
    },
    ...Object.fromEntries(["AnchoredMenu", "Sheet", "MenuTrigger", "SessionTitleDialog"].map((name) => [
      path.join(root, `mobile/src/ui/${name}.tsx`), { [name]: name },
    ])),
    [path.join(root, "mobile/src/components/ScreenChrome.tsx")]: {
      ...primitive, AppText: "AppText", ActionIcon: "ActionIcon", ErrorNotice: "ErrorNotice", LoadingState: "LoadingState",
      PageHeader: "PageHeader", EmptyState: "EmptyState", Field: "Field", Button: "Button",
      screenStyles: {}, usePageContentStyle: () => ({}),
    },
    ...Object.fromEntries(["Composer", "RunInstructionStatus", "ChatMessages", "SessionDrawer"].map((name) => [
      path.join(root, `mobile/src/components/${name}.tsx`), { [name]: name },
    ])),
    [path.join(root, "mobile/src/components/SessionSearch.tsx")]: { SessionSearch: "SessionSearch", sessionDate: () => "" },
    [path.join(root, "mobile/src/bots/data.ts")]: { useBotDirectory: () => ({ all: [], bots: [], archived: [], groups: [], loaded: true, error: "", refresh: async () => {} }) },
    [path.join(root, "mobile/src/bots/chat/RunCards.tsx")]: { useRunCards: () => [] },
    [path.join(root, "mobile/src/bots/chat/Handoff.tsx")]: { ContextChip: "ContextChip", HandoffSuggestion: "HandoffSuggestion" },
    [path.join(root, "mobile/src/bots/chat/BotChatHeader.tsx")]: { BotEmptyChat: "BotEmptyChat", BotHeaderPill: "BotHeaderPill" },
    [path.join(root, "mobile/src/bots/settings/BotSettingsPanel.tsx")]: { BotSettingsPanel: "BotSettingsPanel" },
    [path.join(root, "mobile/src/components/BotHandoffSheet.tsx")]: { BotHandoffSheet: "BotHandoffSheet" },
  });
  const module = load(path.join(root, `mobile/src/screens/${screen === "ChatScreen" ? "ChatScreen" : "ProjectsScreen"}.tsx`));
  return { Screen: module[screen], app, chat, calls, api, setFocused(value) { focused = value; } };
}

test("native draft memory defaults on, resets for each new chat/project, and never writes account preferences", async () => {
  const f = fixture(); let tree;
  await act(async () => { tree = create(React.createElement(f.Screen)); await flush(); });
  const composer = () => tree.root.findByType("Composer").props;
  try {
    assert.equal(composer().memoryEnabled, true);
    await act(async () => composer().onMemory(false));
    assert.equal(composer().memoryEnabled, false);
    f.app.preferences.memory_enabled = false;
    await act(async () => tree.update(React.createElement(f.Screen)));
    assert.equal(composer().memoryEnabled, false);
    assert.equal(composer().memoryGloballyEnabled, false);
    await act(async () => tree.update(React.createElement(f.Screen, { projectId: "other" })));
    assert.equal(composer().memoryEnabled, true);
    await act(async () => tree.update(React.createElement(f.Screen)));
    assert.equal(composer().memoryEnabled, true);
    await act(async () => composer().onMemory(false));
    await act(async () => tree.root.findAllByType("Pressable").find((node) =>
      node.props.accessibilityLabel === testI18n.native.t("chat.new")).props.onPress());
    assert.equal(composer().memoryEnabled, true);
    assert.deepEqual(f.calls.preferences, []);
  } finally { await act(async () => tree.unmount()); }
});

test("native creation fixes the chosen memory state through adoption, editing and later sends", async () => {
  const f = fixture(); let tree;
  await act(async () => { tree = create(React.createElement(f.Screen)); await flush(); });
  const composer = () => tree.root.findByType("Composer").props;
  const submission = { text: "synthetic fixture", files: [], options: { model_id: "model", effort: "high" } };
  try {
    await act(async () => composer().onMemory(false));
    await act(async () => { await composer().onSubmit(submission); await flush(); });
    await act(async () => tree.update(React.createElement(f.Screen)));
    assert.equal(f.calls.creates[0].options.memory_enabled, false);
    assert.equal(f.calls.creates[0].options.computer_enabled, false);
    assert.equal(composer().memoryEnabled, false);
    assert.equal(composer().memoryFixed, true);
    await act(async () => tree.update(React.createElement(f.Screen, { sessionId: "created" })));
    await act(async () => composer().onMemory(true));
    assert.equal(composer().memoryEnabled, false);
    await act(async () => composer().onSubmit(submission));
    assert.ok(!Object.hasOwn(f.calls.sends[0].options, "memory_enabled"));
    assert.equal(f.calls.creates.length, 1);
    assert.deepEqual(f.calls.preferences, []);
    f.chat.session = null;
    await act(async () => tree.update(React.createElement(f.Screen)));
    assert.equal(composer().memoryEnabled, true);
    assert.equal(composer().memoryFixed, false);
  } finally { await act(async () => tree.unmount()); }
});

test("ordinary chat links leave the Bot route", async () => {
  const f = fixture();
  let tree;
  const bot = { id: "bot", name: "Mailroom", session_id: "bot-thread" };
  await act(async () => { tree = create(React.createElement(f.Screen, { bot, sessionId: bot.session_id })); await flush(); });
  const button = (label) => tree.root.findAllByType("Pressable").find((node) =>
    node.props.accessibilityLabel === testI18n.native.t(label));
  try {
    await act(async () => button("chat.openSidebar").props.onPress());
    await act(async () => tree.root.findByType("SessionDrawer").props.onSelectSession("ordinary"));
    // The Bot header has no new-chat action; the sidebar's New chat leaves the Bot route.
    await act(async () => button("chat.openSidebar").props.onPress());
    await act(async () => tree.root.findByType("SessionDrawer").props.onNewChat());
    assert.deepEqual(f.calls.routes, ["/c/ordinary", "/c/new"]);
    assert.deepEqual(f.calls.params, []);
  } finally { await act(async () => tree.unmount()); }
});

test("native project entry sends its own draft choice as argument five and starts the next draft on", async () => {
  const f = fixture("ProjectScreen"); let tree;
  await act(async () => { tree = create(React.createElement(f.Screen, { projectId: "project" })); await flush(); });
  const composer = () => tree.root.findByType("FlatList").props.ListHeaderComponent.props.children.find((node) => node?.type === "Composer").props;
  try {
    assert.equal(composer().memoryEnabled, true);
    await act(async () => composer().onMemory(false));
    await act(async () => composer().onSubmit({ text: "fixture", options: { model_id: "model" }, files: [] }));
    assert.deepEqual(f.calls.creates, [["model", "high", "project", true, false]]);
    assert.equal(composer().memoryEnabled, true);
    assert.ok(!Object.hasOwn(f.calls.sends[0][2], "memory_enabled"));
    assert.deepEqual(f.calls.preferences, []);
  } finally { await act(async () => tree.unmount()); }
});

test("native project entry connects dictation to the focused project draft and account", async () => {
  const f = fixture("ProjectScreen");
  let tree;
  await act(async () => { tree = create(React.createElement(f.Screen, { projectId: "project" })); await flush(); });
  const composer = () => tree.root.findByType("FlatList").props.ListHeaderComponent.props.children.find((node) => node?.type === "Composer").props;
  try {
    assert.equal(composer().dictation.enabled, true);
    assert.deepEqual(f.calls.speech.at(-1), ['["https://example.invalid","account"]', "", "project-project", true]);
    f.setFocused(false);
    await act(async () => tree.update(React.createElement(f.Screen, { projectId: "project" })));
    assert.equal(composer().dictation.enabled, false);
    f.setFocused(true);
    await act(async () => { tree.update(React.createElement(f.Screen, { projectId: "other" })); await flush(); });
    assert.equal(composer().dictation.enabled, true);
    assert.deepEqual(f.calls.speech.at(-1), ['["https://example.invalid","account"]', "", "project-other", true]);
  } finally { await act(async () => tree.unmount()); }
});
