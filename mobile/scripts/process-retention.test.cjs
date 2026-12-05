const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const React = require('react');
const { create, act } = require('react-test-renderer');
const { createLoader } = require('../../shared/conversation/test-loader.cjs');
const { testI18n } = require('./helpers/i18n.cjs');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = clearTimeout;
const root = path.resolve(__dirname, '../..');
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
function deferred() { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { promise, resolve }; }
const text = (id, value, phase = 'final') => ({ id, seq: 1, kind: 'text', source_id: id, round_id: 'round', state: 'completed', text: value, phase });
const reason = { id: 'reason', seq: 2, kind: 'reasoning', source_id: 'reason', round_id: 'round', state: 'completed', text: 'Private reasoning' };
const tool = (id, outcome = 'success') => ({ id, seq: 3, kind: 'tool', source_id: id, round_id: 'round', state: 'completed', step: { id, name: 'browser_goto', status: 'completed', outcome, arguments: { url: 'https://example.invalid' }, output: 'Tool output' } });
const snapshot = (items = [], status = 'running', seq = 1) => ({ run_id: 'R', session_id: 'S', seq, items: items.map((value, index) => ({ ...value, seq: index })), status, created_at: '', updated_at: '' });
const message = (content, status = 'completed') => ({ id: 'canonical', run_id: 'R', role: 'assistant', content, run_status: status, has_process: true, created_at: '' });
const flatten = (style) => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style || {};
const visible = (node) => { for (let n = node; n; n = n.parent) if (flatten(n.props.style).display === 'none') return false; return true; };
function setup(run = async () => { throw new Error('unexpected run load'); }) {
  const calls = { copy: [], end: 0, scroll: [], mounts: [] };
  const api = { api: { run }, isActiveStatus: (value) => ['running', 'waiting_user', 'waiting_resource', 'cancelling'].includes(value), userFacingRunError: () => 'Localized incomplete', imageSource: () => ({ uri: 'fixture' }) };
  const FlashList = React.forwardRef(function List(props, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToEnd() { calls.end++; }, scrollToOffset(value) { calls.scroll.push(value); } }), []);
    return React.createElement('FlashList', props, props.data.map((item, index) => React.createElement(React.Fragment, { key: props.keyExtractor(item) }, props.renderItem({ item, index, target: 'Cell' }))));
  });
  const host = (type) => (props) => { React.useEffect(() => { if (type === 'MarkdownBlock') calls.mounts.push(props.content); }, []); return React.createElement(type, props, props.children); };
  const colors = new Proxy({}, { get: () => '#777' });
  const passthrough = ({ children }) => React.createElement(React.Fragment, null, children);
  const viewer = require('./helpers/viewer.cjs');
  const resolvedTokens = () => viewer.theme.resolveTheme({ dark: false });
  const load = createLoader(require('typescript'), require, {
    'react-native': { ...Object.fromEntries(['View', 'Pressable', 'ScrollView', 'ActivityIndicator', 'TextInput', 'Image'].map((name) => [name, name])),
      StyleSheet: { create: (value) => value, hairlineWidth: 0.5, absoluteFill: {} }, LayoutAnimation: { configureNext() {} }, Platform: { OS: 'ios' },
      useWindowDimensions: () => ({ width: 402, height: 874, fontScale: 1 }), Share: { share: async () => {} }, Linking: { openURL: async () => {} } },
    'react-native-reanimated': viewer.reanimatedStub,
    'lucide-react-native': new Proxy({}, { get: (_, name) => host(String(name)) }),
    '@shopify/flash-list': { FlashList }, 'expo-clipboard': { setStringAsync: async (value) => calls.copy.push(value) },
    [path.join(root, 'mobile/src/lib/api.ts')]: api,
    [path.join(root, 'mobile/src/lib/i18n.ts')]: testI18n.native,
    [path.join(root, 'shared/i18n/process.ts')]: testI18n.load('../shared/i18n/process.ts'),
    [path.join(root, 'mobile/src/lib/errors.ts')]: testI18n.load('src/lib/errors.ts'),
    [path.join(root, 'mobile/src/lib/haptics.ts')]: viewer.viewerImports['../lib/haptics'],
    [path.join(root, 'mobile/src/lib/reducedMotion.ts')]: { useReducedMotion: () => true },
    [path.join(root, 'mobile/src/providers/AppProvider.tsx')]: { useTheme: () => ({ colors, fonts: { mono: 'monospace' }, resolvedTheme: resolvedTokens() }) },
    [path.join(root, 'mobile/src/components/ScreenChrome.tsx')]: { AppText: host('AppText'), ActionIcon: host('ActionIcon'), Button: host('Button'), ErrorNotice: host('ErrorNotice') },
    [path.join(root, 'mobile/src/components/Markdown.tsx')]: { Markdown: host('Markdown') },
    [path.join(root, 'mobile/src/components/ArtifactMarkdown.tsx')]: { ArtifactMarkdown: host('MarkdownBlock') },
    [path.join(root, 'mobile/src/components/Artifacts.tsx')]: { ArtifactCards: host('ArtifactCards') },
    [path.join(root, 'mobile/src/components/ProcessElapsed.tsx')]: { ProcessElapsed: () => null },
    [path.join(root, 'mobile/src/ui/LongPressMenu.tsx')]: { LongPressMenu: host('LongPressMenu') },
    [path.join(root, 'mobile/src/ui/Primitives.tsx')]: { ...viewer.primitivesStub(), ErrorBanner: host('ErrorBanner'), SkelRows: host('SkelRows'), LoadingDots: host('LoadingDots') },
    [path.join(root, 'mobile/src/components/ProcessBars.tsx')]: { ProcessBars: () => null, Disclosure: () => null, Pop: passthrough, Appear: passthrough, RollingLabel: passthrough },
    [path.join(root, 'mobile/src/components/ProcessToolTile.tsx')]: { ProcessToolTile: () => null, RowWash: () => null, FamilyChip: () => null },
    [path.join(root, 'mobile/src/components/ProcessToolBodies.tsx')]: { ToolBody: host('ToolBody') },
    [path.join(root, 'mobile/src/bots/BotAvatar.tsx')]: { BotAvatar: host('BotAvatar'), GroupAvatar: host('GroupAvatar'), botColors: () => ({ body: '#777', bubble: '#777', onBubble: '#fff', eye: '#fff' }) },
  });
  return { ...load(path.join(root, 'mobile/src/components/Activity.tsx')), ...load(path.join(root, 'mobile/src/components/ChatMessages.tsx')), calls };
}
async function mount(type, props) {
  let tree; await act(async () => { tree = create(React.createElement(type, props), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {} }) }); await flush(); });
  return tree;
}
const chatProps = (patch = {}) => ({ messages: [], run: null, hasOlder: false, loadingOlder: false, loadOlder: async () => {}, refreshing: false, onRefresh() {}, resume: async () => {}, onRetry: async () => {}, onEdit() {}, ...patch });
const bodies = (tree) => tree.root.findAllByType('MarkdownBlock').filter(visible);

