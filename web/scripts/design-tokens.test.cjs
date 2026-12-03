const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const webDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(webDir, '..');
const generatorPath = path.join(__dirname, 'generate-design-tokens.mjs');
const checkedCssPath = path.join(webDir, 'src/design/tokens.css');
const checkedNativePath = path.join(repoDir, 'shared/design/tokens.native.json');
const checkedNativeDtsPath = path.join(repoDir, 'shared/design/tokens.native.d.ts');
const tokensJsonPath = path.join(webDir, 'src/design/tokens.json');

const SHADOW_LAYER_RE = /^-?\d+px -?\d+px \d+px -?\d+px rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d+)\)$/;

function assertValidShadow(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  for (const layer of value.split(/, (?=-?\d+px )/)) assert.match(layer, SHADOW_LAYER_RE, `${label} has invalid boxShadow layer: ${layer}`);
}

const COLOR_RE = /^(?:#[0-9a-f]{6}(?:[0-9a-f]{2})?|rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d+)\)|transparent)$/;

function assertValidColor(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  assert.match(value, COLOR_RE, `${label} has invalid color format: ${value}`);
}

function assertFiniteNumber(value, label) {
  assert.equal(typeof value, 'number', `${label} should be a number`);
  assert.ok(Number.isFinite(value), `${label} should be finite: ${value}`);
}

test('generate-design-tokens matches checked-in tokens.css, tokens.native.json and tokens.native.d.ts byte-for-byte', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ochi-tokens-'));
  const tmpCss = path.join(dir, 'tokens.css');
  const tmpNative = path.join(dir, 'tokens.native.json');
  const tmpDts = path.join(dir, 'tokens.native.d.ts');
  try {
    execFileSync(process.execPath, [generatorPath, '--out-css', tmpCss, '--out-native', tmpNative, '--out-native-dts', tmpDts], { cwd: webDir });
    const css = fs.readFileSync(tmpCss, 'utf8');
    const source = JSON.parse(fs.readFileSync(tokensJsonPath, 'utf8'));
    assert.equal(css, fs.readFileSync(checkedCssPath, 'utf8'));
    assert.equal(fs.readFileSync(tmpNative, 'utf8'), fs.readFileSync(checkedNativePath, 'utf8'));
    assert.equal(fs.readFileSync(tmpDts, 'utf8'), fs.readFileSync(checkedNativeDtsPath, 'utf8'));
    assert.match(css, new RegExp(`--tile-tint: ${Math.round(source.native.tileTint.light * 100)}%;`));
    assert.match(css, new RegExp(`:root\\[data-theme="dark"\\] \\{ --tile-tint: ${Math.round(source.native.tileTint.dark * 100)}%; \\}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokens.json has no static colour tables or unread fields', () => {
  const text = fs.readFileSync(tokensJsonPath, 'utf8');
  const source = JSON.parse(text);
  assert.doesNotMatch(text, /#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch)\(/i, 'colours derive from OKLCH inputs in the generator');
  assert.equal(source.radius, undefined);
  assert.equal(source.typography.size, undefined);
  for (const key of ['duration', 'ease', 'easeOut', 'easeInOut']) assert.equal(source.motion[key], undefined, `motion.${key}`);
  assert.equal(source.lab.ease.default, undefined);
  assert.equal(source.native.glass, undefined);
  assert.equal(source.looks.mono.native.glass, undefined);
  assert.equal(source.theme, undefined);
  assert.equal(source.looks.mono.theme, undefined);
  assert.equal(source.looks.mono.typography, undefined);
  assert.equal(source.looks.mono.radius, undefined);
});

test('tokens.native.json resolves every theme x look role with valid colors, radii, motion and flags', () => {
  const native = JSON.parse(fs.readFileSync(checkedNativePath, 'utf8'));
  assert.equal(native.defaultLook, 'mono');
  assert.deepEqual(native.themes, ['light', 'dark']);
  assert.deepEqual(native.looks, ['quiet', 'mono']);

  const requiredColorRoles = [
    'backdrop', 'canvas', 'sidebar', 'sidebarFill', 'sunken', 'raised', 'field',
    'hover', 'active', 'ink', 'ink2', 'muted', 'subtle', 'line', 'lineStrong', 'hl', 'scrim',
    'accent', 'accentInk', 'accentSoft', 'accentSoft2', 'accentLine', 'accentRing',
    'success', 'successSoft', 'warn', 'warnSoft', 'warnInk', 'warnLine',
    'danger', 'dangerInk', 'dangerSoft', 'dangerLine', 'codeBg', 'toastBg', 'toastInk',
    'userFill', 'userInk',
  ];
  const requiredTileFamilies = [
    'terminal', 'files', 'search', 'browser', 'computer', 'image', 'tool', 'ask',
    'reasoning', 'group', 'generic', 'integration', 'plain', 'error', 'waiting', 'running',
  ];
  const requiredFileKinds = ['code', 'html', 'svg', 'markdown', 'pdf', 'csv', 'image', 'binary'];
  const requiredRadii = ['xs', 'sm', 'md', 'lg', 'xl', 'field', 'item', 'panel', 'dialog', 'composer', 'pill', 'bubble'];

  for (const theme of native.themes) {
    for (const look of native.looks) {
      const prefix = `${theme}.${look}`;
      const p = native.palettes[theme][look];
      assert.ok(p, `${prefix} palette missing`);

      for (const role of requiredColorRoles) assertValidColor(p.colors[role], `${prefix}.colors.${role}`);
      for (const k of ['keyword', 'string', 'number', 'comment', 'fn']) assertValidColor(p.colors.syntax[k], `${prefix}.colors.syntax.${k}`);
      for (const k of ['fill', 'border', 'lightVeil', 'androidDarkVeil']) assertValidColor(p.colors.glass[k], `${prefix}.colors.glass.${k}`);
      assertValidShadow(p.colors.glass.shadow, `${prefix}.colors.glass.shadow`);
      for (const role of ['hair', 'card', 'pop', 'modal', 'sheet', 'composer']) assertValidShadow(p.shadow[role], `${prefix}.shadow.${role}`);
      assert.equal(Object.keys(p.colors).some((role) => role.startsWith('tk')), false, `${prefix} exposes syntax colours only via colors.syntax`);
      assert.equal(p.tiles.running.border, 'transparent', `${prefix}.tiles.running is an accent wash without a ring`);

      for (const fam of requiredTileFamilies) {
        const tile = p.tiles[fam];
        assert.ok(tile, `${prefix}.tiles.${fam} missing`);
        assertValidColor(tile.fill, `${prefix}.tiles.${fam}.fill`);
        assertValidColor(tile.ink, `${prefix}.tiles.${fam}.ink`);
        assertValidColor(tile.border, `${prefix}.tiles.${fam}.border`);
      }

      for (const kind of requiredFileKinds) {
        const tile = p.fileTiles[kind];
        assert.ok(tile, `${prefix}.fileTiles.${kind} missing`);
        assertValidColor(tile.fill, `${prefix}.fileTiles.${kind}.fill`);
        assertValidColor(tile.ink, `${prefix}.fileTiles.${kind}.ink`);
        assertValidColor(tile.border, `${prefix}.fileTiles.${kind}.border`);
      }

      for (const key of requiredRadii) assertFiniteNumber(p.radius[key], `${prefix}.radius.${key}`);
      for (const key of ['row', 'rowLg', 'compact', 'normal', 'touch']) assertFiniteNumber(p.control[key], `${prefix}.control.${key}`);
      assert.equal(p.control.touch, 44, `${prefix}.control.touch must stay 44`);

      for (const key of ['ui', 'sm', 'xs', 'prose', 'proseLineHeight']) assertFiniteNumber(p.type[key], `${prefix}.type.${key}`);
      for (const key of ['normal', 'medium', 'heading', 'emphasis']) assertFiniteNumber(p.type.weights[key], `${prefix}.type.weights.${key}`);
      for (const key of ['ui', 'prose', 'mono', 'code']) assert.equal(typeof p.type.families[key], 'string', `${prefix}.type.families.${key}`);
      for (const key of ['fast', 'base', 'slow', 'slower']) assertFiniteNumber(p.motion[key], `${prefix}.motion.${key}`);
      assert.equal(p.motion.easeOut.length, 4);
      assert.equal(p.motion.easeInOut.length, 4);
      p.motion.easeOut.forEach((n, i) => assertFiniteNumber(n, `${prefix}.motion.easeOut[${i}]`));
      p.motion.easeInOut.forEach((n, i) => assertFiniteNumber(n, `${prefix}.motion.easeInOut[${i}]`));
      for (const s of ['press', 'menu', 'settle']) {
        assertFiniteNumber(p.motion.springs[s].stiffness, `${prefix}.motion.springs.${s}.stiffness`);
        assertFiniteNumber(p.motion.springs[s].damping, `${prefix}.motion.springs.${s}.damping`);
        assertFiniteNumber(p.motion.springs[s].mass, `${prefix}.motion.springs.${s}.mass`);
      }

      assertValidColor(p.userMessage.fill, `${prefix}.userMessage.fill`);
      assertValidColor(p.userMessage.ink, `${prefix}.userMessage.ink`);
      assertFiniteNumber(p.userMessage.radius, `${prefix}.userMessage.radius`);
      assertFiniteNumber(p.userMessage.tailRadius, `${prefix}.userMessage.tailRadius`);
    }
  }

  // Mono native voice & radius invariants.
  const darkMono = native.palettes.dark.mono;
  assert.equal(darkMono.colors.canvas, '#111111');
  assert.equal(darkMono.colors.accent, darkMono.colors.ink);
  assert.equal(darkMono.colors.accentInk, darkMono.colors.canvas);
  assert.equal(darkMono.colors.sidebarFill, darkMono.colors.canvas);
  assert.equal(darkMono.userMessage.fill, darkMono.colors.ink);
  assert.equal(darkMono.userMessage.ink, darkMono.colors.canvas);
  assert.equal(darkMono.type.uiFamily, 'mono');
  assert.equal(darkMono.type.proseFamily, 'sans');
  assert.equal(darkMono.type.families.ui, 'Geist Mono');
  assert.equal(darkMono.type.families.prose, 'Geist');
  assert.equal(darkMono.flags.tileTint, 0);
  assert.equal(darkMono.tiles.terminal.fill, darkMono.colors.hover);
  assert.equal(darkMono.tiles.terminal.ink, darkMono.colors.muted);
  assert.deepEqual(darkMono.radius, {
    xs: 2, sm: 3, md: 4, lg: 6, xl: 8,
    field: 4, item: 4, panel: 6, dialog: 10, composer: 8, pill: 999, bubble: 8,
  });

  // Glass derives from the neutral inputs: achromatic in Mono, cool like the canvas in Quiet.
  assert.equal(darkMono.colors.glass.fill, 'rgba(36, 36, 36, 0.91)');
  assert.equal(darkMono.colors.glass.androidDarkVeil, 'rgba(20, 20, 20, 0.9)');
  assert.equal(native.palettes.dark.quiet.colors.canvas, '#101114');
  assert.equal(native.palettes.dark.quiet.colors.glass.fill, 'rgba(34, 36, 39, 0.91)');
  assert.equal(native.palettes.dark.quiet.colors.glass.androidDarkVeil, 'rgba(19, 20, 23, 0.9)');
  // Native shadows mirror Web drop layers scaled by shadow-k (Mono 0.3), without the ring.
  assert.equal(darkMono.shadow.hair, '0px 1px 2px 0px rgba(0, 0, 0, 0.12)');
  assert.equal(native.palettes.dark.quiet.shadow.hair, '0px 1px 2px 0px rgba(0, 0, 0, 0.4)');

  // Quiet uses chromatic accent & tinted tiles.
  const lightQuiet = native.palettes.light.quiet;
  assert.notEqual(lightQuiet.colors.accent, lightQuiet.colors.ink);
  assert.notEqual(lightQuiet.tiles.terminal.fill, lightQuiet.colors.hover);
  assert.equal(lightQuiet.type.uiFamily, 'sans');
  assert.equal(lightQuiet.type.families.ui, 'Geist');
});

// WCAG ratio, kept independent of the generator's own implementation.
function contrast(a, b) {
  const luminance = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

// Rakazo's BOT_COLOR_LIST: the OKLCH inputs must resolve back to these bodies.
const BOT_BODIES = {
  white: '#ffffff', violet: '#a97efe', green: '#00c972', orange: '#ff781c', cyan: '#1cc3b0', blue: '#2a92fe',
  yellow: '#ffaf38', brown: '#a27952', red: '#ff3e51', magenta: '#ff5eb1', gray: '#94a3b8',
};

test('every theme x look carries the bot palette with readable bubbles', () => {
  const native = JSON.parse(fs.readFileSync(checkedNativePath, 'utf8'));
  for (const theme of native.themes) {
    for (const look of native.looks) {
      const prefix = `${theme}.${look}`;
      const p = native.palettes[theme][look];
      assert.deepEqual(Object.keys(p.bots), Object.keys(BOT_BODIES), `${prefix}.bots`);
      for (const [key, bot] of Object.entries(p.bots)) {
        assert.equal(bot.body, BOT_BODIES[key], `${prefix}.bots.${key}.body`);
        for (const role of ['bubble', 'onBubble', 'eye']) assertValidColor(bot[role], `${prefix}.bots.${key}.${role}`);
        assert.ok(contrast(bot.bubble, bot.onBubble) >= 3, `${prefix}.bots.${key} bubble text contrast`);
        assert.ok([p.colors.canvas, p.colors.ink].includes(bot.eye), `${prefix}.bots.${key}.eye is page ink or cut-out`);
      }
      assert.equal(p.bots.white.bubble, p.colors.userFill);
      assert.equal(p.bots.white.onBubble, p.colors.userInk);
      assert.equal(p.flags.botTint, look === 'quiet', `${prefix}.flags.botTint`);
      assert.equal(p.radius.bubble, look === 'quiet' ? 20 : 8, `${prefix}.radius.bubble`);
      assertValidColor(p.colors.bubbleInFill, `${prefix}.colors.bubbleInFill`);
      assert.equal(p.colors.bubbleInRing, look === 'quiet' ? 'transparent' : p.colors.line, `${prefix}.colors.bubbleInRing`);
      if (look === 'mono') {
        assert.equal(p.colors.bubbleInFill, p.colors.sunken);
        assert.equal(p.userMessage.fill, p.colors.ink, 'Mono user bubble stays ink');
        assert.equal(p.userMessage.ink, p.colors.canvas);
      }
    }
    // Pale bodies keep a dark eye in both themes; the rest are cut-outs in the page colour.
    const { bots, colors } = native.palettes[theme].quiet;
    const dark = theme === 'dark' ? colors.canvas : colors.ink;
    for (const key of ['white', 'green', 'cyan', 'yellow']) assert.equal(bots[key].eye, dark, `${theme}.${key} eye`);
    for (const key of ['violet', 'blue', 'red', 'gray']) assert.equal(bots[key].eye, colors.canvas, `${theme}.${key} eye`);
  }
});

test('tokens.css declares bot colours, incoming bubbles and the per-look bot user fill', () => {
  const css = fs.readFileSync(checkedCssPath, 'utf8');
  const bot = css.slice(css.indexOf('/* Bot identity and chat bubbles. */'));
  const body = (selector) => {
    const start = bot.indexOf(`\n${selector} {`);
    assert.notEqual(start, -1, `${selector} block missing`);
    return bot.slice(start, bot.indexOf('\n}', start));
  };
  const light = body(':root');
  const palette = JSON.parse(fs.readFileSync(checkedNativePath, 'utf8')).palettes.light.quiet.bots;
  for (const [key, hex] of Object.entries(BOT_BODIES)) {
    assert.ok(light.includes(`--bot-${key}: ${hex};`), key);
    const bubble = key === 'white' ? 'var(--accent)' : palette[key].bubble;
    const on = key === 'white' ? 'var(--accent-ink)' : palette[key].onBubble;
    assert.ok(light.includes(`--bot-${key}-bubble: ${bubble};`), `${key} bubble`);
    assert.ok(light.includes(`--bot-${key}-on: ${on};`), `${key} on`);
    assert.match(light, new RegExp(`--bot-${key}-eye: var\\(--(canvas|ink)\\);`), `${key} eye`);
  }
  assert.match(light, /--radius-bubble: 20px;/);
  assert.match(light, /--bubble-in-ring: none;/);
  assert.match(light, /--user-fill-bot: var\(--user-fill\);/);
  assert.match(body(':root[data-theme="dark"]'), /--bot-yellow-eye: var\(--canvas\);[\s\S]*--bubble-in-fill: oklch\(0\.269 /);
  assert.match(body('[data-bot-chat]'), /--user-fill-bot: var\(--bot-bubble, var\(--user-fill\)\);\s+--user-ink-bot: var\(--bot-on, var\(--user-ink\)\);/);
  assert.match(body(':root[data-look="mono"]'), /--radius-bubble: 6px;\s+--bubble-in-fill: var\(--sunken\);\s+--bubble-in-ring: inset 0 0 0 1px var\(--line\);/);
  assert.match(body(':root[data-look="mono"] [data-bot-chat]'), /--user-fill-bot: var\(--user-fill\);\s+--user-ink-bot: var\(--user-ink\);/);
});
