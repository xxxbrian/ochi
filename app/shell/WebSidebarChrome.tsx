import { Canvas, Path2D, Text, View, colorScheme, platform, reduceMotion, token, type TextStyle, type ViewStyle } from "nsh";
import { MenuItem } from "nsh/base";
import { Icon, type IconName } from "../ui/Icon";
import { activeLook, lookMetrics, preferences } from "../lib/state";
import { legacyPalette } from "../theme/looks";

const glyphs = {
  bot: ["M12 8V4H8", "M4 10a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z", "M2 14h2", "M20 14h2", "M9 13v2", "M15 13v2"],
  compose: ["M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7", "M16 3a2.12 2.12 0 0 1 3 3l-7.5 7.5L8 14l.5-3.5L16 3z"],
  schedule: ["M16 14v2l1 1", "M16 2v4", "M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5", "M3 10h5", "M8 2v4", "M22 16a6 6 0 1 1-12 0 6 6 0 0 1 12 0z"],
  chevrons: ["m7 10 5-5 5 5", "m7 14 5 5 5-5"],
  enter: ["m9 10-5 5 5 5", "M20 4v7a4 4 0 0 1-4 4H4"],
  language: ["m5 8 6 6", "m4 14 6-6 2-3", "M2 5h12", "M7 2h1", "m22 22-5-10-5 10", "M14 18h6"],
  message: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  pencil: ["M21.17 7.83a2 2 0 0 0-5-5L4 15l-1 6 6-1z", "m15 5 4 4"],
  pin: ["M12 17v5", "M5 17h14v-1.34a2 2 0 0 0-.59-1.42L15 11V7l1-1V4H8v2l1 1v4l-3.41 3.24A2 2 0 0 0 5 15.66z"],
  pinOff: ["M12 17v5", "M9 9v2l-3.41 3.24A2 2 0 0 0 5 15.66V17h12", "M8 4h8v2l-1 1v4l3.41 3.24a2 2 0 0 1 .59 1.42V17", "m2 2 20 20"],
  shieldCheck: ["M12 22c4-1.5 8-4.5 8-10V5l-8-3-8 3v7c0 5.5 4 8.5 8 10z", "m9 12 2 2 4-4"],
} as const;

export type WebSidebarGlyphName = keyof typeof glyphs;
const pathCache = new Map<WebSidebarGlyphName, Path2D[]>();

export function WebSidebarGlyph(props: { name: WebSidebarGlyphName; size?: number; color?: string }) {
  const size = () => props.size ?? 16;
  return <Canvas style={{ width: size(), height: size(), flexShrink: 0 }} draw={(ctx, bounds) => {
    let paths = pathCache.get(props.name);
    if (!paths) {
      paths = glyphs[props.name].map((path) => new Path2D(path));
      pathCache.set(props.name, paths);
    }
    const scale = Math.min(bounds.width || size(), bounds.height || size()) / 24;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.strokeStyle = props.color ?? token("muted-foreground");
    ctx.lineWidth = 1.7;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const path of paths) ctx.stroke(path);
    ctx.restore();
  }} />;
}

export const sidebarEase = () => `cubic-bezier(${lookMetrics().motion.easeOut.join(",")})` as const;
export const sidebarDensity = () => legacyPalette(activeLook()).flags.density;
export const sidebarRowHeight = () => 32 * sidebarDensity();
export const sidebarTouch = () => platform.os === "web" && !platform.desktop;
export const sidebarMenuHeight = () => sidebarTouch() ? 44 : 30 * sidebarDensity();
export const sidebarFont = (size: "ui" | "sm" | "xs" = "ui", boost = 0): TextStyle => {
  const fontSize = lookMetrics().fontSize[size] * preferences().ui.font_scale_pct / 100 + boost;
  return { fontFamily: token("font-ui"), fontSize, lineHeight: fontSize * 1.5 };
};
export const sidebarMotion = (speed: "fast" | "base" | "slow" | "slower") =>
  reduceMotion() || preferences().ui.reduced_motion ? 0 : lookMetrics().motion[speed];
export const sidebarFocus = (): ViewStyle => ({ outlineColor: token("ring"), outlineStyle: "solid", outlineWidth: 2, outlineOffset: -2 });

export function sidebarShadow(surface: "pop" | "modal") {
  const palette = legacyPalette(activeLook());
  const highlight = colorScheme() === "dark" ? `inset 0 1px 0 ${palette.colors.hl}, ` : "";
  return `0 0 0 1px ${palette.colors.lineStrong}, ${highlight}${palette.shadow[surface]}`;
}

export const sidebarPopupStyle = (): ViewStyle => ({
  boxShadow: sidebarShadow("pop"),
  backgroundColor: token("raised"),
  transitionProperty: "opacity, transform", transitionDuration: sidebarMotion("slow"), transitionTimingFunction: sidebarEase(),
});

export const sidebarPopupOffset = (top = false): ViewStyle => ({
  opacity: 0, transform: [{ translateY: top ? 4 : -4 }, { scale: 0.96 }],
});

export function WebSidebarKey(props: { children: string; style?: ViewStyle }) {
  return (
    <View importantForAccessibility="no-hide-descendants" class="bg-sunken border border-border shrink-0" style={{
      minWidth: 18, paddingHorizontal: 5, paddingVertical: 3, borderRadius: 5, alignItems: "center", ...props.style,
    }}>
      <Text class="font-mono text-muted-foreground" style={{ fontSize: 10.5, lineHeight: 10.5, fontWeight: "500" }}>{props.children}</Text>
    </View>
  );
}

export function WebSidebarMenuAction(props: { icon?: IconName; glyph?: WebSidebarGlyphName; label: string; danger?: boolean; onSelect: () => void }) {
  return <MenuItem onSelect={props.onSelect} destructive={props.danger}
    class="flex-row items-center rounded-(--radius-sm) px-[9px] gap-[9px] hover:bg-hover focus:bg-hover data-destructive:hover:bg-danger-soft"
    style={{ minHeight: sidebarMenuHeight() }}>
    <If when={props.glyph} else={<Icon name={props.icon ?? "info"} size={15} strokeWidth={1.7} tone={props.danger ? "destructive" : "muted"} />}>
      {(glyph) => <WebSidebarGlyph name={glyph()} size={15} />}
    </If>
    <Text class={props.danger ? "truncate text-destructive" : "truncate text-foreground"} style={{ ...sidebarFont() }}>{props.label}</Text>
  </MenuItem>;
}
