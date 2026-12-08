import { colorScheme, platform, setColorScheme, setTheme, token, type Theme } from "nsh";
import nativeTokens from "../../shared/design/tokens.native.json";
import geist from "../assets/fonts/geist-variable.woff2";
import geistRegular from "../assets/fonts/Geist_400Regular.ttf";
import geistMedium from "../assets/fonts/Geist_500Medium.ttf";
import geistSemibold from "../assets/fonts/Geist_600SemiBold.ttf";
import monoRegular from "../assets/fonts/GeistMono_400Regular.ttf";
import monoMedium from "../assets/fonts/GeistMono_500Medium.ttf";
import monoSemibold from "../assets/fonts/GeistMono_600SemiBold.ttf";
import { isNativeMobile } from "../lib/displayPreferences";
import monoTheme from "./theme.json";

export type LookStyle = "mono" | "quiet";
export type AppearanceMode = "system" | "light" | "dark";
export type DensityMode = "compact" | "default" | "comfortable";

const WEB_MONO = "monospace";
const desktopMono = platform.os === "macos" ? "Menlo"
  : platform.os === "windows" ? "Consolas"
  : platform.os === "linux" ? "Liberation Mono"
  : WEB_MONO;
const legacySans = `${geist}, ui-sans-serif, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif`;
const mobileFonts = {
  mono: { regular: monoRegular, medium: monoMedium, semibold: monoSemibold },
  quiet: { regular: geistRegular, medium: geistMedium, semibold: geistSemibold },
};

export function uiFont(look: LookStyle, weight: keyof typeof mobileFonts.mono = "regular"): string {
  if (isNativeMobile) return mobileFonts[look][weight];
  return look === "mono" ? desktopMono : legacySans;
}

export const legacyPalette = (look: LookStyle) => nativeTokens.palettes[colorScheme()][look];

export interface OchiRadiusScale {
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly xl: number;
  readonly field: number;
  readonly item: number;
  readonly panel: number;
  readonly dialog: number;
  readonly composer: number;
  readonly bubble: number;
  readonly pill: number;
}

export interface OchiMotionTokens {
  readonly fast: number;
  readonly base: number;
  readonly slow: number;
  readonly slower: number;
  readonly easeOut: [number, number, number, number];
  readonly pressSpring: { readonly stiffness: number; readonly damping: number; readonly mass: number };
  readonly menuSpring: { readonly stiffness: number; readonly damping: number; readonly mass: number };
  readonly settleSpring: { readonly stiffness: number; readonly damping: number; readonly mass: number };
}

export interface OchiLookMetrics {
  readonly look: LookStyle;
  readonly density: number;
  readonly monoUi: boolean;
  readonly sidebarFlat: boolean;
  readonly botTint: boolean;
  readonly radius: OchiRadiusScale;
  readonly controlHeight: { readonly compact: number; readonly normal: number; readonly touch: number };
  readonly fontSize: { readonly ui: number; readonly sm: number; readonly xs: number; readonly prose: number };
  readonly proseLineHeight: number;
  readonly motion: OchiMotionTokens;
}

function legacyMotion(look: LookStyle): OchiMotionTokens {
  const { fast, base, slow, slower, easeOut, springs } = nativeTokens.palettes.light[look].motion;
  return {
    fast, base, slow, slower,
    easeOut: [easeOut[0], easeOut[1], easeOut[2], easeOut[3]],
    pressSpring: springs.press,
    menuSpring: springs.menu,
    settleSpring: springs.settle,
  };
}

const monoRadius = isNativeMobile ? nativeTokens.palettes.light.mono.radius : {
  xs: 1.2, sm: 2.1, md: 3, lg: 4.2, xl: 6, field: 3, item: 3,
  panel: 4.2, dialog: 6, composer: 6, bubble: 6, pill: 999,
};

