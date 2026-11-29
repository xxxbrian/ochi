import { errorForDisplay, errorText, type DisplayError } from "../lib/errors";
import { t, useI18n } from "../lib/i18n";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
  type PressableProps,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import {
  Brain,
  Check,
  ChevronRight,
  CircleUserRound,
  Contrast,
  Cpu,
  Download,
  LogOut,
  Languages,
  Minus,
  Monitor,
  Moon,
  Plus,
  Puzzle,
  Shield,
  ShieldCheck,
  Sun,
  type LucideIcon,
} from "lucide-react-native";
import { router } from "expo-router";
import { brand } from "../../brand.config";
import { getAPIBaseURL, isConfiguredAPIBaseURL } from "../lib/api";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { tokens, type Look, type ThemeMode } from "../lib/theme";
import type { Density } from "../lib/appearancePrefs";
import { useApp, useTheme } from "../providers/AppProvider";
import {
  SettingsHeader,
  SettingsPage,
  settingsStyles,
} from "../components/SettingsChrome";
import { ErrorBanner, SavedChip } from "../ui/Primitives";

/* ---- shared settings building blocks ------------------------------------------------------------------------------
   Every colour, radius, font and spacing value comes from the resolved token palette, so Quiet and Mono (and the text
   size / density preferences) reach settings without any component knowing a look's name. */

type TextTone = "ink" | "ink2" | "muted" | "subtle";
type TextScale = "body" | "ui" | "sm" | "xs";

export function SText({
  tone = "ink",
  size = "ui",
  weight = "regular",
  mono = false,
  style,
  ...props
}: TextProps & {
  tone?: TextTone;
  size?: TextScale;
  weight?: "regular" | "medium" | "semibold";
  mono?: boolean;
}) {
  const { resolvedTheme: rt } = useTheme();
  const fontSize =
    size === "body"
      ? rt.scaledType.prose
      : size === "ui"
        ? rt.scaledType.ui
        : size === "sm"
          ? rt.scaledType.sm
          : rt.scaledType.xs;
  const family = mono
    ? weight === "regular"
      ? rt.fonts.monoRegular
      : weight === "medium"
        ? rt.fonts.monoMedium
        : rt.fonts.monoSemibold
    : rt.uiFonts[weight];
  return (
    <Text
      {...props}
      style={[
        {
          color: rt.colors[tone],
          fontSize,
          lineHeight: Math.round(fontSize * 1.4),
          fontFamily: family,
        },
        style,
      ]}
    />
  );
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/** A pressable that settles with the token press spring (static under reduced motion). */
export function PressScale({
  style,
  pressedScale = 0.97,
  onPressIn,
  onPressOut,
  ...props
}: Omit<PressableProps, "style"> & {
  style?: StyleProp<ViewStyle>;
  pressedScale?: number;
}) {
  const { resolvedTheme: rt } = useTheme();
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const motion = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  const settle = (value: number) => {
    scale.value = reduced ? 1 : withSpring(value, rt.motion.springs.press);
  };
  return (
    <AnimatedPressable
      {...props}
      onPressIn={(event) => {
        settle(pressedScale);
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        settle(1);
        onPressOut?.(event);
      }}
      style={[style, motion]}
    />
  );
}

/** Drives an inline "Saved" confirmation: visible for `duration`, kept mounted briefly longer so it can fade out. */
export function useSavedFlash(duration = 1500) {
  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmount = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (hide.current) clearTimeout(hide.current);
      if (unmount.current) clearTimeout(unmount.current);
    },
    [],
  );
  const { resolvedTheme: rt } = useTheme();
  const linger = rt.motion.slow + 120;
  const flash = useCallback(() => {
    if (hide.current) clearTimeout(hide.current);
    if (unmount.current) clearTimeout(unmount.current);
    setMounted(true);
    setVisible(true);
    hide.current = setTimeout(() => setVisible(false), duration);
    unmount.current = setTimeout(() => setMounted(false), duration + linger);
  }, [duration, linger]);
  return { visible, mounted, flash };
}

