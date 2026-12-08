import {
  Animated,
  AnimatedValue,
  Easing,
  Overlay,
  Text,
  View,
  cleanup,
  effect,
  reduceMotion,
  signal,
  token,
  type JSX,
  type ViewStyle,
} from "nsh";
import {
  Button as BaseButton,
  Checkbox as BaseCheckbox,
  Input as BaseInput,
  Select as BaseSelect,
  Switch as BaseSwitch,
  Tab as BaseTab,
  Tabs as BaseTabs,
  Toast as BaseToast,
  ToastManager,
  ToastStack as BaseToastStack,
  type InputProps as BaseInputProps,
  type SelectItem,
  type ToastEntry,
} from "nsh/base";
import { Icon, type IconName, type IconTone } from "./Icon";

export const sectionDividerClass = "border-t border-border first:border-t-0";

// ── Button ───────────────────────────────────────────────────────────────────

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps {
  label?: string;
  /** Progressive label shown while `loading` is true (e.g. "Saving..."). */
  loadingLabel?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  trailingIcon?: IconName;
  /** Only refresh/sync/check icons may turn while loading per Ochi design spec. */
  turnIconOnLoad?: boolean;
  disabled?: boolean;
  loading?: boolean;
  selected?: boolean;
  fullWidth?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
  style?: ViewStyle;
  onPress?: () => void;
  children?: JSX.Element;
}

const BUTTON_VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary:
    "bg-primary hover:bg-primary/90 active:bg-primary/85 border border-transparent",
  secondary:
    "bg-secondary hover:bg-hover active:bg-active border border-border",
  outline:
    "bg-transparent hover:bg-hover active:bg-active border border-border",
  ghost:
    "bg-transparent hover:bg-hover active:bg-active border border-transparent",
  danger:
    "bg-destructive hover:bg-destructive/90 active:bg-destructive/85 border border-transparent",
};

const BUTTON_SIZE_CLASS: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 gap-1.5",
  md: "h-8 px-3 gap-2",
  lg: "h-10 px-4 gap-2",
};

function buttonTextTone(variant: ButtonVariant): { textClass: string; iconTone: IconTone } {
  switch (variant) {
    case "primary":
      return { textClass: "text-primary-foreground", iconTone: "primaryForeground" };
    case "danger":
      return { textClass: "text-destructive-foreground", iconTone: "primaryForeground" };
    default:
      return { textClass: "text-foreground", iconTone: "foreground" };
  }
}

/**
 * Ochi primary/secondary/outline/ghost/danger button built on `nsh/base` `Button`.
 * Never shows a generic spinner: while `loading`, keeps its icon, disables press,
 * switches to `loadingLabel`, and glides a bottom hairline progress bar.
 */
export function Button(props: ButtonProps) {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  const isDisabled = () => Boolean(props.disabled || props.loading);
  const progressX = new AnimatedValue(-0.35);

  effect(() => {
    if (!props.loading || reduceMotion()) {
      progressX.set(0);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(progressX, {
          toValue: 1,
          duration: 1100,
          easing: Easing.inOut(Easing.cubic),
        }),
        Animated.timing(progressX, {
          toValue: -0.35,
          duration: 0,
        }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  });

  const barLeft = progressX.interpolate({
    inputRange: [-0.35, 1],
    outputRange: [-60, 180],
  });

  const displayLabel = () => (props.loading && props.loadingLabel ? props.loadingLabel : props.label);

  return (
    <BaseButton
      disabled={isDisabled()}
      busy={Boolean(props.loading)}
      selected={props.selected}
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? displayLabel()}
      onPress={() => {
        if (!isDisabled()) props.onPress?.();
      }}
      class={`relative overflow-hidden flex-row items-center justify-center rounded-(--radius-field) transition-colors disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring ${BUTTON_VARIANT_CLASS[variant()]} ${BUTTON_SIZE_CLASS[size()]} ${props.fullWidth ? "w-full" : ""} ${props.class ?? ""}`}
      style={props.style}
    >
      <If when={props.icon}>
        {(ic) => (
          <Icon
            name={ic()}
            size={size() === "sm" ? 13 : 15}
            tone={buttonTextTone(variant()).iconTone}
          />
        )}
      </If>
      <If when={displayLabel()}>
        {(lbl) => (
          <Text
            class={`font-medium ${size() === "sm" ? "text-xs" : "text-[13px]"} ${buttonTextTone(variant()).textClass}`}
          >
            {lbl()}
          </Text>
        )}
      </If>
      {props.children}
      <If when={props.trailingIcon}>
        {(ic) => (
          <Icon
            name={ic()}
            size={size() === "sm" ? 13 : 14}
            tone={buttonTextTone(variant()).iconTone}
          />
        )}
      </If>
      <If when={props.loading}>
        <View
          class="absolute bottom-0 left-0 right-0 h-[2px] overflow-hidden"
          style={{ backgroundColor: token("accent-soft") }}
        >
          <View
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              width: reduceMotion() ? "100%" : 56,
              backgroundColor:
                variant() === "primary" || variant() === "danger"
                  ? token("primary-foreground")
                  : token("primary"),
              transform: reduceMotion() ? undefined : [{ translateX: barLeft }],
            }}
          />
        </View>
      </If>
    </BaseButton>
  );
}

