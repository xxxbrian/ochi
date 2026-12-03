import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { converter, formatHex, toGamut } from 'culori';

// tokens.json is shared with native clients. The Web adapter emits the Design Lab token model:
// continuous inputs (neutral/accent hue+chroma, radius, density, font scale, speed, shadow, hairline, blur)
// from which every colour, radius, shadow and duration is derived with oklch()/calc() in CSS,
// and resolved to sRGB / rgba native artefacts in shared/design/tokens.native.json.
const defaultSource = new URL('../src/design/tokens.json', import.meta.url);
const defaultCssOutput = new URL('../src/design/tokens.css', import.meta.url);
const defaultNativeOutput = new URL('../../shared/design/tokens.native.json', import.meta.url);
const defaultNativeDtsOutput = new URL('../../shared/design/tokens.native.d.ts', import.meta.url);

// Matches familyHue in processTimeline.ts (plus reasoning/group/generic/integration aliases).
export const TOOL_FAMILY_HUES = {
  terminal: 155,
  files: 75,
  search: 245,
  browser: 215,
  computer: 300,
  image: 345,
  tool: 262,
  ask: 62,
  reasoning: 262,
  group: 262,
  generic: 262,
  integration: 262,
};

// Drop-shadow layers `[y, blur, spread, alpha]` (alpha is scaled by --shadow-k) for Web --sh-* and native shadow roles.
// Web also draws a 1px ring (`ring`) and, in dark, an inset highlight; native draws rings as hairline borders.
const SHADOWS = {
  hair: { css: 'sh-1', light: [[1, 2, 0, 0.06]], dark: [[1, 2, 0, 0.4]] },
  card: { css: 'sh-2', ring: 'line', light: [[1, 2, 0, 0.05], [4, 12, -2, 0.07]], dark: [[4, 12, -2, 0.4]] },
  pop: {
    css: 'sh-pop',
    ring: 'line-strong',
    light: [[1, 1, 0, 0.04], [6, 12, -4, 0.08], [18, 36, -10, 0.14], [36, 72, -24, 0.18]],
    dark: [[8, 16, -4, 0.4], [24, 56, -12, 0.6]],
  },
  modal: { css: 'sh-modal', ring: 'line-strong', light: [[2, 4, 0, 0.05], [24, 48, -12, 0.22], [64, 120, -32, 0.3]], dark: [[32, 80, -16, 0.7]] },
  sheet: { css: 'sh-sheet', ring: 'line', light: [[12, 40, -8, 0.12]], dark: [[16, 48, -8, 0.5]] },
};
// The composer shadow is theme-independent on Web: it always uses --shadow-rgb and ends with the inset highlight.
const COMPOSER_SHADOW = [[1, 2, 0, 0.04], [8, 28, -8, 0.1]];
const SHADOW_RGB = { light: [20, 24, 40], dark: [0, 0, 0] };
// Floating native glass keeps a visible lift in every look, so it is not scaled by shadow-k.
const GLASS_SHADOW = { light: [[2, 8, 0, 0.06]], dark: [[1, 4, 0, 0.12]] };

const cssShadow = (layers, rgb) => layers
  .map(([y, blur, spread, a]) => `0 ${y}px ${blur}px${spread ? ` ${spread}px` : ''} rgb(${rgb} / calc(${a} * var(--shadow-k)))`)
  .join(', ');
const nativeShadow = (layers, [r, g, b], k) => layers
  .map(([y, blur, spread, a]) => `0px ${y}px ${blur}px ${spread}px rgba(${r}, ${g}, ${b}, ${roundAlpha(a * k)})`)
  .join(', ');

const toOklab = converter('oklab');
const mapSrgb = toGamut('rgb', 'oklch');
const TRANSPARENT = { mode: 'oklab', l: 0, a: 0, b: 0, alpha: 0 };

const oklch = (l, c, h, alpha = 1) => ({
  mode: 'oklch',
  l,
  c,
  ...(c > 0 ? { h } : {}),
  alpha,
});

function roundAlpha(alpha) {
  return Number(Math.max(0, Math.min(1, alpha)).toFixed(4));
}

