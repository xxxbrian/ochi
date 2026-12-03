// Generated from web/src/design/tokens.json. Edit the source, not this file.

export type ThemeMode = 'light' | 'dark';
export type Look = 'quiet' | 'mono';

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
  | 'terminal'
  | 'files'
  | 'search'
  | 'browser'
  | 'computer'
  | 'image'
  | 'tool'
  | 'ask'
  | 'reasoning'
  | 'group'
  | 'generic'
  | 'integration'
  | 'plain'
  | 'error'
  | 'waiting'
  | 'running';

export type FileTileKind =
  | 'code'
  | 'html'
  | 'svg'
  | 'image'
  | 'markdown'
  | 'pdf'
  | 'csv'
  | 'binary';

export type BotColorKey =
  | 'white'
  | 'violet'
  | 'green'
  | 'orange'
  | 'cyan'
  | 'blue'
  | 'yellow'
  | 'brown'
  | 'red'
  | 'magenta'
  | 'gray';

export type BotColors = {
  body: string;
  bubble: string;
  onBubble: string;
  eye: string;
};

export type SyntaxColors = {
  keyword: string;
  string: string;
  number: string;
  comment: string;
  fn: string;
};

export type GlassMaterial = {
  fill: string;
  border: string;
  lightVeil: string;
  androidDarkVeil: string;
  shadow: string;
};

/** React Native `boxShadow` strings mirroring Web --sh-* drop layers; rings are drawn as hairline borders. */
export type NativeShadows = {
  hair: string;
  card: string;
  pop: string;
  modal: string;
  sheet: string;
  composer: string;
};

export type NativeColors = {
  backdrop: string;
  canvas: string;
  sidebar: string;
  sidebarFill: string;
  sunken: string;
  raised: string;
  field: string;
  hover: string;
  active: string;
  ink: string;
  ink2: string;
  muted: string;
  subtle: string;
  line: string;
  lineStrong: string;
  hl: string;
  scrim: string;
  accent: string;
  accentInk: string;
  accentSoft: string;
  accentSoft2: string;
  accentLine: string;
  accentRing: string;
  success: string;
  successSoft: string;
  warn: string;
  warnSoft: string;
  warnInk: string;
  warnLine: string;
  danger: string;
  dangerInk: string;
  dangerSoft: string;
  dangerLine: string;
  codeBg: string;
  toastBg: string;
  toastInk: string;
  syntax: SyntaxColors;
  userFill: string;
  userInk: string;
  bubbleInFill: string;
  bubbleInRing: string;
  glass: GlassMaterial;
};

export type NativeRadius = {
  xs: number;
  sm: number;
  md: number;
  lg: number;
  xl: number;
  field: number;
  item: number;
  panel: number;
  dialog: number;
  composer: number;
  pill: number;
  bubble: number;
};

export type NativeControl = {
  row: number;
  rowLg: number;
  compact: number;
  normal: number;
  touch: number;
};

export type NativeSpace = {
  '1': number;
  '2': number;
  '3': number;
  '4': number;
  '5': number;
  '6': number;
  '8': number;
  msgGap: number;
};

export type NativeTypography = {
  ui: number;
  sm: number;
  xs: number;
  prose: number;
  proseLineHeight: number;
  weights: {
    normal: number;
    medium: number;
    heading: number;
    emphasis: number;
  };
  families: {
    ui: string;
    prose: string;
    mono: string;
    code: string;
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
    press: SpringConfig;
    menu: SpringConfig;
    settle: SpringConfig;
  };
};

export type NativeUserMessage = {
  padX: number;
  padY: number;
  radius: number;
  tailRadius: number;
  weight: number;
  maxWidth: number;
  align: string;
  fill: string;
  ink: string;
  ring: boolean;
  textBoost: number;
};

export type NativeLookFlags = {
  monoUi: boolean;
  accentMono: boolean;
  sidebarFlat: boolean;
  tileTint: number;
  density: number;
  fontScale: number;
  shadowK: number;
  lineA: number;
  botTint: boolean;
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
      normal: number;
      medium: number;
      heading: number;
      emphasis: number;
    };
  };
  springs: {
    press: SpringConfig;
    menu: SpringConfig;
    settle: SpringConfig;
  };
  palettes: Record<ThemeMode, Record<Look, NativePalette>>;
};

declare const tokens: NativeTokens;
export default tokens;