export function SettingsGroup({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <View
      style={[
        {
          backgroundColor: rt.colors.raised,
          borderRadius: rt.radius.panel,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: rt.colors.line,
          overflow: "hidden",
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function SettingsSection({
  title,
  note,
  children,
  style,
}: {
  title?: string;
  note?: string;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <View style={[{ marginTop: rt.space["6"] }, style]}>
      {title ? (
        <SText
          tone="muted"
          size="sm"
          weight="medium"
          accessibilityRole="header"
          style={{
            paddingHorizontal: rt.space["4"],
            marginBottom: rt.space["2"],
          }}
        >
          {title}
        </SText>
      ) : null}
      {children}
      {note ? (
        <SText
          tone="muted"
          size="sm"
          style={{
            paddingHorizontal: rt.space["4"],
            marginTop: rt.space["2"],
          }}
        >
          {note}
        </SText>
      ) : null}
    </View>
  );
}

export function SettingsRow({
  icon: Icon,
  title,
  desc,
  detail,
  onPress,
  selected,
  last = false,
  children,
  footer,
}: {
  icon?: LucideIcon;
  title: string;
  desc?: string;
  /** Muted trailing text, or a node such as a value pill. */
  detail?: ReactNode;
  onPress?: () => void;
  /** When set the row is a radio option; the selected one shows a check instead of a chevron. */
  selected?: boolean;
  last?: boolean;
  /** Trailing control, right-aligned in the row. */
  children?: ReactNode;
  /** Full-width content under the row (sliders, segmented controls, progress). */
  footer?: ReactNode;
}) {
  const { resolvedTheme: rt } = useTheme();
  const radio = selected !== undefined;
  const iconSize = Math.round(rt.scaledType.prose + 5);
  const content = (
    <>
      <View style={[styles.rowMain, { gap: rt.space["3"] }]}>
        {Icon ? (
          <Icon size={iconSize} color={rt.colors.muted} strokeWidth={1.8} />
        ) : null}
        <View style={[styles.rowText, { gap: rt.space["1"] }]}>
          <SText size="body">{title}</SText>
          {desc ? (
            <SText tone="muted" size="sm">
              {desc}
            </SText>
          ) : null}
        </View>
        {detail !== undefined && detail !== null ? (
          typeof detail === "string" ? (
            <SText tone="muted" size="ui" numberOfLines={1} style={styles.rowDetail}>
              {detail}
            </SText>
          ) : (
            detail
          )
        ) : null}
        {children}
        {radio ? (
          selected ? (
            <Check size={iconSize - 2} color={rt.colors.ink} strokeWidth={2} />
          ) : null
        ) : onPress ? (
          <ChevronRight size={iconSize - 3} color={rt.colors.subtle} />
        ) : null}
      </View>
      {footer ? <View style={{ marginTop: rt.space["3"] }}>{footer}</View> : null}
    </>
  );
  const frame = {
    minHeight: rt.scaledControl.rowLg,
    paddingHorizontal: rt.space["4"],
    paddingVertical: rt.space["3"],
    justifyContent: "center",
    ...(last
      ? null
      : {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: rt.colors.line,
        }),
  } as const;
  return onPress ? (
    <Pressable
      accessibilityRole={radio ? "radio" : "button"}
      accessibilityLabel={title}
      accessibilityHint={desc}
      accessibilityValue={typeof detail === "string" ? { text: detail } : undefined}
      accessibilityState={radio ? { checked: selected } : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        frame,
        pressed && { backgroundColor: rt.colors.hover },
      ]}
    >
      {content}
    </Pressable>
  ) : (
    <View style={frame}>{content}</View>
  );
}

/** Compact bordered action used in rows ("Export", "Reset", "Set as default"). */
export function SettingsButton({
  label,
  icon: Icon,
  onPress,
  disabled = false,
}: {
  label: string;
  icon?: LucideIcon;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <PressScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: rt.space["2"],
        minHeight: rt.scaledControl.normal,
        paddingHorizontal: rt.space["3"],
        borderRadius: rt.radius.md,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: rt.colors.lineStrong,
        backgroundColor: rt.colors.hover,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      {Icon ? <Icon size={14} color={rt.colors.ink} strokeWidth={1.9} /> : null}
      <SText size="ui" weight="medium">
        {label}
      </SText>
    </PressScale>
  );
}

/* ---- Settings hub -------------------------------------------------------------------------------------------------- */

export function SettingsScreen() {
  useI18n();
  const { user, theme, signOut, language, preferredModel } = useApp();
  const { resolvedTheme: rt } = useTheme();
  const [error, setError] = useState<DisplayError>("");
  const server = getAPIBaseURL();
  return (
    <SettingsPage>
      <SettingsHeader title={t("settings.title")} root />
      <ScrollView contentContainerStyle={settingsStyles.content}>
        <SettingsGroup>
          <View
            style={[
              styles.account,
              { gap: rt.space["4"], padding: rt.space["5"] },
            ]}
          >
            <View
              style={[
                styles.avatar,
                {
                  backgroundColor: rt.colors.hover,
                  borderRadius: rt.radius.pill,
                },
              ]}
            >
              <SText size="body" weight="medium" style={{ fontSize: rt.scaledType.prose * 1.5 }}>
                {user?.display_name?.slice(0, 1) || brand.displayName[0]}
              </SText>
            </View>
            <View style={{ flex: 1, gap: rt.space["1"] }}>
              <SText size="body" weight="medium" numberOfLines={1}>
                {user?.display_name || user?.username || brand.displayName}
              </SText>
              <SText tone="muted" size="ui" numberOfLines={1}>
                @{user?.username}
              </SText>
            </View>
            <CircleUserRound size={22} color={rt.colors.muted} strokeWidth={1.6} />
          </View>
        </SettingsGroup>

        <SettingsSection title={t("settings.app")}>
          <SettingsGroup>
            <SettingsRow
              icon={Languages}
              title={t("settings.language")}
              detail={
                language === "system"
                  ? t("settings.languageSystem")
                  : language === "en"
                    ? "English"
                    : language === "zh-TW"
                      ? "繁體中文"
                      : "简体中文"
              }
              onPress={() => router.push("/settings/language")}
            />
            <SettingsRow
              icon={theme === "dark" ? Moon : theme === "light" ? Sun : Contrast}
              title={t("settings.appearance")}
              detail={
                theme === "system"
                  ? t("settings.system")
                  : theme === "dark"
                    ? t("settings.dark")
                    : t("settings.light")
              }
              onPress={() => router.push("/settings/appearance")}
            />
            <SettingsRow
              icon={Cpu}
              title={t("settings.models")}
              detail={preferredModel?.name}
              onPress={() => router.push("/settings/models")}
            />
            <SettingsRow
              icon={Puzzle}
              title={t("plugin.title")}
              onPress={() => router.push("/settings/plugins")}
            />
            <SettingsRow
              icon={Download}
              title={t("updates.title")}
              onPress={() => router.push("/settings/updates")}
              last
            />
          </SettingsGroup>
        </SettingsSection>

        <SettingsSection title={t("settings.sec.yourData")}>
          <SettingsGroup>
            <SettingsRow
              icon={Brain}
              title={t("memory.title")}
              onPress={() => router.push("/settings/memories")}
            />
            <SettingsRow
              icon={ShieldCheck}
              title={t("settings.data")}
              onPress={() => router.push("/settings/data")}
              last
            />
          </SettingsGroup>
        </SettingsSection>

        <SettingsSection title={t("settings.accountSection")}>
          <SettingsGroup>
            {user?.role === "admin" && (
              <SettingsRow
                icon={Shield}
                title={t("admin.title")}
                onPress={() => router.push("/admin")}
              />
            )}
            <SettingsRow
              icon={Monitor}
              title={t("settings.server")}
              detail={
                isConfiguredAPIBaseURL(server)
                  ? new URL(server).host
                  : t("settings.notConfigured")
              }
              last
            />
          </SettingsGroup>
        </SettingsSection>

        {error ? (
          <ErrorBanner
            message={errorText(error)}
            style={{ marginTop: rt.space["4"] }}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            Alert.alert(t("account.signOutConfirm"), undefined, [
              { text: t("common.cancel"), style: "cancel" },
              {
                text: t("account.signOut"),
                style: "destructive",
                onPress: () =>
                  void signOut()
                    .then(() => router.replace("/login"))
                    .catch((reason) =>
                      setError(errorForDisplay(reason, "error.signOut")),
                    ),
              },
            ])
          }
          style={({ pressed }) => [
            styles.logout,
            {
              gap: rt.space["2"],
              minHeight: rt.scaledControl.touch,
              marginTop: rt.space["3"],
              borderRadius: rt.radius.md,
              backgroundColor: pressed ? rt.colors.hover : undefined,
            },
          ]}
        >
          <LogOut size={17} color={rt.colors.muted} />
          <SText tone="muted" size="ui">
            {t("account.signOut")}
          </SText>
        </Pressable>
      </ScrollView>
    </SettingsPage>
  );
}

/* ---- Appearance ---------------------------------------------------------------------------------------------------- */

/** A miniature chat drawn only from the palette it previews: sidebar, assistant lines, user bubble and composer. */
function Mini({ mode, previewLook }: { mode: ThemeMode; previewLook: Look }) {
  const palette = tokens.palettes[mode][previewLook];
  const c = palette.colors;
  return (
    <View
      pointerEvents="none"
      style={[styles.miniRoot, { backgroundColor: c.canvas }]}
    >
      <View
        style={[
          styles.miniSide,
          { backgroundColor: c.sidebar, borderRightColor: c.line },
        ]}
      />
      <View style={styles.miniMain}>
        {(["36%", "78%", "56%"] as const).map((width) => (
          <View
            key={width}
            style={[
              styles.miniBar,
              {
                width,
                backgroundColor: c.lineStrong,
                borderRadius: palette.radius.xs,
              },
            ]}
          />
        ))}
        <View
          style={[
            styles.miniUser,
            { backgroundColor: c.userFill, borderRadius: palette.radius.sm },
          ]}
        />
        <View style={styles.miniSpacer} />
        <View
          style={[
            styles.miniInput,
            {
              backgroundColor: c.field,
              borderColor: c.lineStrong,
              borderRadius: palette.radius.md,
            },
          ]}
        >
          <View
            style={[
              styles.miniSend,
              { backgroundColor: c.accent, borderRadius: palette.radius.xs },
            ]}
          />
        </View>
      </View>
    </View>
  );
}

/** Half light, half dark: "follow the system" shown as the two themes meeting in one tile. */
function SystemMini({ previewLook }: { previewLook: Look }) {
  const [width, setWidth] = useState(0);
  return (
    <View
      style={StyleSheet.absoluteFill}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <Mini mode="light" previewLook={previewLook} />
      <View style={[styles.systemHalf, { width: width / 2 }]}>
        <View style={[styles.systemInner, { width }]}>
          <Mini mode="dark" previewLook={previewLook} />
        </View>
      </View>
    </View>
  );
}

function ChoiceCard({
  label,
  selected,
  onPress,
  children,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const { resolvedTheme: rt } = useTheme();
  return (
    <PressScale
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={{ flex: 1, gap: rt.space["2"] }}
    >
      <View
        style={[
          styles.choicePreview,
          { borderRadius: rt.radius.lg, backgroundColor: rt.colors.sunken },
        ]}
      >
        {children}
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: rt.radius.lg,
              borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
              borderColor: selected ? rt.colors.accent : rt.colors.lineStrong,
            },
          ]}
        />
      </View>
      <View style={[styles.choiceLabel, { gap: rt.space["2"] }]}>
        <SText
          size="ui"
          weight={selected ? "medium" : "regular"}
          tone={selected ? "ink" : "muted"}
          numberOfLines={1}
        >
          {label}
        </SText>
        <View
          style={[
            styles.tick,
            {
              borderRadius: rt.radius.pill,
              backgroundColor: selected ? rt.colors.accent : "transparent",
              borderWidth: selected ? 0 : StyleSheet.hairlineWidth,
              borderColor: rt.colors.lineStrong,
            },
          ]}
        >
          {selected ? (
            <Check size={9} strokeWidth={3} color={rt.colors.accentInk} />
          ) : null}
        </View>
      </View>
    </PressScale>
  );
}

const TEXT_STEPS = [85, 90, 95, 100, 105, 110, 115, 120, 125] as const;

/** `-` / stepped bar / `+`: every step is directly tappable, and the bar's staircase grows with the size. */
function TextSizeControl({
  value,
  onChange,
}: {
  value: number;
  onChange: (next: number) => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  const found = TEXT_STEPS.findIndex((step) => step === value);
  const index = found < 0 ? 3 : found;
  const stepButton = (direction: -1 | 1) => {
    const next = TEXT_STEPS[index + direction];
    const Icon = direction < 0 ? Minus : Plus;
    return (
      <PressScale
        accessibilityRole="button"
        accessibilityLabel={t("settings.textSizeValue", {
          value: next ?? value,
        })}
        accessibilityState={{ disabled: next === undefined }}
        disabled={next === undefined}
        onPress={() => next !== undefined && onChange(next)}
        style={{
          width: rt.scaledControl.touch,
          height: rt.scaledControl.touch,
          borderRadius: rt.radius.pill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: rt.colors.hover,
          opacity: next === undefined ? 0.35 : 1,
        }}
      >
        <Icon size={18} color={rt.colors.ink} strokeWidth={2} />
      </PressScale>
    );
  };
  return (
    <View style={[styles.sizeRow, { gap: rt.space["2"] }]}>
      {stepButton(-1)}
      <View
        accessible={false}
        accessibilityRole="adjustable"
        accessibilityLabel={t("settings.textSize")}
        accessibilityValue={{ min: TEXT_STEPS[0], max: TEXT_STEPS[TEXT_STEPS.length - 1], now: value, text: t("settings.textSizeValue", { value }) }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) => {
          const delta = event.nativeEvent.actionName === "increment" ? 1 : -1;
          const next = TEXT_STEPS[index + delta];
          if (next !== undefined) onChange(next);
        }}
        style={styles.sizeBars}
      >
        {TEXT_STEPS.map((step, position) => (
          <Pressable
            key={step}
            accessibilityRole="button"
            accessibilityLabel={t("settings.textSizeValue", { value: step })}
            accessibilityState={{ selected: position === index }}
            hitSlop={{ top: 10, bottom: 10, left: 2, right: 2 }}
            onPress={() => step !== value && onChange(step)}
            style={styles.sizeSlot}
          >
            <View
              style={{
                width: "100%",
                height: 6 + position * 1.5,
                borderRadius: rt.radius.xs,
                backgroundColor:
                  position <= index ? rt.colors.accent : rt.colors.lineStrong,
              }}
            />
          </Pressable>
        ))}
      </View>
      {stepButton(1)}
    </View>
  );
}

/** Segmented control whose raised thumb slides between options (snaps under reduced motion). */
function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  const { resolvedTheme: rt } = useTheme();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  const inset = rt.space["1"];
  const slot = width > 0 ? (width - inset * 2) / options.length : 0;
  const index = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const x = useSharedValue(0);
  const placed = useRef(false);
  useEffect(() => {
    if (!slot) return;
    const target = index * slot;
    if (!placed.current || reduced) {
      x.value = target;
      placed.current = true;
    } else {
      x.value = withSpring(target, rt.motion.springs.menu);
    }
  }, [index, slot, reduced, x, rt.motion.springs.menu]);
  const thumb = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }],
  }));
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{
        flexDirection: "row",
        padding: inset,
        borderRadius: rt.radius.lg,
        backgroundColor: rt.colors.sunken,
      }}
    >
      {slot > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: inset,
              bottom: inset,
              left: inset,
              width: slot,
              borderRadius: rt.radius.md,
              backgroundColor: rt.colors.raised,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: rt.colors.line,
              boxShadow: rt.shadow.card,
            },
            thumb,
          ]}
        />
      ) : null}
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: selected }}
            onPress={() => !selected && onChange(option.value)}
            style={{
              flex: 1,
              minHeight: rt.scaledControl.touch,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <SText
              size="ui"
              weight={selected ? "medium" : "regular"}
              tone={selected ? "ink" : "muted"}
              numberOfLines={1}
            >
              {option.label}
            </SText>
          </Pressable>
        );
      })}
    </View>
  );
}