function formatColor(color) {
  const alpha = color.alpha ?? 1;
  if (alpha <= 1e-6) return 'transparent';
  const mapped = mapSrgb({ ...color, alpha: 1 });
  const r = Math.max(0, Math.min(255, Math.round((mapped.r ?? 0) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((mapped.g ?? 0) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((mapped.b ?? 0) * 255)));
  if (alpha >= 0.9995) {
    return formatHex({ mode: 'rgb', r: r / 255, g: g / 255, b: b / 255 });
  }
  return `rgba(${r}, ${g}, ${b}, ${roundAlpha(alpha)})`;
}

// Exact CSS Color 5 `color-mix(in oklab, A p%, B)` with premultiplied alpha interpolation.
function mixOklab(colorA, weightA, colorB) {
  const w1 = Math.max(0, Math.min(1, weightA));
  const w2 = 1 - w1;
  const a1 = colorA.alpha ?? 1;
  const a2 = colorB.alpha ?? 1;
  const alpha = w1 * a1 + w2 * a2;
  if (alpha <= 1e-6) return TRANSPARENT;
  const A = toOklab(colorA);
  if (a2 <= 1e-6) return { mode: 'oklab', l: A.l, a: A.a, b: A.b, alpha: w1 * a1 };
  const B = toOklab(colorB);
  if (a1 <= 1e-6) return { mode: 'oklab', l: B.l, a: B.a, b: B.b, alpha: w2 * a2 };
  return {
    mode: 'oklab',
    l: (w1 * a1 * A.l + w2 * a2 * B.l) / alpha,
    a: (w1 * a1 * A.a + w2 * a2 * B.a) / alpha,
    b: (w1 * a1 * A.b + w2 * a2 * B.b) / alpha,
    alpha,
  };
}

// Bot colour rules adapted from Rakazo (https://github.com/elie222/rakazo, Apache-2.0),
// packages/core/src/avatars/bot-avatar-colors.ts. See THIRD_PARTY_NOTICES.md.
const BUBBLE_TEXT_CONTRAST = 3;
const BOT_BUBBLE_TEXT = '#ffffff';

function hexChannels(hex) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
}

export function contrastRatio(a, b) {
  const luminance = (hex) => {
    const [r, g, bl] = hexChannels(hex).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function hexToOklch(hex) {
  const [r, g, b] = hexChannels(hex).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [lightness, Math.hypot(a, bb), Math.atan2(bb, a)];
}

// Channels clip rather than gamut-map, as in the source, so bubbles keep its exact colours.
function oklchToHex(lightness, chroma, hue) {
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return `#${[
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((value) => {
    const v = Math.min(1, Math.max(0, value));
    const srgb = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(srgb * 255).toString(16).padStart(2, '0');
  }).join('')}`;
}

// chatUserBubbleColors: deepen in OKLCH, keeping hue and chroma, only until white text reads.
function botBubbleFill(body) {
  const [lightness, chroma, hue] = hexToOklch(body);
  let fill = body;
  for (let l = lightness; contrastRatio(fill, BOT_BUBBLE_TEXT) < BUBBLE_TEXT_CONTRAST;) {
    l -= 0.01;
    fill = oklchToHex(l, chroma, hue);
  }
  return fill;
}

// botEyeTone: eyes are cut-outs in the page colour unless a pale or dark body would hide them.
function botEyeTone(body) {
  if (contrastRatio(body, '#ffffff') < 2.4) return 'dark';
  if (contrastRatio(body, '#000000') < 2) return 'light';
  return 'page';
}

// White has no bubble colour of its own: it wears the neutral user fill (`fill: null`).
function botColors(tokens) {
  return Object.entries(tokens.bot.colors).map(([key, [l, c, h]]) => {
    const body = formatColor(oklch(l, c, h));
    return { key, body, fill: body === '#ffffff' ? null : botBubbleFill(body), tone: botEyeTone(body) };
  });
}

// The page's own background or ink, whichever the tone asks for in this theme.
function botEyeRole(tone, theme) {
  if (tone === 'page') return 'canvas';
  const darker = theme === 'dark' ? 'canvas' : 'ink';
  return tone === 'dark' ? darker : darker === 'ink' ? 'canvas' : 'ink';
}

// Bot avatars and chat bubbles for Web. `--user-fill-bot` has to resolve on the chat container,
// which sets --bot-bubble/--bot-on and carries data-bot-chat; a look can keep its own user fill.
function generateBotCss(tokens) {
  const colors = botColors(tokens);
  const block = (selector, lines) => `${selector} {\n${lines.map((line) => `    ${line};`).join('\n')}\n}\n`;
  const eye = ({ key, tone }, theme) => `--bot-${key}-eye: var(--${botEyeRole(tone, theme)})`;
  const incoming = (spec, theme) => (typeof spec.inFill === 'string'
    ? `var(--${spec.inFill})`
    : `oklch(${spec.inFill[theme]} var(--n-c) var(--n-h))`);
  const ring = (spec) => (spec.inRing ? `inset 0 0 0 1px var(--${spec.inRing})` : 'none');
  const base = tokens.bubble;
  const tinted = ['--user-fill-bot: var(--bot-bubble, var(--user-fill))', '--user-ink-bot: var(--bot-on, var(--user-ink))'];
  const plain = ['--user-fill-bot: var(--user-fill)', '--user-ink-bot: var(--user-ink)'];

  const root = block(':root', [
    ...colors.flatMap((color) => [
      `--bot-${color.key}: ${color.body}`,
      `--bot-${color.key}-bubble: ${color.fill ?? 'var(--accent)'}`,
      `--bot-${color.key}-on: ${color.fill ? BOT_BUBBLE_TEXT : 'var(--accent-ink)'}`,
      eye(color, 'light'),
    ]),
    `--radius-bubble: ${base.radius}px`,
    `--bubble-in-fill: ${incoming(base, 'light')}`,
    `--bubble-in-ring: ${ring(base)}`,
    ...plain,
  ]);
  const dark = block(':root[data-theme="dark"]', [
    ...colors.filter(({ tone }) => botEyeRole(tone, 'dark') !== botEyeRole(tone, 'light')).map((color) => eye(color, 'dark')),
    `--bubble-in-fill: ${incoming(base, 'dark')}`,
  ]);
  const chat = block('[data-bot-chat]', base.botTint ? tinted : plain);
  const looks = Object.entries(tokens.looks).map(([name, look]) => {
    if (!look.bubble) return '';
    const spec = { ...base, ...look.bubble };
    const selector = `:root[data-look="${name}"]`;
    return block(selector, [
      `--radius-bubble: ${spec.radius}px`,
      `--bubble-in-fill: ${incoming(spec, 'light')}`,
      `--bubble-in-ring: ${ring(spec)}`,
    ]) + (spec.botTint === base.botTint ? '' : block(`${selector} [data-bot-chat]`, spec.botTint ? tinted : plain));
  }).join('');
  return `/* Bot identity and chat bubbles. */\n${root}${dark}${chat}${looks}`;
}

function parseBezier(value) {
  const match = /^cubic-bezier\(\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*\)$/.exec(value);
  if (!match) throw new Error(`Invalid cubic-bezier token: ${value}`);
  return match.slice(1).map(Number);
}

export function generateCss(tokens) {
  const { lab } = tokens;
  const CJK = '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei"';
  const MONO = `${JSON.stringify(tokens.typography.monoFamily)}, ui-monospace, "SF Mono", ${JSON.stringify(tokens.typography.codeFamily)}, Menlo, Consolas, "Liberation Mono", monospace`;
  const SANS = `${JSON.stringify(tokens.typography.family)}, ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", ${CJK}, system-ui, sans-serif`;
  const px = (name) => (/^(radius|blur|thread-w|sidebar-w|rail-w|dock-w)$/.test(name) ? 'px' : '');
  const decls = (values) => Object.entries(values).map(([name, value]) => `    --${name}: ${value};`).join('\n');
  const inputs = (values) => decls(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, `${value}${px(name)}`])));
  const fs = lab.fontScale;
  const message = (u) => ({
    'user-pad-x': `${u.padX}px`, 'user-pad-y': `${u.padY}px`, 'user-radius': `${u.radius}px`, 'user-weight': u.weight,
    'user-max-width': `${u.maxWidth}%`, 'user-margin-start': u.align === 'start' ? '0' : 'auto',
    'user-fill': u.fill === 'none' ? 'transparent' : `var(--${u.fill})`, 'user-ink': u.fill === 'accent' ? 'var(--accent-ink)' : 'var(--ink)',
    'user-ring': u.ring ? 'inset 0 0 0 1px var(--line)' : u.fill === 'accent' ? 'inset 0 1px 0 oklch(1 0 0 / 0.2)' : 'none',
    'user-text-boost': `${u.textBoost}px`, 'user-tail-radius': `${Math.min(u.tail, u.radius)}px`,
  });

  const root = `:root {
${inputs(lab.inputs)}
${decls({
  'font-sans': SANS,
  'font-serif': '"Newsreader", "Iowan Old Style", "Songti SC", "Noto Serif SC", Georgia, serif',
  'font-mono': MONO,
  'font-ui': 'var(--font-sans)',
  'font-prose': 'var(--font-sans)',
  'fs-ui': `calc(${fs.ui}px * var(--font-scale))`,
  'fs-sm': `calc(${fs.sm}px * var(--font-scale))`,
  'fs-xs': `calc(${fs.xs}px * var(--font-scale))`,
  'fs-prose': `calc(${fs.prose}px * var(--font-scale))`,
  'lh-prose': lab.prose.lineHeight,
  'r-xs': 'calc(var(--radius) * 0.4)',
  'r-sm': 'calc(var(--radius) * 0.7)',
  'r-md': 'var(--radius)',
  'r-lg': 'calc(var(--radius) * 1.4)',
  'r-xl': 'calc(var(--radius) * 2)',
  'r-pill': '999px',
  'r-composer': 'calc(var(--radius) * 2)',
  'row-h': 'calc(32px * var(--density))',
  'row-h-lg': 'calc(38px * var(--density))',
  'pad-1': 'calc(4px * var(--density))',
  'pad-2': 'calc(8px * var(--density))',
  'pad-3': 'calc(12px * var(--density))',
  'pad-4': 'calc(16px * var(--density))',
  'pad-5': 'calc(24px * var(--density))',
  'msg-gap': 'calc(28px * var(--density))',
  'dur-1': `calc(${tokens.motion.fast}ms / var(--speed))`,
  'dur-2': `calc(${tokens.motion.base}ms / var(--speed))`,
  'dur-3': `calc(${tokens.motion.slow}ms / var(--speed))`,
  'dur-4': `calc(${tokens.motion.slower}ms / var(--speed))`,
  'ease-out': lab.ease.out,
  'ease-io': lab.ease.inOut,
  'ease-spring': tokens.motion.easeSpring,
  ease: 'var(--ease-out)',
  ...message(tokens.userMessage),
  'sidebar-fill': 'var(--sidebar)',
})}
}
@media (prefers-reduced-motion: reduce) { :root { --speed: 100; } }
:root[data-reduce="true"] { --speed: 100; }
`;

  const light = `:root, :root[data-theme="light"] {
    color-scheme: light;
    --n-h: var(--neutral-hue);
    --n-c: var(--neutral-chroma);
    --backdrop: oklch(0.955 var(--n-c) var(--n-h));
    --canvas: oklch(0.999 calc(var(--n-c) * 0.3) var(--n-h));
    --sidebar: oklch(0.972 var(--n-c) var(--n-h));
    --sunken: oklch(0.962 var(--n-c) var(--n-h));
    --raised: oklch(1 0 0);
    --hover: oklch(0.2 var(--n-c) var(--n-h) / 0.05);
    --active: oklch(0.2 var(--n-c) var(--n-h) / 0.085);
    --ink: oklch(0.2 var(--n-c) var(--n-h));
    --ink-2: oklch(0.38 var(--n-c) var(--n-h));
    --muted: oklch(0.54 var(--n-c) var(--n-h));
    --subtle: oklch(0.7 var(--n-c) var(--n-h));
    --line: oklch(0.2 var(--n-c) var(--n-h) / calc(0.085 * var(--line-a)));
    --line-strong: oklch(0.2 var(--n-c) var(--n-h) / calc(0.17 * var(--line-a)));
    --accent: oklch(0.56 var(--accent-c) var(--accent-h));
    --accent-ink: oklch(0.99 0 0);
    --success: oklch(0.6 0.15 155);
    --warn: oklch(0.7 0.15 72);
    --danger: oklch(0.58 0.21 25);
    --danger-ink: oklch(0.99 0 0);
    --shadow-rgb: ${SHADOW_RGB.light.join(' ')};
    --hl: oklch(1 0 0 / 0);
    --scrim: oklch(0.2 0.02 var(--n-h) / 0.32);
    --code-bg: oklch(0.968 var(--n-c) var(--n-h));
    --tk-k: oklch(0.55 0.2 300); --tk-s: oklch(0.52 0.14 155); --tk-n: oklch(0.58 0.17 50); --tk-c: oklch(0.68 0.02 var(--n-h)); --tk-f: oklch(0.52 0.16 250);
    --toast-bg: oklch(0.22 var(--n-c) var(--n-h)); --toast-ink: oklch(0.98 0 0);
    --mono-filter: none;
}
`;
  const dark = `:root[data-theme="dark"] {
    color-scheme: dark;
    --backdrop: oklch(0.12 var(--n-c) var(--n-h));
    --canvas: oklch(0.178 var(--n-c) var(--n-h));
    --sidebar: oklch(0.15 var(--n-c) var(--n-h));
    --sunken: oklch(0.15 var(--n-c) var(--n-h));
    --raised: oklch(0.22 var(--n-c) var(--n-h));
    --hover: oklch(1 0 0 / 0.055);
    --active: oklch(1 0 0 / 0.095);
    --ink: oklch(0.965 calc(var(--n-c) * 0.5) var(--n-h));
    --ink-2: oklch(0.82 calc(var(--n-c) * 0.6) var(--n-h));
    --muted: oklch(0.68 calc(var(--n-c) * 0.7) var(--n-h));
    --subtle: oklch(0.52 calc(var(--n-c) * 0.7) var(--n-h));
    --line: oklch(1 0 0 / calc(0.08 * var(--line-a)));
    --line-strong: oklch(1 0 0 / calc(0.16 * var(--line-a)));
    --accent: oklch(0.72 var(--accent-c) var(--accent-h));
    --accent-ink: oklch(0.16 0.02 var(--accent-h));
    --success: oklch(0.74 0.16 155);
    --warn: oklch(0.8 0.14 78);
    --danger: oklch(0.7 0.19 25);
    --danger-ink: oklch(0.15 0.03 25);
    --shadow-rgb: ${SHADOW_RGB.dark.join(' ')};
    --hl: oklch(1 0 0 / 0.06);
    --scrim: oklch(0 0 0 / 0.55);
    --code-bg: oklch(0.145 var(--n-c) var(--n-h));
    --tk-k: oklch(0.76 0.14 300); --tk-s: oklch(0.78 0.13 155); --tk-n: oklch(0.78 0.13 55); --tk-c: oklch(0.55 0.02 var(--n-h)); --tk-f: oklch(0.78 0.12 250);
    --toast-bg: oklch(0.96 var(--n-c) var(--n-h)); --toast-ink: oklch(0.18 0 0);
    --mono-filter: invert(1);
}
`;

  const shadowDecls = (theme) => Object.values(SHADOWS).map((s) => {
    const prefix = [s.ring && `0 0 0 1px var(--${s.ring})`, s.ring && theme === 'dark' && 'inset 0 1px 0 var(--hl)'].filter(Boolean);
    const rgb = theme === 'dark' ? '0 0 0' : 'var(--shadow-rgb)';
    return `    --${s.css}: ${[...prefix, cssShadow(s[theme], rgb)].join(', ')};`;
  }).join('\n');
  const derived = `:root {
    --accent-soft: color-mix(in oklab, var(--accent) 10%, transparent);
    --accent-soft-2: color-mix(in oklab, var(--accent) 16%, transparent);
    --accent-line: color-mix(in oklab, var(--accent) 32%, transparent);
    --accent-ring: color-mix(in oklab, var(--accent) 38%, transparent);
    --success-soft: color-mix(in oklab, var(--success) 13%, transparent);
    --warn-soft: color-mix(in oklab, var(--warn) 16%, transparent);
    --danger-soft: color-mix(in oklab, var(--danger) 11%, transparent);
    --danger-line: color-mix(in oklab, var(--danger) 36%, transparent);
${shadowDecls('light')}
}
:root[data-theme="dark"] {
${shadowDecls('dark')}
}
`;

  // A look is data only: it overrides inputs and a few semantic hooks. Components never branch on its name.
  const looks = Object.entries(tokens.looks).map(([name, look]) => {
    const l = look.lab;
    if (!l) return '';
    const values = { ...Object.fromEntries(Object.entries(l.inputs ?? {}).map(([k, v]) => [k, `${v}${px(k)}`])) };
    if (l.ease) { values['ease-out'] = l.ease; }
    if (l.monoUi) values['font-ui'] = 'var(--font-mono)';
    if (l.sidebarFlat) values['sidebar-fill'] = 'var(--canvas)';
    if (look.userMessage) Object.assign(values, message({ ...tokens.userMessage, ...look.userMessage }));
    const accent = l.accentMono ? `:root[data-look="${name}"] {\n    --accent: var(--ink);\n    --accent-ink: var(--canvas);\n}\n` : '';
    return `:root[data-look="${name}"] {\n${decls(values)}\n}\n${accent}`;
  }).join('');
  // Derived accent-dependent tokens must follow a look's accent override; they resolve on :root.
  const legacy = `/* Transitional aliases for surfaces that have not been rewritten onto the lab names yet. */
:root {
${decls({
  'font-size-base': 'var(--fs-ui)', 'font-size-ui': 'var(--fs-ui)', 'font-size-meta': 'var(--fs-sm)', 'font-size-caption': 'var(--fs-xs)', 'font-size-body': 'var(--fs-prose)',
  ...Object.fromEntries(Object.entries(tokens.typography.weight).map(([k, v]) => [`weight-${k}`, v])),
  ...Object.fromEntries(Object.entries(tokens.space).map(([k, v]) => [`space-${k}`, `calc(${v}px * var(--density))`])),
  'radius-field': 'var(--r-md)', 'radius-item': 'var(--r-md)', 'radius-panel': 'var(--r-lg)', 'radius-dialog': 'var(--r-xl)', 'radius-composer': 'var(--r-composer)',
  'radius-xs': 'var(--r-xs)', 'radius-sm': 'var(--r-sm)', 'radius-md': 'var(--r-md)', 'radius-lg': 'var(--r-lg)', 'radius-xl': 'var(--r-xl)', 'radius-pill': 'var(--r-pill)',
  'radius-control': 'var(--r-md)', 'radius-popover': 'var(--r-lg)',
  'control-compact': 'var(--row-h)', 'control-normal': 'var(--row-h-lg)', 'control-touch': '44px', 'control-height': 'var(--row-h-lg)', 'form-gap': 'var(--pad-3)',
  'motion-duration': 'var(--dur-2)', 'motion-ease': 'var(--ease)',
  'shadow-popover': 'var(--sh-pop)', 'shadow-dialog': 'var(--sh-modal)', 'shadow-sheet': 'var(--sh-sheet)', 'shadow-card': 'var(--sh-2)', 'shadow-hair': 'var(--sh-1)',
  'shadow-composer': 'var(--sh-composer)', 'shadow-composer-focus': 'var(--sh-composer-focus)',
  paper: 'var(--backdrop)', surface: 'var(--canvas)', 'surface-raised': 'var(--raised)', field: 'var(--raised)', 'font-code': 'var(--font-mono)',
  'tile-tint': `${Math.round(tokens.native.tileTint.light * 100)}%`, 'sheet-gap': '8px',
})}
}
:root[data-theme="dark"] { --tile-tint: ${Math.round(tokens.native.tileTint.dark * 100)}%; }
:root[data-look="mono"] { --tile-tint: ${Math.round(tokens.looks.mono.native.tileTint * 100)}%; }
`;
  const composerShadows = `:root {
    --sh-composer: 0 0 0 1px var(--line-strong), ${cssShadow(COMPOSER_SHADOW, 'var(--shadow-rgb)')}, inset 0 1px 0 var(--hl);
    --sh-composer-focus: 0 0 0 1px var(--accent-line), 0 0 0 4px var(--accent-soft), 0 1px 2px rgb(var(--shadow-rgb) / 0.04), 0 12px 32px -8px rgb(var(--shadow-rgb) / calc(0.14 * var(--shadow-k))), inset 0 1px 0 var(--hl);
}
`;
  return '/* Generated from tokens.json. Edit the source, not this file. */\n' + root + light + dark + derived + composerShadows + looks + legacy + generateBotCss(tokens);
}