// ── IconButton ───────────────────────────────────────────────────────────────

export interface IconButtonProps {
  icon: IconName;
  accessibilityLabel: string;
  variant?: "ghost" | "secondary" | "primary" | "danger";
  size?: "sm" | "md" | "lg";
  selected?: boolean;
  disabled?: boolean;
  loading?: boolean;
  testID?: string;
  class?: string;
  style?: ViewStyle;
  onPress?: () => void;
}

const ICON_BTN_DIM: Record<"sm" | "md" | "lg", { box: string; icon: number }> = {
  sm: { box: "w-7 h-7", icon: 14 },
  md: { box: "w-8 h-8", icon: 16 },
  lg: { box: "w-10 h-10", icon: 18 },
};

export function IconButton(props: IconButtonProps) {
  const variant = () => props.variant ?? "ghost";
  const sz = () => ICON_BTN_DIM[props.size ?? "md"];
  const tone = (): IconTone => {
    if (variant() === "primary" || variant() === "danger") return "primaryForeground";
    if (props.selected) return "primary";
    return "ink2";
  };

  return (
    <BaseButton
      disabled={Boolean(props.disabled || props.loading)}
      busy={Boolean(props.loading)}
      selected={props.selected}
      hitSlop={6}
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`items-center justify-center rounded-(--radius-item) transition-colors disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-ring ${sz().box} ${BUTTON_VARIANT_CLASS[variant()]} ${props.selected ? "bg-active" : ""} ${props.class ?? ""}`}
      style={props.style}
    >
      <Icon name={props.icon} size={sz().icon} tone={tone()} />
    </BaseButton>
  );
}

// ── InputField ───────────────────────────────────────────────────────────────

export interface InputFieldProps extends Omit<BaseInputProps, "class" | "style"> {
  label?: string;
  description?: string;
  error?: string | null;
  leadingIcon?: IconName;
  trailing?: JSX.Element;
  class?: string;
  inputClass?: string;
  style?: ViewStyle;
}

export function InputField(props: InputFieldProps) {
  const hasError = () => Boolean(props.error);
  return (
    <View class={`gap-1.5 ${props.class ?? ""}`} style={props.style}>
      <If when={props.label}>
        {(lbl) => <Text class="text-xs font-medium text-ink-2">{lbl()}</Text>}
      </If>
      <View
        class={`flex-row items-center gap-2 rounded-(--radius-field) bg-field border px-2.5 transition-colors focus-within:border-ring ${hasError() ? "border-destructive" : "border-input"} ${props.multiline ? "py-2 items-start" : "h-9"}`}
      >
        <If when={props.leadingIcon}>
          {(ic) => <Icon name={ic()} size={15} tone="muted" />}
        </If>
        <BaseInput
          value={props.value}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          masked={props.masked}
          keyboardType={props.keyboardType}
          returnKeyType={props.returnKeyType}
          autoCapitalize={props.autoCapitalize}
          autoCorrect={props.autoCorrect}
          multiline={props.multiline}
          maxLength={props.maxLength}
          readonly={props.readonly}
          submitBehavior={props.submitBehavior}
          autoFocus={props.autoFocus}
          autoComplete={props.autoComplete}
          accessibilityLabel={props.accessibilityLabel ?? props.label}
          testID={props.testID}
          onChange={props.onChange}
          onSubmit={props.onSubmit}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          onPaste={props.onPaste}
          class={`flex-1 text-[13px] text-foreground ${props.inputClass ?? ""}`}
          style={{ placeholderColor: token("subtle") }}
        />
        {props.trailing}
      </View>
      <If when={props.error}>
        {(err) => <Text class="text-xs text-destructive">{err()}</Text>}
      </If>
      <If when={!props.error && props.description}>
        <Text class="text-xs text-muted-foreground">{props.description}</Text>
      </If>
    </View>
  );
}