export function AppearanceScreen() {
  useI18n();
  const {
    resolvedTheme: rt,
    dark,
    theme,
    look,
    density,
    textSize,
    reduceMotion,
    setTheme,
    setLook,
    setDensity,
    setTextSize,
    setReduceMotion,
  } = useTheme();
  const saved = useSavedFlash();
  const { flash } = saved;
  const commit = useCallback(
    (apply: () => void) => {
      apply();
      void haptics.select();
      flash();
    },
    [flash],
  );
  const mode: ThemeMode = dark ? "dark" : "light";
  const looks: readonly { value: Look; label: string }[] = [
    { value: "mono", label: t("settings.lookMono") },
    { value: "quiet", label: t("settings.lookQuiet") },
  ];
  return (
    <SettingsPage>
      <SettingsHeader
        title={t("settings.appearance")}
        right={
          <View style={styles.savedSlot}>
            <SavedChip visible={saved.visible} label={t("settings.saved")} />
          </View>
        }
      />
      <ScrollView contentContainerStyle={settingsStyles.content}>
        <SettingsSection title={t("settings.theme")}>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t("settings.theme")}
            style={[styles.choices, { gap: rt.space["3"] }]}
          >
            <ChoiceCard
              label={t("settings.system")}
              selected={theme === "system"}
              onPress={() => theme !== "system" && commit(() => setTheme("system"))}
            >
              <SystemMini previewLook={look} />
            </ChoiceCard>
            <ChoiceCard
              label={t("settings.light")}
              selected={theme === "light"}
              onPress={() => theme !== "light" && commit(() => setTheme("light"))}
            >
              <Mini mode="light" previewLook={look} />
            </ChoiceCard>
            <ChoiceCard
              label={t("settings.dark")}
              selected={theme === "dark"}
              onPress={() => theme !== "dark" && commit(() => setTheme("dark"))}
            >
              <Mini mode="dark" previewLook={look} />
            </ChoiceCard>
          </View>
        </SettingsSection>

        <SettingsSection title={t("settings.look")}>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t("settings.look")}
            style={[styles.choices, { gap: rt.space["3"] }]}
          >
            {looks.map((option) => (
              <ChoiceCard
                key={option.value}
                label={option.label}
                selected={look === option.value}
                onPress={() =>
                  look !== option.value && commit(() => setLook(option.value))
                }
              >
                <Mini mode={mode} previewLook={option.value} />
              </ChoiceCard>
            ))}
          </View>
        </SettingsSection>

        <SettingsSection title={t("settings.sec.display")}>
          <SettingsGroup>
            <SettingsRow
              title={t("settings.textSize")}
              desc={t("settings.textSizeHint")}
              detail={
                <View
                  style={[
                    styles.valuePill,
                    {
                      borderRadius: rt.radius.pill,
                      backgroundColor: rt.colors.hover,
                      paddingHorizontal: rt.space["3"],
                    },
                  ]}
                >
                  <SText size="ui" weight="medium" mono>
                    {t("settings.textSizeValue", { value: textSize })}
                  </SText>
                </View>
              }
              footer={
                <TextSizeControl
                  value={textSize}
                  onChange={(next) => commit(() => setTextSize(next))}
                />
              }
            />
            <SettingsRow
              title={t("settings.density")}
              desc={t("settings.densityHint")}
              footer={
                <Segmented<Density>
                  label={t("settings.density")}
                  value={density}
                  onChange={(next) => commit(() => setDensity(next))}
                  options={[
                    { value: "compact", label: t("settings.densityCompact") },
                    { value: "cozy", label: t("settings.densityCozy") },
                    { value: "roomy", label: t("settings.densityRoomy") },
                  ]}
                />
              }
            />
            <SettingsRow
              title={t("settings.reduceMotion")}
              desc={t("settings.reduceMotionHint")}
              last
            >
              <Switch
                accessibilityLabel={t("settings.reduceMotion")}
                value={reduceMotion}
                onValueChange={(next) => commit(() => setReduceMotion(next))}
                trackColor={{
                  false: rt.colors.lineStrong,
                  true: rt.colors.accent,
                }}
                ios_backgroundColor={rt.colors.lineStrong}
                thumbColor={reduceMotion ? rt.colors.accentInk : rt.colors.raised}
              />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      </ScrollView>
    </SettingsPage>
  );
}