function buildNativePalette(tokens, theme, lookName) {
  const { lab } = tokens;
  const look = tokens.looks[lookName] ?? {};
  const lookLab = look.lab ?? {};
  const inp = { ...lab.inputs, ...(lookLab.inputs ?? {}) };
  const nH = inp['neutral-hue'];
  const nC = inp['neutral-chroma'];
  const accentH = inp['accent-h'];
  const accentC = inp['accent-c'];
  const lineA = inp['line-a'];
  const density = inp.density;
  const fontScale = inp['font-scale'];
  const radiusBase = inp.radius;
  const shadowK = inp['shadow-k'];
  const accentMono = Boolean(lookLab.accentMono);
  const monoUi = Boolean(lookLab.monoUi);
  const sidebarFlat = Boolean(lookLab.sidebarFlat);
  const dark = theme === 'dark';
  const lookTileTint = look.native?.tileTint;
  const tileTint = typeof lookTileTint === 'number'
    ? lookTileTint
    : lookTileTint?.[theme] ?? tokens.native.tileTint[theme];

  const raw = dark
    ? {
        backdrop: oklch(0.12, nC, nH),
        canvas: oklch(0.178, nC, nH),
        sidebar: oklch(0.15, nC, nH),
        sunken: oklch(0.15, nC, nH),
        raised: oklch(0.22, nC, nH),
        hover: oklch(1, 0, 0, 0.055),
        active: oklch(1, 0, 0, 0.095),
        ink: oklch(0.965, nC * 0.5, nH),
        ink2: oklch(0.82, nC * 0.6, nH),
        muted: oklch(0.68, nC * 0.7, nH),
        subtle: oklch(0.52, nC * 0.7, nH),
        line: oklch(1, 0, 0, 0.08 * lineA),
        lineStrong: oklch(1, 0, 0, 0.16 * lineA),
        accent: oklch(0.72, accentC, accentH),
        accentInk: oklch(0.16, 0.02, accentH),
        success: oklch(0.74, 0.16, 155),
        warn: oklch(0.8, 0.14, 78),
        danger: oklch(0.7, 0.19, 25),
        dangerInk: oklch(0.15, 0.03, 25),
        hl: oklch(1, 0, 0, 0.06),
        scrim: oklch(0, 0, 0, 0.55),
        codeBg: oklch(0.145, nC, nH),
        tkK: oklch(0.76, 0.14, 300),
        tkS: oklch(0.78, 0.13, 155),
        tkN: oklch(0.78, 0.13, 55),
        tkC: oklch(0.55, 0.02, nH),
        tkF: oklch(0.78, 0.12, 250),
        toastBg: oklch(0.96, nC, nH),
        toastInk: oklch(0.18, 0, 0),
        glassFill: oklch(0.26, nC, nH, 0.91),
        glassBorder: oklch(1, 0, 0, 0.11),
      }
    : {
        backdrop: oklch(0.955, nC, nH),
        canvas: oklch(0.999, nC * 0.3, nH),
        sidebar: oklch(0.972, nC, nH),
        sunken: oklch(0.962, nC, nH),
        raised: oklch(1, 0, 0),
        hover: oklch(0.2, nC, nH, 0.05),
        active: oklch(0.2, nC, nH, 0.085),
        ink: oklch(0.2, nC, nH),
        ink2: oklch(0.38, nC, nH),
        muted: oklch(0.54, nC, nH),
        subtle: oklch(0.7, nC, nH),
        line: oklch(0.2, nC, nH, 0.085 * lineA),
        lineStrong: oklch(0.2, nC, nH, 0.17 * lineA),
        accent: oklch(0.56, accentC, accentH),
        accentInk: oklch(0.99, 0, 0),
        success: oklch(0.6, 0.15, 155),
        warn: oklch(0.7, 0.15, 72),
        danger: oklch(0.58, 0.21, 25),
        dangerInk: oklch(0.99, 0, 0),
        hl: oklch(1, 0, 0, 0),
        scrim: oklch(0.2, 0.02, nH, 0.32),
        codeBg: oklch(0.968, nC, nH),
        tkK: oklch(0.55, 0.2, 300),
        tkS: oklch(0.52, 0.14, 155),
        tkN: oklch(0.58, 0.17, 50),
        tkC: oklch(0.68, 0.02, nH),
        tkF: oklch(0.52, 0.16, 250),
        toastBg: oklch(0.22, nC, nH),
        toastInk: oklch(0.98, 0, 0),
        glassFill: oklch(1, 0, 0, 0.85),
        glassBorder: oklch(0, 0, 0, 0.125),
      };

  const accent = accentMono ? raw.ink : raw.accent;
  const accentInk = accentMono ? raw.canvas : raw.accentInk;
  const sidebarFill = sidebarFlat ? raw.canvas : raw.sidebar;
  const accentSoft = mixOklab(accent, 0.1, TRANSPARENT);
  const accentSoft2 = mixOklab(accent, 0.16, TRANSPARENT);
  const accentLine = mixOklab(accent, 0.32, TRANSPARENT);
  const accentRing = mixOklab(accent, 0.38, TRANSPARENT);
  const successSoft = mixOklab(raw.success, 0.13, TRANSPARENT);
  const warnSoft = mixOklab(raw.warn, 0.16, TRANSPARENT);
  const warnInk = mixOklab(raw.warn, 0.75, raw.ink);
  const warnLine = mixOklab(raw.warn, 0.35, TRANSPARENT);
  const dangerSoft = mixOklab(raw.danger, 0.11, TRANSPARENT);
  const dangerLine = mixOklab(raw.danger, 0.36, TRANSPARENT);

  const userSpec = { ...tokens.userMessage, ...(look.userMessage ?? {}) };
  const userFillColor = userSpec.fill === 'none'
    ? TRANSPARENT
    : userSpec.fill === 'accent'
      ? accent
      : raw[userSpec.fill] ?? accent;
  const userInkColor = userSpec.fill === 'accent' ? accentInk : raw.ink;

  const bubble = { ...tokens.bubble, ...(look.bubble ?? {}) };
  const bubbleInFill = typeof bubble.inFill === 'string' ? raw[bubble.inFill] : oklch(bubble.inFill[theme], nC, nH);

  const colors = {
    backdrop: formatColor(raw.backdrop),
    canvas: formatColor(raw.canvas),
    sidebar: formatColor(raw.sidebar),
    sidebarFill: formatColor(sidebarFill),
    sunken: formatColor(raw.sunken),
    raised: formatColor(raw.raised),
    field: formatColor(raw.raised),
    hover: formatColor(raw.hover),
    active: formatColor(raw.active),
    ink: formatColor(raw.ink),
    ink2: formatColor(raw.ink2),
    muted: formatColor(raw.muted),
    subtle: formatColor(raw.subtle),
    line: formatColor(raw.line),
    lineStrong: formatColor(raw.lineStrong),
    hl: formatColor(raw.hl),
    scrim: formatColor(raw.scrim),
    accent: formatColor(accent),
    accentInk: formatColor(accentInk),
    accentSoft: formatColor(accentSoft),
    accentSoft2: formatColor(accentSoft2),
    accentLine: formatColor(accentLine),
    accentRing: formatColor(accentRing),
    success: formatColor(raw.success),
    successSoft: formatColor(successSoft),
    warn: formatColor(raw.warn),
    warnSoft: formatColor(warnSoft),
    warnInk: formatColor(warnInk),
    warnLine: formatColor(warnLine),
    danger: formatColor(raw.danger),
    dangerInk: formatColor(raw.dangerInk),
    dangerSoft: formatColor(dangerSoft),
    dangerLine: formatColor(dangerLine),
    codeBg: formatColor(raw.codeBg),
    toastBg: formatColor(raw.toastBg),
    toastInk: formatColor(raw.toastInk),
    syntax: {
      keyword: formatColor(raw.tkK),
      string: formatColor(raw.tkS),
      number: formatColor(raw.tkN),
      comment: formatColor(raw.tkC),
      fn: formatColor(raw.tkF),
    },
    userFill: formatColor(userFillColor),
    userInk: formatColor(userInkColor),
    bubbleInFill: formatColor(bubbleInFill),
    bubbleInRing: bubble.inRing ? formatColor(raw[bubble.inRing]) : 'transparent',
    glass: {
      fill: formatColor(raw.glassFill),
      border: formatColor(raw.glassBorder),
      lightVeil: formatColor(oklch(1, 0, 0, 0.2)),
      androidDarkVeil: formatColor(oklch(0.191, nC, nH, 0.9)),
      shadow: nativeShadow(GLASS_SHADOW[theme], SHADOW_RGB[theme], 1),
    },
  };

  // Tool family tiles matching process.css (.st-tile).
  const tiles = {};
  for (const [family, hue] of Object.entries(TOOL_FAMILY_HUES)) {
    if (dark) {
      const w = Math.min(1, tileTint * 4.1667);
      const baseHue = oklch(0.78, 0.12, hue);
      const fill = w === 0 ? raw.hover : mixOklab(baseHue, w * 0.12, raw.hover);
      const border = w === 0 ? TRANSPARENT : mixOklab(baseHue, w * 0.26, TRANSPARENT);
      const ink = w === 0 ? raw.muted : mixOklab(oklch(0.83, 0.1, hue), w, raw.muted);
      tiles[family] = { fill: formatColor(fill), ink: formatColor(ink), border: formatColor(border) };
    } else {
      const w = Math.min(1, tileTint * 6.25);
      const fill = w === 0 ? raw.hover : mixOklab(oklch(0.955, 0.03, hue), w, raw.hover);
      const ink = w === 0 ? raw.muted : mixOklab(oklch(0.5, 0.13, hue), w, raw.muted);
      tiles[family] = { fill: formatColor(fill), ink: formatColor(ink), border: 'transparent' };
    }
  }
  tiles.plain = { fill: colors.hover, ink: colors.muted, border: 'transparent' };
  tiles.error = { fill: colors.dangerSoft, ink: colors.danger, border: dark ? colors.dangerLine : 'transparent' };
  tiles.waiting = { fill: colors.warnSoft, ink: colors.warnInk, border: dark ? colors.warnLine : 'transparent' };
  tiles.running = { fill: colors.accentSoft, ink: colors.accent, border: 'transparent' };

  // File type tiles matching preview.css (.pv-tile).
  const fileKindBase = {
    code: accent,
    html: accent,
    svg: accent,
    image: accent,
    markdown: raw.ink2,
    pdf: raw.danger,
    csv: raw.success,
    binary: raw.warn,
  };
  const fileTiles = Object.fromEntries(
    Object.entries(fileKindBase).map(([kind, c]) => [
      kind,
      {
        fill: formatColor(mixOklab(c, 0.12, TRANSPARENT)),
        ink: formatColor(c),
        border: formatColor(mixOklab(c, 0.2, TRANSPARENT)),
      },
    ]),
  );

  const derivedRadius = {
    xs: Math.round(radiusBase * 0.4),
    sm: Math.round(radiusBase * 0.7),
    md: Math.round(radiusBase),
    lg: Math.round(radiusBase * 1.4),
    xl: Math.round(radiusBase * 2),
    field: Math.round(radiusBase),
    item: Math.round(radiusBase),
    panel: Math.round(radiusBase * 1.4),
    dialog: Math.round(radiusBase * 2),
    composer: Math.round(radiusBase * 2),
    pill: 999,
    bubble: tokens.bubble.radius,
  };
  const radius = { ...derivedRadius, ...(look.native?.radius ?? {}) };

  const space = {
    ...Object.fromEntries(Object.entries(tokens.space).map(([k, v]) => [k, Math.round(v * density)])),
    msgGap: Math.round(28 * density),
  };

  const control = {
    row: Math.round(32 * density),
    rowLg: Math.round(38 * density),
    compact: Math.round(tokens.control.compact * density),
    normal: Math.round(tokens.control.normal * density),
    touch: tokens.control.touch,
  };

  const fs = lab.fontScale;
  const type = {
    ui: Number((fs.ui * fontScale).toFixed(2)),
    sm: Number((fs.sm * fontScale).toFixed(2)),
    xs: Number((fs.xs * fontScale).toFixed(2)),
    prose: Number((fs.prose * fontScale).toFixed(2)),
    proseLineHeight: lab.prose.lineHeight,
    weights: tokens.typography.weight,
    families: {
      ui: monoUi ? tokens.typography.monoFamily : tokens.typography.family,
      prose: tokens.typography.family,
      mono: tokens.typography.monoFamily,
      code: tokens.typography.codeFamily,
    },
    uiFamily: monoUi ? 'mono' : 'sans',
    proseFamily: 'sans',
    monoFamily: 'mono',
  };

  const motion = {
    fast: tokens.motion.fast,
    base: tokens.motion.base,
    slow: tokens.motion.slow,
    slower: tokens.motion.slower,
    easeOut: parseBezier(lookLab.ease ?? lab.ease.out),
    easeInOut: parseBezier(lab.ease.inOut),
    springs: tokens.native.springs,
  };

  const shadow = {
    ...Object.fromEntries(Object.entries(SHADOWS).map(([role, s]) => [role, nativeShadow(s[theme], SHADOW_RGB[theme], shadowK)])),
    composer: nativeShadow(COMPOSER_SHADOW, SHADOW_RGB[theme], shadowK),
  };

  const userMessage = {
    padX: userSpec.padX,
    padY: userSpec.padY,
    radius: userSpec.radius,
    tailRadius: Math.min(userSpec.tail, userSpec.radius),
    weight: userSpec.weight,
    maxWidth: userSpec.maxWidth,
    align: userSpec.align,
    fill: colors.userFill,
    ink: colors.userInk,
    ring: Boolean(userSpec.ring),
    textBoost: userSpec.textBoost,
  };

  const flags = {
    monoUi,
    accentMono,
    sidebarFlat,
    tileTint,
    density,
    fontScale,
    shadowK,
    lineA,
    botTint: bubble.botTint,
  };

  const bots = Object.fromEntries(botColors(tokens).map(({ key, body, fill, tone }) => [key, {
    body,
    bubble: fill ?? colors.userFill,
    onBubble: fill ? BOT_BUBBLE_TEXT : colors.userInk,
    eye: colors[botEyeRole(tone, theme)],
  }]));

  return { colors, tiles, fileTiles, radius, control, space, type, motion, shadow, userMessage, flags, bots };
}