test('native group run summaries can label active work before transcript details arrive', () => {
  const { runLabel } = setup();
  assert.equal(runLabel({ status: 'running' }), testI18n.native.t('status.working'));
  assert.equal(runLabel({ status: 'waiting_user', waiting_input: { kind: 'computer_permission' } }), testI18n.native.t('status.waitingPermission'));
});

test('native real React keeps both final slots once through completion, persistence and the next turn', async () => {
  const { ChatMessages, calls } = setup();
  const live = snapshot([text('intro', 'Checking', 'commentary'), reason, text('a', 'Part A'), text('b', 'Part B')]);
  const tree = await mount(ChatMessages, chatProps({ run: live }));
  try {
    const first = bodies(tree).find((node) => node.props.content === 'Part A');
    const completed = { ...live, status: 'completed', seq: 2 };
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ run: completed }))));
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Part A', 'Part B']);
    assert.equal(calls.mounts.filter((value) => value === 'Part A').length, 1);
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ messages: [message('Part A\n\nPart B')], run: { ...snapshot(), run_id: 'NEXT' } }))));
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Part A', 'Part B']);
    assert.equal(calls.mounts.filter((value) => value === 'Part A').length, 1);
  } finally { await act(async () => tree.unmount()); }
});

test('native persisted terminal text stays readable while shared resource recovers a missed terminal event', async () => {
  const response = deferred(); let reads = 0;
  const { ChatMessages } = setup(() => { reads++; return response.promise; });
  const live = snapshot([text('partial', 'Partial candidate', 'pending'), reason], 'waiting_user');
  live.waiting_input = { question: 'Continue?' };
  const tree = await mount(ChatMessages, chatProps({ run: live }));
  try {
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ messages: [message('Complete public history', 'interrupted')], run: live }))));
    assert.equal(reads, 1); assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Complete public history']);
    assert.equal(tree.root.findAllByType('TextInput').length, 0);
    await act(async () => { response.resolve(snapshot([text('finished', 'Complete public history', 'commentary'), reason], 'interrupted', 3)); await flush(); });
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Complete public history']);
  } finally { await act(async () => tree.unmount()); }
});