/* ---- Language ------------------------------------------------------------------------------------------------------ */

export function LanguageScreen() {
  useI18n();
  const { language, selectLanguage } = useApp();
  const { resolvedTheme: rt } = useTheme();
  const [error, setError] = useState<DisplayError>("");
  const choices = [
    { value: "system", title: t("settings.languageSystem") },
    { value: "zh-CN", title: "简体中文" },
    { value: "zh-TW", title: "繁體中文" },
    { value: "en", title: "English" },
  ] as const;
  return (
    <SettingsPage>
      <SettingsHeader title={t("settings.language")} />
      <ScrollView contentContainerStyle={settingsStyles.content}>
        <SettingsGroup>
          {choices.map((choice, position) => (
            <SettingsRow
              key={choice.value}
              title={choice.title}
              selected={language === choice.value}
              last={position === choices.length - 1}
              onPress={() => {
                setError("");
                void haptics.select();
                void selectLanguage(choice.value).catch((reason: unknown) =>
                  setError(errorForDisplay(reason, "error.save")),
                );
              }}
            />
          ))}
        </SettingsGroup>
        {error ? (
          <ErrorBanner
            message={errorText(error)}
            style={{ marginTop: rt.space["4"] }}
          />
        ) : null}
      </ScrollView>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  account: { flexDirection: "row", alignItems: "center", minHeight: 96 },
  avatar: {
    width: 54,
    height: 54,
    alignItems: "center",
    justifyContent: "center",
  },
  logout: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "center",
    paddingHorizontal: 16,
  },
  rowMain: { flexDirection: "row", alignItems: "center" },
  rowText: { flex: 1 },
  rowDetail: { maxWidth: 160 },
  choices: { flexDirection: "row" },
  choicePreview: { height: 84, overflow: "hidden" },
  choiceLabel: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  tick: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  miniRoot: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, flexDirection: "row" },
  miniSide: { width: "24%", borderRightWidth: StyleSheet.hairlineWidth },
  miniMain: { flex: 1, padding: 7, gap: 5 },
  miniBar: { height: 4 },
  miniUser: { height: 9, width: "46%", alignSelf: "flex-end" },
  miniSpacer: { flex: 1 },
  miniInput: {
    height: 14,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    paddingHorizontal: 3,
  },
  miniSend: { width: 6, height: 6 },
  systemHalf: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    overflow: "hidden",
  },
  systemInner: { position: "absolute", top: 0, bottom: 0, right: 0 },
  sizeRow: { flexDirection: "row", alignItems: "center" },
  sizeBars: { flex: 1, flexDirection: "row", alignItems: "center" },
  sizeSlot: {
    flex: 1,
    height: 44,
    justifyContent: "center",
    paddingHorizontal: 1.5,
  },
  valuePill: { minHeight: 26, justifyContent: "center" },
  savedSlot: { position: "absolute", right: 0 },
});