// ── Card & Divider ───────────────────────────────────────────────────────────

export interface CardProps {
  variant?: "raised" | "sunken" | "outline";
  padding?: "none" | "sm" | "md" | "lg";
  class?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}

const CARD_BG: Record<"raised" | "sunken" | "outline", string> = {
  raised: "bg-raised border border-border",
  sunken: "bg-sunken border border-border",
  outline: "bg-transparent border border-border",
};

const CARD_PAD: Record<"none" | "sm" | "md" | "lg", string> = {
  none: "",
  sm: "p-2.5",
  md: "p-3.5",
  lg: "p-5",
};

export function Card(props: CardProps) {
  return (
    <View
      class={`rounded-(--radius-panel) ${CARD_BG[props.variant ?? "raised"]} ${CARD_PAD[props.padding ?? "md"]} ${props.class ?? ""}`}
      style={props.style}
    >
      {props.children}
    </View>
  );
}

export function Divider(props: { vertical?: boolean; class?: string; style?: ViewStyle }) {
  return (
    <View
      class={`${props.vertical ? "w-px self-stretch" : "h-px w-full"} bg-border ${props.class ?? ""}`}
      style={props.style}
    />
  );
}

// ── Badge & StatusPill ───────────────────────────────────────────────────────

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface BadgeProps {
  label: string;
  tone?: BadgeTone;
  icon?: IconName;
  class?: string;
  style?: ViewStyle;
}

const BADGE_CLASS: Record<BadgeTone, string> = {
  neutral: "bg-sunken border border-border",
  accent: "bg-accent-soft border border-accent-line",
  success: "bg-success-soft border border-transparent",
  warning: "bg-warning-soft border border-warning-line",
  danger: "bg-danger-soft border border-danger-line",
};

const BADGE_TEXT_CLASS: Record<BadgeTone, string> = {
  neutral: "text-ink-2",
  accent: "text-primary",
  success: "text-success",
  warning: "text-warning-ink",
  danger: "text-destructive",
};

export function Badge(props: BadgeProps) {
  const tone = () => props.tone ?? "neutral";
  return (
    <View
      class={`flex-row items-center gap-1 rounded-(--radius-pill) px-2 py-0.5 ${BADGE_CLASS[tone()]} ${props.class ?? ""}`}
      style={props.style}
    >
      <If when={props.icon}>
        {(ic) => (
          <Icon
            name={ic()}
            size={11}
            tone={
              tone() === "danger"
                ? "destructive"
                : tone() === "warning"
                  ? "warning"
                  : tone() === "success"
                    ? "success"
                    : tone() === "accent"
                      ? "primary"
                      : "ink2"
            }
          />
        )}
      </If>
      <Text class={`text-[11px] font-medium ${BADGE_TEXT_CLASS[tone()]}`}>{props.label}</Text>
    </View>
  );
}

export interface StatusPillProps {
  label: string;
  tone?: BadgeTone;
  pulsing?: boolean;
  icon?: IconName;
  class?: string;
}

/**
 * Status pill with a pulsing semantic dot (static under reduced motion).
 */
export function StatusPill(props: StatusPillProps) {
  const tone = () => props.tone ?? "accent";
  const pulseOpacity = new AnimatedValue(1);

  effect(() => {
    if (!props.pulsing || reduceMotion()) {
      pulseOpacity.set(1);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseOpacity, { toValue: 0.35, duration: 700, easing: Easing.inOut(Easing.sin) }),
        Animated.timing(pulseOpacity, { toValue: 1, duration: 700, easing: Easing.inOut(Easing.sin) }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  });

  const dotColor = () => {
    switch (tone()) {
      case "success":
        return token("success");
      case "warning":
        return token("warning");
      case "danger":
        return token("destructive");
      case "neutral":
        return token("muted-foreground");
      default:
        return token("primary");
    }
  };

  return (
    <View
      class={`flex-row items-center gap-1.5 rounded-(--radius-pill) px-2.5 py-1 ${BADGE_CLASS[tone()]} ${props.class ?? ""}`}
    >
      <If
        when={props.icon}
        else={
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 999,
              backgroundColor: dotColor(),
              opacity: props.pulsing ? pulseOpacity : 1,
            }}
          />
        }
      >
        {(ic) => <Icon name={ic()} size={12} color={dotColor()} />}
      </If>
      <Text class={`text-[11px] font-medium ${BADGE_TEXT_CLASS[tone()]}`}>{props.label}</Text>
    </View>
  );
}