export const LOOK_METRICS: Record<LookStyle, OchiLookMetrics> = {
  mono: {
    look: "mono",
    density: 0.92,
    monoUi: true,
    sidebarFlat: true,
    botTint: false,
    radius: monoRadius,
    controlHeight: { compact: 29, normal: 33, touch: 44 },
    fontSize: { ui: 12.96, sm: 12, xs: 11.04, prose: 14.88 },
    proseLineHeight: 1.68,
    motion: legacyMotion("mono"),
  },
  quiet: {
    look: "quiet",
    density: 1,
    monoUi: false,
    sidebarFlat: false,
    botTint: true,
    radius: {
      xs: 4,
      sm: 7,
      md: 10,
      lg: 14,
      xl: 20,
      field: 10,
      item: 10,
      panel: 14,
      dialog: 20,
      composer: 20,
      bubble: isNativeMobile ? 20 : 16,
      pill: 999,
    },
    controlHeight: { compact: 32, normal: 36, touch: 44 },
    fontSize: { ui: 13.5, sm: 12.5, xs: 11.5, prose: 15.5 },
    proseLineHeight: 1.68,
    motion: legacyMotion("quiet"),
  },
};

/**
 * Quiet look theme definition matching `web/src/design/tokens.json` and
 * `shared/design/tokens.native.json` (warm cool-tinted neutrals, soft cobalt
 * accent fill, tinted per-family tool tiles, rounded radii, proportional UI).
 */