export function generateNativeTokens(tokens) {
  const lookNames = Object.keys(tokens.looks);
  const themes = ['light', 'dark'];
  const palettes = Object.fromEntries(
    themes.map((theme) => [
      theme,
      Object.fromEntries(lookNames.map((look) => [look, buildNativePalette(tokens, theme, look)])),
    ]),
  );
  return {
    defaultLook: 'mono',
    looks: lookNames,
    themes,
    fonts: {
      sans: tokens.typography.family,
      mono: tokens.typography.monoFamily,
      weights: tokens.typography.weight,
    },
    springs: tokens.native.springs,
    palettes,
  };
}

function quoteKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key}'`;
}

function unionOf(values) {
  return values.map((v) => `'${v}'`).join(' | ');
}

function unionLines(values) {
  return values.map((v) => `  | '${v}'`).join('\n');
}

function objectProps(obj, typeOf) {
  return Object.entries(obj)
    .map(([k, v]) => `  ${quoteKey(k)}: ${typeOf(k, v)};`)
    .join('\n');
}

export function generateNativeDts(nativeTokens) {
  const sample = nativeTokens.palettes[nativeTokens.themes[0]][nativeTokens.looks[0]];
  const colorProps = objectProps(sample.colors, (k) => {
    if (k === 'syntax') return 'SyntaxColors';
    if (k === 'glass') return 'GlassMaterial';
    return 'string';
  });
  const springProps = objectProps(nativeTokens.springs, () => 'SpringConfig');
  const weightProps = objectProps(nativeTokens.fonts.weights, () => 'number');
  const familyProps = objectProps(sample.type.families, () => 'string');
  const flagProps = objectProps(sample.flags, (_k, v) => typeof v);
  const userProps = objectProps(sample.userMessage, (_k, v) => typeof v);

  return `// Generated from web/src/design/tokens.json. Edit the source, not this file.

export type ThemeMode = ${unionOf(nativeTokens.themes)};
export type Look = ${unionOf(nativeTokens.looks)};

export type SpringConfig = {
  stiffness: number;
  damping: number;
  mass: number;
};

export type CubicBezier = [number, number, number, number];

export type TileColors = {
  fill: string;
  ink: string;
  border: string;
};

export type ToolTileFamily =
${unionLines(Object.keys(sample.tiles))};

export type FileTileKind =
${unionLines(Object.keys(sample.fileTiles))};

export type BotColorKey =
${unionLines(Object.keys(sample.bots))};

export type BotColors = {
${objectProps(Object.values(sample.bots)[0], () => 'string')}
};

export type SyntaxColors = {
${objectProps(sample.colors.syntax, () => 'string')}
};

export type GlassMaterial = {
${objectProps(sample.colors.glass, () => 'string')}
};

/** React Native \`boxShadow\` strings mirroring Web --sh-* drop layers; rings are drawn as hairline borders. */
export type NativeShadows = {
${objectProps(sample.shadow, () => 'string')}
};

export type NativeColors = {
${colorProps}
};

export type NativeRadius = {
${objectProps(sample.radius, () => 'number')}
};

export type NativeControl = {
${objectProps(sample.control, () => 'number')}
};

export type NativeSpace = {
${objectProps(sample.space, () => 'number')}
};

export type NativeTypography = {
  ui: number;
  sm: number;
  xs: number;
  prose: number;
  proseLineHeight: number;
  weights: {
${weightProps.replace(/^  /gm, '    ')}
  };
  families: {
${familyProps.replace(/^  /gm, '    ')}
  };
  uiFamily: 'sans' | 'mono';
  proseFamily: 'sans';
  monoFamily: 'mono';
};

export type NativeMotion = {
  fast: number;
  base: number;
  slow: number;
  slower: number;
  easeOut: CubicBezier;
  easeInOut: CubicBezier;
  springs: {
${springProps.replace(/^  /gm, '    ')}
  };
};

export type NativeUserMessage = {
${userProps}
};

export type NativeLookFlags = {
${flagProps}
};

export type NativePalette = {
  colors: NativeColors;
  tiles: Record<ToolTileFamily, TileColors>;
  fileTiles: Record<FileTileKind, TileColors>;
  radius: NativeRadius;
  control: NativeControl;
  space: NativeSpace;
  type: NativeTypography;
  motion: NativeMotion;
  shadow: NativeShadows;
  userMessage: NativeUserMessage;
  flags: NativeLookFlags;
  bots: Record<BotColorKey, BotColors>;
};

export type NativeTokens = {
  defaultLook: Look;
  looks: Look[];
  themes: ThemeMode[];
  fonts: {
    sans: string;
    mono: string;
    weights: {
${weightProps.replace(/^  /gm, '      ')}
    };
  };
  springs: {
${springProps.replace(/^  /gm, '    ')}
  };
  palettes: Record<ThemeMode, Record<Look, NativePalette>>;
};

declare const tokens: NativeTokens;
export default tokens;
`;
}

function writeIfChanged(pathOrUrl, content) {
  const filePath = pathOrUrl instanceof URL ? fileURLToPath(pathOrUrl) : pathOrUrl;
  mkdirSync(dirname(filePath), { recursive: true });
  let current;
  try { current = readFileSync(filePath, 'utf8'); } catch { /* First generation. */ }
  if (current !== content) writeFileSync(filePath, content);
}

function main(argv) {
  let cssOut = defaultCssOutput;
  let nativeOut = defaultNativeOutput;
  let nativeDtsOut = defaultNativeDtsOutput;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-css' && argv[i + 1]) cssOut = argv[++i];
    else if (argv[i] === '--out-native' && argv[i + 1]) nativeOut = argv[++i];
    else if (argv[i] === '--out-native-dts' && argv[i + 1]) nativeDtsOut = argv[++i];
  }
  const tokens = JSON.parse(readFileSync(defaultSource, 'utf8'));
  const nativeTokens = generateNativeTokens(tokens);
  writeIfChanged(cssOut, generateCss(tokens));
  writeIfChanged(nativeOut, `${JSON.stringify(nativeTokens, null, 2)}\n`);
  writeIfChanged(nativeDtsOut, generateNativeDts(nativeTokens));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