// ── EmptyState, Skeleton & LoadingDots ───────────────────────────────────────

export interface EmptyStateProps {
  icon?: IconName;
  title: string;
  description?: string;
  action?: JSX.Element;
  class?: string;
}

export function EmptyState(props: EmptyStateProps) {
  return (
    <View class={`items-center justify-center px-6 py-10 gap-2.5 ${props.class ?? ""}`}>
      <If when={props.icon}>
        {(ic) => (
          <View class="w-10 h-10 rounded-(--radius-panel) bg-sunken border border-border items-center justify-center">
            <Icon name={ic()} size={18} tone="muted" />
          </View>
        )}
      </If>
      <Text class="text-sm font-medium text-foreground text-center">{props.title}</Text>
      <If when={props.description}>
        {(desc) => (
          <Text class="text-xs text-muted-foreground text-center max-w-[320px]">{desc()}</Text>
        )}
      </If>
      <If when={props.action}>
        <View class="mt-2">{props.action}</View>
      </If>
    </View>
  );
}

export function Skeleton(props: { width?: number | string; height?: number; rounded?: "sm" | "md" | "pill"; class?: string }) {
  const pulse = new AnimatedValue(0.65);

  effect(() => {
    if (reduceMotion()) {
      pulse.set(0.75);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 850, easing: Easing.inOut(Easing.sin) }),
        Animated.timing(pulse, { toValue: 0.55, duration: 850, easing: Easing.inOut(Easing.sin) }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  });

  const radiusClass =
    props.rounded === "pill"
      ? "rounded-(--radius-pill)"
      : props.rounded === "sm"
        ? "rounded-(--radius-sm)"
        : "rounded-(--radius-md)";

  return (
    <View
      class={`bg-sunken ${radiusClass} ${props.class ?? ""}`}
      style={{
        width: props.width as ViewStyle["width"],
        height: props.height ?? 14,
        opacity: pulse,
      }}
    />
  );
}

export function SkeletonRow(props: { lines?: number; avatar?: boolean; class?: string }) {
  return (
    <View class={`flex-row items-center gap-3 py-2 ${props.class ?? ""}`}>
      <If when={props.avatar}>
        <Skeleton width={32} height={32} rounded="pill" />
      </If>
      <View class="flex-1 gap-1.5">
        <Skeleton width="58%" height={13} rounded="sm" />
        <If when={(props.lines ?? 2) > 1}>
          <Skeleton width="38%" height={11} rounded="sm" />
        </If>
      </View>
    </View>
  );
}

/**
 * Three fading dots for "Load more/earlier" and sidebar running indicators
 * (static under reduced motion).
 */
export function LoadingDots(props: { label?: string; size?: number; class?: string }) {
  const d0 = new AnimatedValue(0.35);
  const d1 = new AnimatedValue(0.35);
  const d2 = new AnimatedValue(0.35);

  effect(() => {
    if (reduceMotion()) {
      d0.set(0.8);
      d1.set(0.8);
      d2.set(0.8);
      return;
    }
    const wave = (v: AnimatedValue, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(v, { toValue: 1, duration: 360, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(v, { toValue: 0.3, duration: 540, easing: Easing.inOut(Easing.sin) }),
          Animated.delay(Math.max(0, 360 - delay)),
        ]),
      );
    const a0 = wave(d0, 0);
    const a1 = wave(d1, 140);
    const a2 = wave(d2, 280);
    a0.start();
    a1.start();
    a2.start();
    return () => {
      a0.stop();
      a1.stop();
      a2.stop();
    };
  });

  const dotSize = props.size ?? 4;
  return (
    <View class={`flex-row items-center gap-1.5 ${props.class ?? ""}`}>
      <If when={props.label}>
        {(lbl) => <Text class="text-xs text-muted-foreground">{lbl()}</Text>}
      </If>
      <View class="flex-row items-center gap-1">
        {[d0, d1, d2].map((val) => (
          <View
            style={{
              width: dotSize,
              height: dotSize,
              borderRadius: 999,
              backgroundColor: token("muted-foreground"),
              opacity: val,
            }}
          />
        ))}
      </View>
    </View>
  );
}

// ── Selection Controls (Switch, Checkbox, Segmented, Select) ─────────────────

export interface SwitchControlProps {
  checked: boolean;
  label?: string;
  description?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
  class?: string;
}

