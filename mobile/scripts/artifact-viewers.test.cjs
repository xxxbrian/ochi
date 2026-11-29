const { testI18n } = require('./helpers/i18n.cjs');
const viewer = require('./helpers/viewer.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Static render: function components are expanded with fresh hook slots so layout and content can be asserted
// without a native runtime. Gestures, native measurement and animation need the device checks in docs/development.md.
let hooks = { slots: [], cursor: 0 };
const withHooks = (fn) => {
  const saved = hooks;
  hooks = { slots: [], cursor: 0 };
  try { return fn(); } finally { hooks = saved; }
};
const slot = (create) => { const index = hooks.cursor++; return hooks.slots[index] ??= create(); };
const react = {
  memo: (component) => component,
  useRef: (initial) => slot(() => ({ current: initial })),
  useState: (initial) => { const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial })); return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }]; },
  useMemo: (create) => slot(() => create()),
  useEffect() { hooks.cursor++; },
};
const jsx = (type, props, key) => ({ type, key, props: props ?? {} });
const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object' || !('type' in node)) return node;
  if (typeof node.type === 'function') return expand(withHooks(() => node.type(node.props)));
  return { ...node, props: { ...node.props, children: expand(node.props.children) } };
};
const walk = (node) => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' && 'type' in node ? [node, ...walk(node.props.children)] : [];
const plain = (node) => Array.isArray(node) ? node.map(plain).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : node?.props ? plain(node.props.children) : '';
const text = plain;
const plainJSON = (value) => JSON.parse(JSON.stringify(value));
const flatten = (style) => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style ?? {};

const motion = {
  default: { View: 'Animated.View' },
  useSharedValue: (initial) => slot(() => ({ value: initial })),
  useAnimatedStyle: (callback) => callback(),
  useReducedMotion: () => false,
  withDelay: (_delay, animation) => animation, withTiming: (target) => target, withRepeat: (animation) => animation, withSpring: (target) => target,
  cancelAnimation() {}, Easing: { bezier: () => 'bezier' },
};
const primitives = Object.fromEntries(['View', 'Text', 'Pressable', 'ScrollView', 'FlatList', 'Modal'].map((name) => [name, name]));
const reactNative = { ...primitives, StyleSheet: { create: (value) => value, absoluteFill: { position: 'absolute' }, hairlineWidth: 0.5 }, useWindowDimensions: () => ({ width: 393, height: 852, fontScale: 1 }), Keyboard: { dismiss() {} }, Linking: {}, Platform: { OS: 'ios' } };