export const QUIET_THEME: Theme = {
  cssVars: {
    theme: {
      ...monoTheme.cssVars.theme,
      radius: "10px",
      "radius-xs": "4px",
      "radius-sm": "7px",
      "radius-md": "10px",
      "radius-lg": "14px",
      "radius-xl": "20px",
      "radius-field": "10px",
      "radius-item": "10px",
      "radius-panel": "14px",
      "radius-dialog": "20px",
      "radius-composer": "20px",
      "radius-bubble": "20px",
      "radius-pill": "999px",
      "font-ui": "Geist, system-ui, sans-serif",
      "font-prose": "Geist, system-ui, sans-serif",
    },
    light: {
      ...monoTheme.cssVars.light,
      background: "#feffff",
      foreground: "#151619",
      card: "#ffffff",
      "card-foreground": "#151619",
      popover: "#ffffff",
      "popover-foreground": "#151619",
      primary: "#2c6be7",
      "primary-foreground": "#fcfcfc",
      secondary: "#f0f2f7",
      "secondary-foreground": "#151619",
      muted: "#f0f2f7",
      "muted-foreground": "#6d6f72",
      accent: "rgba(44, 107, 231, 0.1)",
      "accent-foreground": "#2c6be7",
      border: "rgba(21, 22, 25, 0.085)",
      input: "rgba(21, 22, 25, 0.17)",
      ring: "rgba(44, 107, 231, 0.38)",
      sidebar: "#f3f6fa",
      "sidebar-foreground": "#151619",
      "sidebar-primary": "#2c6be7",
      "sidebar-primary-foreground": "#fcfcfc",
      "sidebar-accent": "rgba(21, 22, 25, 0.05)",
      "sidebar-accent-foreground": "#151619",
      "sidebar-border": "rgba(21, 22, 25, 0.085)",
      "sidebar-ring": "rgba(44, 107, 231, 0.38)",

      backdrop: "#eef0f4",
      canvas: "#feffff",
      sunken: "#f0f2f7",
      raised: "#ffffff",
      field: "#ffffff",
      hover: "rgba(21, 22, 25, 0.05)",
      active: "rgba(21, 22, 25, 0.085)",
      ink: "#151619",
      "ink-2": "#414246",
      subtle: "#9c9ea2",
      "line-strong": "rgba(21, 22, 25, 0.17)",
      "accent-soft": "rgba(44, 107, 231, 0.1)",
      "accent-soft-2": "rgba(44, 107, 231, 0.16)",
      "accent-line": "rgba(44, 107, 231, 0.32)",
      "warning-ink": "#a16d1f",

      "code-bg": "#f2f4f9",
      "toast-bg": "#191b1d",
      "toast-foreground": "#f8f8f8",
      "user-bubble": "#2c6be7",
      "user-bubble-foreground": "#fcfcfc",
      "bot-bubble": "#eef0f4",
      "bot-bubble-ring": "transparent",

      "tile-terminal-bg": "#e1f7e7",
      "tile-terminal-fg": "#007840",
      "tile-files-bg": "#fceedb",
      "tile-files-fg": "#8c5600",
      "tile-search-bg": "#e0f3ff",
      "tile-search-fg": "#0068a7",
      "tile-browser-bg": "#dbf6fd",
      "tile-browser-fg": "#00728a",
      "tile-computer-bg": "#f3ecff",
      "tile-computer-fg": "#6f4fa1",
      "tile-image-bg": "#ffe9f5",
      "tile-image-fg": "#954074",
      "tile-tool-bg": "#e5f1ff",
      "tile-tool-fg": "#3860ac",
      "tile-ask-bg": "#ffecdc",
      "tile-ask-fg": "#964e00",
      "tile-running-bg": "rgba(44, 107, 231, 0.1)",
      "tile-running-fg": "#2c6be7",
    },
    dark: {
      ...monoTheme.cssVars.dark,
      background: "#101114",
      foreground: "#f2f3f5",
      card: "#191b1d",
      "card-foreground": "#f2f3f5",
      popover: "#191b1d",
      "popover-foreground": "#f2f3f5",
      primary: "#68a1ff",
      "primary-foreground": "#090d16",
      secondary: "#191b1d",
      "secondary-foreground": "#f2f3f5",
      muted: "#191b1d",
      "muted-foreground": "#97989b",
      accent: "rgba(104, 161, 255, 0.14)",
      "accent-foreground": "#68a1ff",
      border: "rgba(255, 255, 255, 0.08)",
      input: "rgba(255, 255, 255, 0.16)",
      ring: "rgba(104, 161, 255, 0.38)",
      sidebar: "#0a0b0e",
      "sidebar-foreground": "#f2f3f5",
      "sidebar-primary": "#68a1ff",
      "sidebar-primary-foreground": "#090d16",
      "sidebar-accent": "rgba(255, 255, 255, 0.055)",
      "sidebar-accent-foreground": "#f2f3f5",
      "sidebar-border": "rgba(255, 255, 255, 0.08)",
      "sidebar-ring": "rgba(104, 161, 255, 0.38)",

      backdrop: "#050608",
      canvas: "#101114",
      sunken: "#0a0b0e",
      raised: "#191b1d",
      field: "#191b1d",
      ink: "#f2f3f5",
      "ink-2": "#c3c4c6",
      subtle: "#68696b",
      "line-strong": "rgba(255, 255, 255, 0.16)",
      "accent-soft": "rgba(104, 161, 255, 0.1)",
      "accent-soft-2": "rgba(104, 161, 255, 0.16)",
      "accent-line": "rgba(104, 161, 255, 0.32)",
      "warning-ink": "#f1c37b",

      "code-bg": "#090a0d",
      "toast-bg": "#f0f2f6",
      "toast-foreground": "#121212",
      "user-bubble": "#68a1ff",
      "user-bubble-foreground": "#090d16",
      "bot-bubble": "#252629",
      "bot-bubble-ring": "transparent",

      "tile-terminal-bg": "rgba(159, 221, 179, 0.1684)",
      "tile-terminal-fg": "#91dbab",
      "tile-files-bg": "rgba(237, 196, 140, 0.1684)",
      "tile-files-fg": "#eebe7c",
      "tile-search-bg": "rgba(156, 210, 255, 0.1684)",
      "tile-search-fg": "#8fceff",
      "tile-browser-bg": "rgba(135, 218, 238, 0.1684)",
      "tile-browser-fg": "#73d8f0",
      "tile-computer-bg": "rgba(212, 191, 252, 0.1684)",
      "tile-computer-fg": "#d1b9ff",
      "tile-image-bg": "rgba(245, 182, 216, 0.1684)",
      "tile-image-fg": "#f7add6",
      "tile-tool-bg": "rgba(173, 204, 255, 0.1684)",
      "tile-tool-fg": "#a4c8ff",
      "tile-ask-bg": "rgba(245, 192, 146, 0.1684)",
      "tile-ask-fg": "#f7b983",
      "tile-running-bg": "rgba(104, 161, 255, 0.1)",
      "tile-running-fg": "#68a1ff",
    },
  },
};

