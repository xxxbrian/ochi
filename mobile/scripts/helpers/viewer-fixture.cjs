const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');

function createViewerHarness(ts, importFor) {
  const cache = new Map();

  // Loads the real token resolver and shared file/highlight helpers so viewer tests exercise actual theme and file rules.
  function loadSource(relative) {
    const absolute = path.resolve(root, relative);
    if (cache.has(absolute)) return cache.get(absolute);
    const output = ts.transpileModule(fs.readFileSync(absolute, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const module = { exports: {} };
    cache.set(absolute, module.exports);
    vm.runInNewContext(output, {
      module, exports: module.exports, URL, Date, Intl, Math, Map, Set, Error, JSON, RegExp, Array, Object, Number, String,
      require(name) {
        const translated = importFor(name);
        if (translated) return translated;
        if (name === 'react-native') return { Platform: { OS: 'ios' } };
        if (name.endsWith('.json')) return require(path.resolve(path.dirname(absolute), name));
        throw new Error(`Unexpected helper import ${name}`);
      },
    });
    return module.exports;
  }

  const theme = loadSource('src/lib/theme.ts');
  const files = loadSource('../shared/files.ts');
  const highlight = loadSource('../shared/highlight.ts');
  const haptic = () => Promise.resolve();

  /** The value `useTheme()` provides in the real provider. */
  function appTheme({ dark = false, look } = {}) {
    return { dark, colors: { look: look ?? theme.DEFAULT_LOOK, canvas: '#fff' }, resolvedTheme: theme.resolveTheme({ dark, look }), fonts: theme.fonts };
  }

  /** Module mocks shared by every test that loads the artifact, image or document viewers. */
  const viewerImports = {
    '../lib/theme': theme,
    '../../../shared/files': files,
    '../../../shared/highlight': highlight,
    '../lib/reducedMotion': { useReducedMotion: () => false },
    '../lib/haptics': { haptics: { tap: haptic, select: haptic, longPress: haptic, confirm: haptic, success: haptic, warning: haptic, error: haptic } },
    'expo-clipboard': { setStringAsync: async () => true, setImageAsync: async () => undefined },
    'expo-image': { Image: 'Image' },
  };

  /** Minimal Reanimated stub for Node-based component harness tests. */
  const reanimatedStub = {
    __esModule: true,
    default: { View: 'Animated.View', Text: 'Animated.Text', Image: 'Animated.Image', createAnimatedComponent: (component) => component },
    Easing: { linear: (v) => v, ease: (v) => v, inOut: (fn) => fn, bezier: () => (v) => v },
    cancelAnimation() {},
    interpolate: (v, _in, out) => out[0] ?? v,
    interpolateColor: (_v, _in, out) => out[0] ?? '#000',
    useSharedValue: (initial) => ({ value: initial }),
    useAnimatedStyle: (factory) => (typeof factory === 'function' ? factory() : {}),
    useReducedMotion: () => true,
    withTiming: (value) => value,
    withSpring: (value) => value,
    withRepeat: (value) => value,
    runOnJS: (fn) => fn,
  };

  /** Stub for `mobile/src/ui/Primitives.tsx` using real theme tokens so screens render with real radii/colors/fonts. */
  function primitivesStub({ dark = false, look, platform = 'ios' } = {}) {
    const resolved = theme.resolveTheme({ dark, look });
    return {
      useTokens: () => resolved,
      uiFont: (t, weight = 'regular') => {
        const target = t ?? resolved;
        if (!target.flags?.monoUi) return target.fonts[weight];
        return weight === 'regular' ? target.fonts.monoRegular : weight === 'medium' ? target.fonts.monoMedium : target.fonts.monoSemibold;
      },
      bezier: () => (v) => v,
      withAlpha: (color) => color,
      switchPalette: (t, value) => {
        const target = t ?? resolved;
        const onThumb = target.dark && (platform === 'android' || target.colors.accent !== target.colors.ink) ? target.colors.ink : target.colors.accentInk;
        return {
          trackColor: { false: target.colors.lineStrong, true: target.colors.accent },
          ios_backgroundColor: target.colors.lineStrong,
          thumbColor: value ? onThumb : (target.dark ? target.colors.ink2 : target.colors.raised),
        };
      },
      announce() {},
      useLoopClock: () => ({ value: 0 }),
      SkelRows: 'SkelRows',
      LoadingDots: 'LoadingDots',
      ProgressLine: 'ProgressLine',
      SessionWave: 'SessionWave',
      EdgeFade: 'EdgeFade',
      toast: () => 0,
      dismissToast() {},
      ToastHost: 'ToastHost',
      SavedChip: 'SavedChip',
      EmptyState: 'EmptyState',
      ErrorBanner: 'ErrorBanner',
    };
  }

  return { loadSource, theme, files, highlight, appTheme, viewerImports, reanimatedStub, primitivesStub };
}

module.exports = { createViewerHarness };
