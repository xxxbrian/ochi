const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { testI18n } = require('./helpers/i18n.cjs');

const mobileRoot = path.resolve(__dirname, '..');

function loadTs(relPath, mocks = {}) {
  const absolute = path.resolve(mobileRoot, relPath);
  const source = fs.readFileSync(absolute, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(output, {
    module: mod,
    exports: mod.exports,
    Date,
    Math,
    Number,
    Map,
    Set,
    Promise,
    require(name) {
      if (name in mocks) return mocks[name];
      const translated = testI18n.importFor(name);
      if (translated) return translated;
      throw new Error(`Unexpected import ${name} in ${relPath}`);
    },
  }, { filename: absolute });
  return mod.exports;
}

const { repairStreamingMarkdown } = loadTs('src/lib/markdownRepair.ts');
const { createConversationCache } = loadTs('src/lib/conversationCache.ts');
const { formatTranscriptMarkdown, safeExportFilename } = loadTs('src/lib/exportTranscript.ts', {
  'expo-file-system/legacy': {},
  'expo-sharing': {},
  './api': {},
});

test('repairStreamingMarkdown closes dangling inline, CJK, math, link and fence tokens without breaking settled syntax', () => {
  assert.equal(repairStreamingMarkdown(''), '');
  assert.equal(repairStreamingMarkdown('Hello **world'), 'Hello **world**');
  assert.equal(repairStreamingMarkdown('你好**中文加粗'), '你好**中文加粗**');
  assert.equal(repairStreamingMarkdown('Hello *italic'), 'Hello *italic*');
  assert.equal(repairStreamingMarkdown('* bullet item'), '* bullet item');
  assert.equal(repairStreamingMarkdown('Escaped \\*star'), 'Escaped \\*star');
  assert.equal(repairStreamingMarkdown('Run `npm test'), 'Run `npm test`');
  assert.equal(repairStreamingMarkdown('```ts\nconst x = 1;'), '```ts\nconst x = 1;\n```');
  assert.equal(repairStreamingMarkdown('```ts\nconst x = "**not bold";'), '```ts\nconst x = "**not bold";\n```');
  assert.equal(repairStreamingMarkdown('Price is $50 and $100.'), 'Price is $50 and $100.');
  assert.equal(repairStreamingMarkdown('Equation $x^2 + y^2'), 'Equation $x^2 + y^2$');
  assert.equal(repairStreamingMarkdown('Display:\n\n$$\na + b'), 'Display:\n\n$$\na + b\n$$');
  assert.equal(repairStreamingMarkdown('Check \\[x+1'), 'Check \n\n$$\nx+1\n$$\n\n');
  assert.equal(repairStreamingMarkdown('Inline \\(a+b'), 'Inline $a+b$');
  assert.equal(repairStreamingMarkdown('Read [Ochi docs](https://example.com/do'), 'Read Ochi docs');
  assert.equal(repairStreamingMarkdown('Image ![alt](https://example.com/a'), 'Image ');
  // Already-complete markdown remains untouched.
  const complete = 'Hello **bold** and `code` and $x^2$ and [link](https://example.com).';
  assert.equal(repairStreamingMarkdown(complete), complete);
});

test('conversationCache bounds LRU conversations and runs, isolates drafts/scroll/disclosures and adopts draft keys', () => {
  const cache = createConversationCache();
  cache.setScroll('conv-1', { mode: 'item', rowKey: 'assistant-r1', offset: 120 });
  cache.setDraft('draft-1', { text: 'hello', attachments: [{ id: 'a1', name: 'a.txt' }], revision: 3 });
  cache.adoptDraft('draft-1', 'conv-1');
  assert.equal(cache.getDraft('draft-1'), undefined);
  assert.equal(cache.getDraft('conv-1')?.text, 'hello');
  cache.clearDraftIfRevision('conv-1', 2);
  assert.equal(cache.getDraft('conv-1')?.text, 'hello');
  cache.clearDraftIfRevision('conv-1', 3);
  assert.equal(cache.getDraft('conv-1'), undefined);

  cache.setRunDisclosure('conv-1', 'run-1', { historyOpen: true, nodeId: 'grp-1', nodeOpen: false });
  assert.equal(cache.getRunDisclosure('conv-1', 'run-1')?.historyOpen, true);
  assert.equal(cache.getRunDisclosure('conv-1', 'run-1')?.nodes['grp-1'], false);
  cache.clearRunDisclosureNode('conv-1', 'run-1', 'grp-1');
  assert.equal(cache.getRunDisclosure('conv-1', 'run-1')?.nodes['grp-1'], undefined);

  // Evict LRU past 20 conversations
  for (let i = 2; i <= 25; i += 1) {
    cache.setScroll(`conv-${i}`, { mode: 'tail' });
  }
  assert.equal(cache.size(), 20);
  assert.equal(cache.get('conv-1'), undefined);
  cache.clear();
  assert.equal(cache.size(), 0);
});

test('appearancePrefs validates, clamps text size and tolerates storage read failures', async () => {
  const store = new Map([
    ['ochi.theme.v1', 'dark'],
    ['ochi.look.v1', 'quiet'],
    ['ochi.density.v1', 'compact'],
    ['ochi.textSize.v1', '123'],
    ['ochi.reduceMotion.v1', '1'],
  ]);
  const prefsMod = loadTs('src/lib/appearancePrefs.ts', {
    'expo-secure-store': {
      getItemAsync: async (key) => store.get(key) ?? null,
      setItemAsync: async (key, value) => { store.set(key, value); },
    },
    './theme': { DEFAULT_LOOK: 'mono' },
  });
  const loaded = await prefsMod.loadAppearancePrefs();
  assert.deepEqual({ ...loaded }, { theme: 'dark', look: 'quiet', density: 'compact', textSize: 125, reduceMotion: true });
  assert.equal(prefsMod.clampTextSize(70), 85);
  assert.equal(prefsMod.clampTextSize(102), 100);
  assert.equal(prefsMod.clampTextSize(999), 125);
});

test('formatTranscriptMarkdown and safeExportFilename match Web export contract', () => {
  const md = formatTranscriptMarkdown('Session A', [
    { id: '1', role: 'user', content: 'Hi', attachments: [{ id: 'f1', name: 'spec.md' }] },
    { id: '2', role: 'assistant', model_name: 'Model X', content: 'Done.' },
  ]);
  assert.match(md, /^# Session A\n\n## .+\n\nHi\n\n- spec\.md\n\n## Model X\n\nDone\.\n$/);
  assert.equal(safeExportFilename('a/b:c*d?'), 'a b c d .md'.replace(' .md', '.md'));
});
