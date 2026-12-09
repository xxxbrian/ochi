import {
  colorScheme,
  nativeComponent,
  platform,
  type NativeComponentRef,
} from "nsh";
import { Switch as BaseSwitch } from "nsh/base";
import { IosSwitch } from "ochi/core";
import { activeLook } from "../lib/state";
import { LOOK_METRICS, legacyPalette } from "../theme/looks";

export const IOS_SWITCH_COMPONENT = "ochi.iosSwitch";
export const DEFAULT_SWITCH_SCALE = 0.65;

export interface SwitchPalette {
  onTintColor: string;
  offTintColor: string;
  thumbTintColor: string;
}

export interface NativeComputerSwitchProps {
  /** Authoritative controlled on/off state. */
  checked: boolean;
  /** Disables user interaction and reflects disabled state natively. */
  disabled?: boolean;
  /** Accessible name (dynamically updated on UISwitch / BaseSwitch when locale or state changes). */
  accessibilityLabel: string;
  /** Optional accessible hint (e.g. single-use computer permission hint). */
  accessibilityHint?: string;
  /** Test identifier (`accessibilityIdentifier` on UIKit `UISwitch`, `testID` on `BaseSwitch`). */
  testID?: string;
  /** Visual scale of the UIKit `UISwitch` inside its 44x44 touch target (default `0.65`). */
  scale?: number;
  /** Controlled toggle handler invoked with the requested next boolean value. */
  onChange: (checked: boolean) => void;
}

interface IosSwitchNativeProps {
  checked: boolean;
  disabled: boolean;
  label: string;
  hint: string;
  testId: string;
  scale: number;
  onTintColor: string;
  offTintColor: string;
  thumbTintColor: string;
}

interface IosSwitchNativeEvents {
  change: { checked: boolean };
}

const IosSwitchNative = nativeComponent<IosSwitchNativeProps, IosSwitchNativeEvents>(
  IOS_SWITCH_COMPONENT,
  {
    props: [
      "checked",
      "disabled",
      "label",
      "hint",
      "testId",
      "scale",
      "onTintColor",
      "offTintColor",
      "thumbTintColor",
    ],
    events: ["change"],
  },
);

/**
 * Canonical switch track/thumb palette matching Ochi Expo `e2f363ed`
 * (`mobile/src/ui/Primitives.tsx` `switchPalette`), preserving high contrast
 * across Mono/Quiet and Light/Dark themes.
 */
export function resolveSwitchPalette(
  checked: boolean,
  isAndroid = platform.os === "android",
): SwitchPalette {
  const dark = colorScheme() === "dark";
  const colors = legacyPalette(activeLook()).colors;
  // Android renders active tracks semi-transparently, so an accentInk black thumb in Dark Mono blends into dark cards.
  const onThumb =
    dark && (isAndroid || colors.accent !== colors.ink)
      ? colors.ink
      : colors.accentInk;
  const offThumb = dark ? colors.ink2 : colors.raised;
  return {
    onTintColor: colors.accent,
    offTintColor: colors.lineStrong,
    thumbTintColor: checked ? onThumb : offThumb,
  };
}

/**
 * Returns `true` only on real iOS / iPadOS runtimes where `ochi-client-nshm`
 * registered the UIKit `ochi.iosSwitch` native component.
 *
 * Returns `false` on Android/desktop/web and in headless `nsh test` runs
 * (even when `platform: "ios"` is simulated), triggering the `BaseSwitch` fallback.
 */
export function isNativeIosSwitchAvailable(): boolean {
  if (platform.os !== "ios") return false;
  try {
    return typeof IosSwitch?.available === "function" && IosSwitch.available();
  } catch {
    return false;
  }
}

/**
 * Composer computer-permission switch:
 * - On iOS / iPadOS (real UIKit host): genuine `UISwitch` scaled to `0.65`
 *   inside a `44x44` hit target, with native VoiceOver traits/values and
 *   controlled state synchronization.
 * - On Android, desktop, web, and headless `nsh test`: existing `BaseSwitch`.
 */
export function NativeComputerSwitch(props: NativeComputerSwitchProps) {
  const isAndroid = platform.os === "android";
  const palette = () => resolveSwitchPalette(props.checked, isAndroid);

  if (isNativeIosSwitchAvailable()) {
    let switchRef: NativeComponentRef | undefined;

    return (
      <IosSwitchNative
        ref={(node) => {
          switchRef = node;
        }}
        accessible={false}
        class="w-11 h-11"
        style={{ width: 44, height: 44 }}
        checked={props.checked}
        disabled={Boolean(props.disabled)}
        label={props.accessibilityLabel}
        hint={props.accessibilityHint ?? ""}
        testId={props.testID ?? ""}
        scale={props.scale ?? DEFAULT_SWITCH_SCALE}
        onTintColor={palette().onTintColor}
        offTintColor={palette().offTintColor}
        thumbTintColor={palette().thumbTintColor}
        onChange={(data) => {
          const next = Boolean(data?.checked);
          if (props.disabled || next === props.checked) {
            switchRef?.command("sync", { checked: props.checked });
            return;
          }
          props.onChange(next);
          if (props.checked !== next) {
            switchRef?.command("sync", { checked: props.checked });
          }
        }}
      />
    );
  }

  return (
    <BaseSwitch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      class="w-11 h-11 items-center justify-center disabled:opacity-45"
      // Android uses the Settings geometry (42x24 track, 20px thumb, 2px inset); a scaled-down
      // track/thumb without inset rendered as a crescent (off) or an overhanging thumb (on).
      trackClass={isAndroid ? "w-[42px] h-6 p-0.5" : "w-10 h-[19px]"}
      trackStyle={{
        borderRadius: LOOK_METRICS[activeLook()].radius.pill,
        justifyContent: "center",
        backgroundColor: props.checked ? palette().onTintColor : palette().offTintColor,
      }}
      thumbClass={
        isAndroid
          ? "size-5 translate-x-0 rounded-(--radius-pill) checked:translate-x-[18px] transition-transform"
          : "w-[23px] h-[15px] rounded-(--radius-pill) translate-x-0.5 checked:translate-x-[15px] transition-transform"
      }
      thumbStyle={{ backgroundColor: palette().thumbTintColor }}
      onChange={({ checked }) => props.onChange(checked)}
    />
  );
}