test('native cold history fetches process only on disclosure and preserves all public output during loading', async () => {
  const response = deferred(); let reads = 0;
  const { ChatMessages } = setup(() => { reads++; return response.promise; });
  const tree = await mount(ChatMessages, chatProps({ messages: [message('Saved answer')] }));
  try {
    assert.equal(reads, 0); assert.equal(bodies(tree)[0].props.content, 'Saved answer');
    const disclosure = tree.root.findAllByType('Pressable').find((node) => node.props.onPress && !node.props.accessibilityLabel);
    await act(async () => disclosure.props.onPress()); assert.equal(reads, 1);
    assert.equal(bodies(tree)[0].props.content, 'Saved answer');
    await act(async () => { response.resolve(snapshot([reason, text('final', 'Saved answer')], 'completed')); await flush(); });
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Saved answer']);
  } finally { await act(async () => tree.unmount()); }
});

test('native read-aloud uses history revision even when the recycled cell still has older run details', async () => {
  const { ChatMessages } = setup();
  const old = snapshot([text('old', 'Old detail')], 'completed');
  const started = [];
  const readAloud = { enabled: true, blocked: false, status: null, toggle: (...args) => started.push(args) };
  const tree = await mount(ChatMessages, chatProps({ messages: [message('Old detail')], run: old, readAloud }));
  try {
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({
      messages: [message('Revised public reply')], readAloud,
    }))));
    const control = tree.root.findAllByType('ActionIcon').find((node) => node.props.label === testI18n.native.t('speech.readAloud'));
    await act(async () => control.props.onPress());
    assert.deepEqual(started, [['assistant-R', 'Revised public reply']]);
  } finally { await act(async () => tree.unmount()); }
});

test('native needs-user tool remains a separate labelled row and is not counted as successful work', async () => {
  const { Activity } = setup();
  const tree = await mount(Activity, { snapshot: snapshot([tool('one'), tool('permission', 'needs_user'), tool('two')], 'waiting_user'), defaultExpanded: true, availableHeight: 200 });
  try {
    assert.ok(tree.root.findAllByType('AppText').some((node) => node.props.children === testI18n.native.t('process.needsUser')));
    const scrolls = tree.root.findAllByType('ScrollView'); assert.ok(scrolls.length > 0);
    assert.ok(scrolls.every((node) => flatten(node.props.style).maxHeight <= 200));
    assert.ok(scrolls.every((node) => node.props.keyboardShouldPersistTaps === 'always' && node.props.keyboardDismissMode === 'none'));
  } finally { await act(async () => tree.unmount()); }
});

test('native queue rows show real waiting information and paused/admitted calls never count as executed work', async () => {
  const { Activity } = setup();
  const queueItem = (status = 'waiting', stepStatus = 'running', resource = 'desktop') => ({
    ...tool('queue'), step: { id: 'queue', name: 'computer_queue', status: stepStatus,
      outcome: stepStatus === 'completed' ? 'not_executed' : undefined,
      output: JSON.stringify({ status, resource, executed: false, request_id: 'queue-fixture', active_wait_ms: 61_000, elapsed_ms: 241_000, waiting_ahead: 2 }) },
  });
  const waiting = { ...snapshot([tool('one'), queueItem()], 'waiting_resource'), resource: 'desktop:fixture' };
  const tree = await mount(Activity, { snapshot: waiting, defaultExpanded: true, availableHeight: 200 });
  const labels = () => tree.root.findAllByType('AppText').map((node) => node.props.children).filter((value) => typeof value === 'string');
  try {
    assert.ok(labels().some((value) => value === '前方 2 项 · 已等待 1 分 1 秒'));
    assert.ok(labels().includes('等待电脑'));
    const paused = queueItem('paused', 'completed');
    await act(async () => tree.update(React.createElement(Activity, { snapshot: snapshot([tool('one'), paused]), defaultExpanded: true, availableHeight: 200 })));
    assert.ok(labels().includes('已暂停等待电脑'));
    const acquired = { ...queueItem('acquired', 'completed'), id: 'admitted', step: { ...queueItem('acquired', 'completed').step, id: 'admitted' } };
    await act(async () => tree.update(React.createElement(Activity, { snapshot: snapshot([tool('one'), paused, acquired], 'completed'), defaultExpanded: true, availableHeight: 200 })));
    assert.ok(labels().includes('1 个工具调用'));
    assert.ok(labels().includes('电脑已就绪'));
    assert.ok(!labels().includes('3 个工具调用'));
    const projectWaiting = { ...snapshot([tool('one'), queueItem('waiting', 'running', 'project')], 'waiting_resource'), resource: 'project:fixture' };
    await act(async () => tree.update(React.createElement(Activity, { snapshot: projectWaiting, defaultExpanded: true, availableHeight: 200 })));
    assert.ok(labels().includes('等待工作空间'));
    assert.ok(!labels().includes('等待电脑'));
    await act(async () => tree.update(React.createElement(Activity, { snapshot: snapshot([queueItem('acquired', 'completed', 'project')]), defaultExpanded: true, availableHeight: 200 })));
    assert.ok(labels().includes('工作空间已就绪'));
  } finally { await act(async () => tree.unmount()); }
});