function platformTheme(base: Theme, look: LookStyle): Theme {
  const radius = LOOK_METRICS[look].radius;
  const sizeTokens = Object.fromEntries(Object.entries(radius).map(([name, value]) => [`radius-${name}`, `${value}px`]));
  return {
    cssVars: {
      ...base.cssVars,
      light: !isNativeMobile && look === "mono"
        ? { ...base.cssVars.light, sunken: "#f3f3f3" }
        : base.cssVars.light,
      theme: {
        ...base.cssVars.theme,
        ...sizeTokens,
        radius: `${radius.md}px`,
        "font-sans": uiFont(look),
        "font-ui": uiFont(look),
        "font-mono": uiFont("mono"),
        "font-prose": isNativeMobile ? uiFont("quiet") : legacySans,
      },
    },
  };
}

export const MONO_THEME = platformTheme(monoTheme, "mono");
const quietPlatformTheme = platformTheme(QUIET_THEME, "quiet");

/** Applies the chosen Ochi look (`"mono"` or `"quiet"`) to NSH's live token system. */
export function applyLook(look: LookStyle): void {
  setTheme(look === "quiet" ? quietPlatformTheme : MONO_THEME);
}

/** Applies the chosen appearance (`"system"`, `"light"`, `"dark"`) natively. */
export function applyAppearance(appearance: AppearanceMode): void {
  setColorScheme(appearance);
}

export type BotColorKey =
  | "white"
  | "violet"
  | "green"
  | "orange"
  | "cyan"
  | "blue"
  | "yellow"
  | "brown"
  | "red"
  | "magenta"
  | "gray";

/** Resolves semantic body and eye colors for a Bot color key via NSH tokens. */
export function botTokenColors(colorKey: string): { body: string; eye: string } {
  const key = (
    [
      "white",
      "violet",
      "green",
      "orange",
      "cyan",
      "blue",
      "yellow",
      "brown",
      "red",
      "magenta",
      "gray",
    ].includes(colorKey)
      ? colorKey
      : "blue"
  ) as BotColorKey;
  return {
    body: token(`bot-${key}` as keyof import("nsh").Tokens) as string,
    eye: token(`bot-${key}-eye` as keyof import("nsh").Tokens) as string,
  };
}

/** Resolves semantic tile background and foreground colors for a tool family. */
export function toolTileTokens(
  family: string,
  state?: "running" | "error" | "waiting" | "done" | "cancelled",
): { bg: string; fg: string } {
  if (state === "error") {
    return {
      bg: token("danger-soft"),
      fg: token("destructive"),
    };
  }
  if (state === "waiting") {
    return {
      bg: token("warning-soft"),
      fg: token("warning-ink"),
    };
  }
  if (state === "running") {
    return {
      bg: token("tile-running-bg"),
      fg: token("tile-running-fg"),
    };
  }
  switch (family) {
    case "terminal":
      return { bg: token("tile-terminal-bg"), fg: token("tile-terminal-fg") };
    case "files":
      return { bg: token("tile-files-bg"), fg: token("tile-files-fg") };
    case "search":
      return { bg: token("tile-search-bg"), fg: token("tile-search-fg") };
    case "browser":
      return { bg: token("tile-browser-bg"), fg: token("tile-browser-fg") };
    case "computer":
      return { bg: token("tile-computer-bg"), fg: token("tile-computer-fg") };
    case "image":
      return { bg: token("tile-image-bg"), fg: token("tile-image-fg") };
    case "ask":
      return { bg: token("tile-ask-bg"), fg: token("tile-ask-fg") };
    default:
      return { bg: token("tile-tool-bg"), fg: token("tile-tool-fg") };
  }
}