export function SwitchControl(props: SwitchControlProps) {
  return (
    <BaseSwitch
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={({ checked }) => props.onChange(checked)}
      class={`flex-row items-center gap-2.5 disabled:opacity-45 ${props.class ?? ""}`}
      trackClass="w-9 h-5 rounded-(--radius-pill) bg-border p-0.5 justify-center transition-colors checked:bg-primary"
      thumbClass="w-4 h-4 rounded-(--radius-pill) bg-raised transition-transform checked:translate-x-4"
    >
      <If when={props.label || props.description}>
        <View class="flex-1 gap-0.5">
          <If when={props.label}>
            {(lbl) => <Text class="text-[13px] text-foreground">{lbl()}</Text>}
          </If>
          <If when={props.description}>
            {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
          </If>
        </View>
      </If>
    </BaseSwitch>
  );
}

export interface CheckboxControlProps {
  checked: boolean;
  indeterminate?: boolean;
  label?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
  class?: string;
}

/** Ochi designed check control (never a raw native browser checkbox). */
export function CheckboxControl(props: CheckboxControlProps) {
  return (
    <BaseCheckbox
      checked={props.checked}
      indeterminate={props.indeterminate}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={({ checked }) => props.onChange(checked)}
      class={`flex-row items-center gap-2 disabled:opacity-45 ${props.class ?? ""}`}
      indicatorClass="w-4 h-4 rounded-(--radius-xs) border border-line-strong bg-field items-center justify-center transition-colors checked:bg-primary checked:border-primary indeterminate:bg-primary indeterminate:border-primary"
      indicator={
        <If
          when={props.indeterminate}
          else={
            <If when={props.checked}>
              <Icon name="check" size={11} tone="primaryForeground" strokeWidth={2.5} />
            </If>
          }
        >
          <Icon name="minus" size={11} tone="primaryForeground" strokeWidth={2.5} />
        </If>
      }
    >
      <If when={props.label}>
        {(lbl) => <Text class="text-[13px] text-foreground">{lbl()}</Text>}
      </If>
    </BaseCheckbox>
  );
}

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  icon?: IconName;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  accessibilityLabel?: string;
  onChange: (value: T) => void;
  class?: string;
  compact?: { width: number; tabMinHeight: number; fontSize: number };
}

export function SegmentedControl<T extends string = string>(props: SegmentedControlProps<T>) {
  return (
    <BaseTabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      class={`flex-row items-center rounded-(--radius-field) bg-sunken border border-border p-0.5 ${props.class ?? ""}`}
      indicatorClass="inset-y-0.5 rounded-(--radius-sm) bg-raised border border-border"
      style={props.compact ? {
        width: props.compact.width,
        alignItems: "stretch",
        borderWidth: 0,
        boxShadow: [{ x: 0, y: 0, spread: 1, color: token("border"), inset: true }],
      } : undefined}
    >
      {props.options.map((opt) => (
        <BaseTab
          selected={props.value === opt.value}
          disabled={opt.disabled}
          onPress={() => props.onChange(opt.value)}
          class="flex-1 flex-row items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-(--radius-sm) disabled:opacity-40"
          style={props.compact ? {
            flexBasis: 0, minWidth: 0, minHeight: props.compact.tabMinHeight, paddingHorizontal: 4, paddingVertical: 0,
          } : undefined}
        >
          <If when={opt.icon}>
            {(ic) => (
              <Icon
                name={ic()}
                size={13}
                tone={props.value === opt.value ? "foreground" : "muted"}
              />
            )}
          </If>
          <Text
            class={`text-xs font-medium ${props.value === opt.value ? "text-foreground" : "text-muted-foreground"}`}
            style={props.compact ? { fontSize: props.compact.fontSize, lineHeight: props.compact.fontSize * 1.5, textAlign: "center", flexShrink: 1 } : undefined}
          >
            {opt.label}
          </Text>
        </BaseTab>
      ))}
    </BaseTabs>
  );
}

export interface SelectControlProps {
  items: SelectItem[];
  value: string | null;
  placeholder?: string;
  label?: string;
  searchable?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  onChange: (value: string | null) => void;
  class?: string;
  triggerStyle?: ViewStyle;
}