function load(file, extra, tail = '') {
  const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  const imports = { ...viewer.viewerImports, react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-native': reactNative, 'react-native-reanimated': motion, 'lucide-react-native': new Proxy({}, { get: (_target, key) => key }), ...extra };
  vm.runInNewContext(output + tail, {
    module, exports: module.exports, URL, Date, Intl, Math, Map, Set, Number, String, Array, Object, JSON, Error,
    require(name) {
      const translated = testI18n.importFor(name); if (translated) return translated;
      if (name in imports) return imports[name];
      throw new Error(`Unexpected import ${name}`);
    },
  });
  return module.exports;
}

const image = (id, patch = {}) => ({ id, name: `${id}.png`, mime_type: 'image/png', size: 2048, url: `/files/${id}`, created_at: '2020-01-01T00:00:00Z', ...patch });
const pdf = (id, version, patch = {}) => ({ id, name: 'report.pdf', mime_type: 'application/pdf', size: 1024, url: `/files/${id}`, created_at: `2020-01-0${version}T00:00:00Z`, version, source_path: '/work/report.pdf', ...patch });

function artifacts() {
  const module = load('src/components/Artifacts.tsx', {
    '../lib/api': { imageSource: (file) => [{ uri: file.url }] },
    '../providers/AppProvider': { useTheme: () => viewer.appTheme() },
    './ScreenChrome': { ActionIcon: 'ActionIcon' },
    './ImageViewer': { ImageViewer: 'ImageViewer', measureImageOrigin() {} },
    './DocumentViewer': { DocumentViewer: 'DocumentViewer' },
    './ZoomImage': { Skeleton: 'Skeleton' },
    './artifactFiles': { fileType: (file) => (file.mime_type.startsWith('image/') ? 'image' : 'binary'), fileSize: () => '' },
  });
  return (props) => expand(module.ArtifactCards(props));
}

test('message photo grid shows one to four tiles and counts the rest on the fourth', () => {
  const render = artifacts();
  const tiles = (tree) => walk(tree).filter((node) => node.type === 'Pressable' && node.props.accessibilityRole === 'imagebutton');
  for (const count of [1, 2, 3, 4]) assert.equal(tiles(render({ files: Array.from({ length: count }, (_, index) => image(`i${index}`)) })).length, count);
  const crowded = render({ files: Array.from({ length: 7 }, (_, index) => image(`i${index}`)) });
  assert.equal(tiles(crowded).length, 4);
  assert.match(text(crowded), /\+3/);
});

test('a single wide image keeps its aspect ratio inside the capped bounds', () => {
  const render = artifacts();
  const wide = render({ files: [image('wide', { generation: { width: 4000, height: 1000 } })] });
  const grid = walk(wide).map((node) => flatten(node.props.style)).find((style) => style.maxWidth === 360);
  assert.equal(grid.aspectRatio, 1.6);
  const tall = render({ files: [image('tall', { generation: { width: 1000, height: 4000 } })] });
  assert.equal(walk(tall).map((node) => flatten(node.props.style)).find((style) => style.maxWidth === 360).aspectRatio, 0.75);
});

test('saved versions of one file collapse to the latest card that shows its version', () => {
  const render = artifacts();
  const tree = render({ files: [pdf('old', 1), pdf('new', 2), { ...pdf('other', 1), name: 'notes.pdf', source_path: '/work/notes.pdf' }] });
  const cards = walk(tree).filter((node) => node.type === 'Pressable' && node.props.accessibilityRole === 'button');
  assert.equal(cards.length, 2);
  assert.match(text(cards[0]), /report\.pdf/);
  assert.match(text(cards[0]), /PDF · 1\.0 KB · v2/);
  assert.doesNotMatch(text(cards[1]), /· v\d/);
});

function documents() {
  const module = load('src/components/DocumentViewer.tsx', {
    'expo-file-system/legacy': {}, 'expo-status-bar': { StatusBar: 'StatusBar' }, 'react-native-pdf': { default: 'Pdf', __esModule: true },
    'react-native-safe-area-context': { SafeAreaProvider: 'SafeAreaProvider', SafeAreaView: 'SafeAreaView' }, 'react-native-webview': { WebView: 'WebView' },
    '../lib/api': { getAPIBaseURL: () => 'https://api.example', fileURL: () => 'https://api.example/file' },
    '../providers/AppProvider': { useApp: () => ({ user: { id: 'u' } }), useTheme: () => viewer.appTheme() },
    '../ui/AnchoredMenu': { AnchoredMenu: 'AnchoredMenu' }, '../ui/IconButton': { IconButton: 'IconButton' }, '../ui/overlayGeometry': { modalOrientations: ['portrait'] },
    './ScreenChrome': { AppText: 'AppText', Button: 'Button', ErrorNotice: 'ErrorNotice' }, './Markdown': { Markdown: 'Markdown' }, './ZoomImage': { Skeleton: 'Skeleton' },
    './artifactFiles': { fileType: () => 'code', downloadArtifact: async () => ({}) },
  }, '\nexports.CodeView = CodeView; exports.CsvTable = CsvTable;');
  return { ...module, theme: viewer.appTheme().resolvedTheme };
}

test('code viewer numbers lines, colours syntax from tokens and reports clipped sources', () => {
  const { CodeView, theme } = documents();
  const small = expand(CodeView({ source: 'const x = 1;\nreturn x;', name: 'a.ts', wrap: false, theme }));
  const list = walk(small).find((node) => node.type === 'FlatList');
  assert.equal(list.props.data.length, 2);
  const rows = expand(list.props.data.map((item, index) => list.props.renderItem({ item, index })));
  assert.match(text(rows), /1const x = 1;2return x;/);
  const keyword = walk(rows).find((node) => node.type === 'Text' && node.props.children === 'const');
  assert.equal(flatten(keyword.props.style).color, theme.colors.syntax.keyword);
  const huge = expand(CodeView({ source: Array.from({ length: 6000 }, (_, index) => `line ${index}`).join('\n'), name: 'a.txt', wrap: true, theme }));
  assert.equal(walk(huge).find((node) => node.type === 'FlatList').props.data.length, 5000);
  assert.match(text(huge), /5,000/);
  assert.equal(walk(small).some((node) => node.type === 'ScrollView' && node.props.horizontal), true);
  assert.equal(walk(expand(CodeView({ source: 'a', name: 'a.txt', wrap: true, theme }))).some((node) => node.type === 'ScrollView' && node.props.horizontal), false);
});

test('CSV table right-aligns numeric columns, exposes sortable headers and clips very long tables', () => {
  const { CsvTable, theme } = documents();
  const tree = expand(CsvTable({ source: 'name,qty\nb,10\na,2', delimiter: ',', theme }));
  const list = walk(tree).find((node) => node.type === 'FlatList');
  assert.deepEqual(plainJSON(list.props.data), [['b', '10'], ['a', '2']]);
  assert.deepEqual(plainJSON(list.props.stickyHeaderIndices), [0]);
  const header = expand(list.props.ListHeaderComponent);
  const buttons = walk(header).filter((node) => node.type === 'Pressable');
  assert.equal(buttons.length, 2);
  assert.ok(buttons.every((node) => node.props.accessibilityRole === 'button'));
  const row = expand(list.props.renderItem({ item: ['b', '10'], index: 0 }));
  const cells = walk(row).filter((node) => node.type === 'Text');
  assert.equal(flatten(cells[0].props.style).textAlign, 'left');
  assert.equal(flatten(cells[1].props.style).textAlign, 'right');
  const big = expand(CsvTable({ source: `a\n${Array.from({ length: 6001 }, (_, index) => index).join('\n')}`, delimiter: ',', theme }));
  assert.equal(walk(big).find((node) => node.type === 'FlatList').props.data.length, 5000);
  assert.match(text(big), /5,000/);
  const wideRow = Array.from({ length: 1000 }, (_, index) => `c${index}`).join(',');
  const wide = expand(CsvTable({ source: `${wideRow}\n${wideRow}\n${wideRow}`, delimiter: ',', theme }));
  const wideHeader = expand(walk(wide).find((node) => node.type === 'FlatList').props.ListHeaderComponent);
  assert.equal(walk(wideHeader).filter((node) => node.type === 'Pressable').length, 64);
  assert.ok(text(wide).length > 0);
});

test('viewer sources read colours, radii and motion from tokens, never literals or banned primitives', () => {
  for (const name of ['Artifacts', 'ImageViewer', 'ZoomImage', 'DocumentViewer']) {
    const source = fs.readFileSync(path.resolve(__dirname, `../src/components/${name}.tsx`), 'utf8');
    assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/, `${name} has a hex colour`);
    assert.doesNotMatch(source, /borderRadius:\s*\d/, `${name} has a literal radius`);
    assert.doesNotMatch(source, /(?<!render)ActivityIndicator|PanResponder|LayoutAnimation|from "react-native"[^;]*\bAnimated\b/, `${name} uses a banned primitive`);
    assert.doesNotMatch(source, /useReducedMotion[^;]*from "react-native-reanimated"/, `${name} must use the shared reduced-motion owner`);
  }
});