test('native explicit process reading delays completion fold, and view-answer releases the outer reading owner', async () => {
  const { Activity } = setup(); const reading = [];
  const live = snapshot([text('intro', 'Checking', 'commentary'), reason, text('final', 'Answer')]);
  const props = { snapshot: live, onReadingChange: (...value) => reading.push(value) };
  const tree = await mount(Activity, props);
  try {
    const disclosure = tree.root.findAllByType('Pressable').find((node) => node.props.accessibilityState?.expanded === false);
    await act(async () => disclosure.props.onPress());
    await act(async () => tree.update(React.createElement(Activity, { ...props, snapshot: { ...live, status: 'completed', seq: 2 } })));
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Checking', 'Answer']);
    const viewAnswer = tree.root.findAllByType('Pressable').find((node) => node.props.accessibilityLabel === testI18n.native.t('process.viewAnswer'));
    assert.ok(viewAnswer); await act(async () => viewAnswer.props.onPress());
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Answer']);
    assert.equal(reading.at(-1)[0], false);
  } finally { await act(async () => tree.unmount()); }
});

test('native interrupted copy uses all public source bytes and never reasoning or tool results', async () => {
  const { ChatMessages, calls } = setup();
  const run = snapshot([text('a', 'First', 'commentary'), reason, tool('t'), text('b', 'Second', 'pending')], 'interrupted');
  const tree = await mount(ChatMessages, chatProps({ run }));
  try {
    const copy = tree.root.findAllByType('ActionIcon').find((node) => node.props.label === '复制回复');
    await act(async () => copy.props.onPress()); assert.deepEqual(calls.copy, ['First\n\nSecond']);
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['First', 'Second']);
  } finally { await act(async () => tree.unmount()); }
});

test('native Bot chats follow the administrator process policy: answer and status only when hidden', async () => {
  const { ChatMessages } = setup();
  const timelines = (tree) => tree.root.findAll((node) => node.type?.name === 'Activity').length;
  const presentation = (processVisible) => ({ kind: 'bot', self: { id: 'B', name: 'Alpha' }, bots: [], onOpenBot() {}, processVisible });
  const live = snapshot([reason, tool('one'), text('answer', 'Streaming answer', 'commentary')], 'running');
  const tree = await mount(ChatMessages, chatProps({ messages: [message('', 'running')], run: live, presentation: presentation(false) }));
  try {
    assert.equal(timelines(tree), 0, 'no step timeline, tool rows or reasoning');
    assert.equal(tree.root.findAll((node) => node.props.children === 'Private reasoning').length, 0);
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Streaming answer'], 'the public reply streams in its bubble');
    const waiting = snapshot([tool('one')], 'waiting_resource');
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ messages: [message('', 'waiting_resource')], run: { ...waiting, resource: 'desktop' }, presentation: presentation(false) }))));
    assert.ok(tree.root.findAllByType('AppText').some((node) => node.props.children === testI18n.native.t('process.waitComputer')), 'waiting keeps a status line');
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ messages: [message('Saved answer')], presentation: presentation(false) }))));
    assert.deepEqual(bodies(tree).map((node) => node.props.content), ['Saved answer']);
    assert.equal(tree.root.findAllByType('Pressable').some((node) => node.props.accessibilityState?.busy !== undefined), false, 'history offers no process disclosure');
    await act(async () => tree.update(React.createElement(ChatMessages, chatProps({ messages: [message('', 'running')], run: live, presentation: presentation(true) }))));
    assert.ok(timelines(tree) > 0, 'the timeline returns when the administrator shows processing steps');
  } finally { await act(async () => tree.unmount()); }
});