export function SelectControl(props: SelectControlProps) {
  const selectedLabel = () =>
    props.items.find((it) => it.value === props.value)?.title ?? props.placeholder ?? "";

  return (
    <View class={`gap-1.5 ${props.class ?? ""}`}>
      <If when={props.label}>
        {(lbl) => <Text class="text-xs font-medium text-ink-2">{lbl()}</Text>}
      </If>
      <BaseSelect
        items={props.items}
        value={props.value}
        placeholder={props.placeholder}
        searchable={props.searchable}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        onChange={({ value }) => props.onChange(value)}
        trigger={
          <View class="h-9 flex-row items-center justify-between gap-2 rounded-(--radius-field) bg-field border border-input px-3" style={props.triggerStyle}>
            <Text
              class={`flex-1 text-[13px] truncate ${props.value ? "text-foreground" : "text-subtle"}`}
            >
              {selectedLabel()}
            </Text>
            <Icon name="chevron-down" size={14} tone="muted" />
          </View>
        }
        popupClass="rounded-(--radius-panel) bg-popover border border-border p-1"
        listClass="max-h-64"
        itemClass="flex-row items-center justify-between px-2.5 py-2 rounded-(--radius-item) hover:bg-hover focus:bg-hover selected:bg-accent-soft text-[13px] text-popover-foreground"
        groupClass="px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
      />
    </View>
  );
}

// ── Toast Host & Imperative Toast API ────────────────────────────────────────

export interface ToastPayload {
  id?: string;
  title: string;
  description?: string;
  tone?: "default" | "success" | "warning" | "danger";
  durationMs?: number;
}

const toastManager = new ToastManager();
const toastEntries = signal<ToastEntry[]>([], { equals: false });
let toastSeq = 0;
let toastTimer: number | undefined;
let toastPaused = false;

function syncToasts() {
  toastManager.advance(toastPaused);
  const current = toastManager.entries();
  toastEntries.set(current);
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  if (current.length > 0) {
    toastTimer = setTimeout(syncToasts, 150);
  }
}

/** Shows a toast notification inside the global `ToastHost`. */
export function toast(payload: ToastPayload): string {
  const id = payload.id ?? `ochi-toast-${++toastSeq}`;
  toastManager.push(id, payload, {
    timeout: payload.durationMs ?? 3600,
  });
  syncToasts();
  return id;
}

export function dismissToast(id: string): void {
  toastManager.dismiss(id);
  syncToasts();
}

/** Mount once near the root of the app shell to display toasts. */
export function ToastHost() {
  cleanup(() => {
    if (toastTimer !== undefined) {
      clearTimeout(toastTimer);
      toastTimer = undefined;
    }
  });

  return (
    <If when={toastEntries().length > 0}>
      <Overlay class="absolute bottom-4 right-4 left-4 items-end" style={{ pointerEvents: "box-none" }}>
        <BaseToastStack
          placement="bottomRight"
          class="w-full max-w-[360px]"
          onExpandedChange={({ expanded }) => {
            toastPaused = expanded;
            syncToasts();
          }}
          onCancel={() => {
            const items = toastEntries();
            const newest = items[items.length - 1];
            if (newest) dismissToast(newest.id);
          }}
        >
          <Each of={toastEntries()} key={(e) => e.id}>
            {(entry) => {
              const data = () => entry().value as ToastPayload;
              const tone = () => data()?.tone ?? "default";
              return (
                <BaseToast
                  transitionStatus={entry().status}
                  accessibilityLabel={data()?.title}
                  onDismissRequest={() => dismissToast(entry().id)}
                  class="flex-row items-center gap-2.5 rounded-(--radius-panel) bg-toast-bg px-3.5 py-2.5 border border-border transition-all"
                  startingClass="opacity-0 translate-y-2"
                  endingClass="opacity-0 translate-x-6"
                >
                  <If when={tone() !== "default"}>
                    <Icon
                      name={
                        tone() === "success"
                          ? "check"
                          : tone() === "warning"
                            ? "alert-triangle"
                            : "alert-circle"
                      }
                      size={15}
                      tone={
                        tone() === "success"
                          ? "success"
                          : tone() === "warning"
                            ? "warning"
                            : "destructive"
                      }
                    />
                  </If>
                  <View class="flex-1 gap-0.5">
                    <Text class="text-[13px] font-medium text-toast-foreground">
                      {data()?.title ?? ""}
                    </Text>
                    <If when={data()?.description}>
                      {(desc) => (
                        <Text class="text-xs text-toast-foreground/80">{desc()}</Text>
                      )}
                    </If>
                  </View>
                </BaseToast>
              );
            }}
          </Each>
        </BaseToastStack>
      </Overlay>
    </If>
  );
}
