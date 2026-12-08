//! App-owned UIKit `UISwitch` native component for iOS / iPadOS.
//!
//! Exposes [`IosSwitch`] in `ochi/core` so TSX can detect whether the genuine
//! UIKit switch component was registered by the iOS host (false on non-iOS
//! platforms and in headless `nsh test` runs, which fall back to `BaseSwitch`).

use nsh_core::prelude::*;

/// Registered NSH native component name (`nativeComponent("ochi.iosSwitch", ...)`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code, reason = "the UIKit host's"))]
pub const IOS_SWITCH_COMPONENT: &str = "ochi.iosSwitch";

/// Visual scale matching Ochi's Expo Composer switch (`transform: [{ scale: 0.65 }]`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code, reason = "the UIKit host's"))]
pub const DEFAULT_SWITCH_SCALE: f64 = 0.65;

/// Minimum Apple HIG touch target around the scaled `UISwitch` (`44x44` pt).
#[cfg_attr(not(target_os = "ios"), allow(dead_code, reason = "the UIKit host's"))]
pub const HIT_TARGET_SIZE: f32 = 44.0;

/// Native availability bridge exported on `ochi/core` as `IosSwitch`.
#[module]
#[derive(Debug)]
pub struct IosSwitch;

#[module]
impl IosSwitch {
    /// Returns `true` only when running on iOS/iPadOS with the `ochi.iosSwitch`
    /// UIKit component registered by `#[native_components(ios)]`.
    pub fn available() -> bool {
        platform::available()
    }
}

/// Parses `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, `rgb(...)`, `rgba(...)`, or
/// `transparent` into clamped sRGB `(r, g, b, a)` channels in `0.0..=1.0`.
#[allow(dead_code)]
pub(crate) fn parse_css_color(raw: &str) -> Option<(f64, f64, f64, f64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("transparent") {
        return Some((0.0, 0.0, 0.0, 0.0));
    }
    if let Some(hex) = trimmed.strip_prefix('#') {
        let parse_byte = |slice: &str| {
            u8::from_str_radix(slice, 16)
                .ok()
                .map(|v| f64::from(v) / 255.0)
        };
        let parse_nibble = |ch: u8| {
            let nibble = match ch {
                b'0'..=b'9' => ch - b'0',
                b'a'..=b'f' => ch - b'a' + 10,
                b'A'..=b'F' => ch - b'A' + 10,
                _ => return None,
            };
            Some(f64::from(nibble * 17) / 255.0)
        };
        let bytes = hex.as_bytes();
        return match bytes.len() {
            3 => Some((
                parse_nibble(bytes[0])?,
                parse_nibble(bytes[1])?,
                parse_nibble(bytes[2])?,
                1.0,
            )),
            4 => Some((
                parse_nibble(bytes[0])?,
                parse_nibble(bytes[1])?,
                parse_nibble(bytes[2])?,
                parse_nibble(bytes[3])?,
            )),
            6 => Some((
                parse_byte(&hex[0..2])?,
                parse_byte(&hex[2..4])?,
                parse_byte(&hex[4..6])?,
                1.0,
            )),
            8 => Some((
                parse_byte(&hex[0..2])?,
                parse_byte(&hex[2..4])?,
                parse_byte(&hex[4..6])?,
                parse_byte(&hex[6..8])?,
            )),
            _ => None,
        };
    }

    let lower = trimmed.to_ascii_lowercase();
    let inner = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|s| s.strip_suffix(')'))?;
    let parts: Vec<&str> = inner
        .split(|c: char| c == ',' || c == '/' || c.is_ascii_whitespace())
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() != 3 && parts.len() != 4 {
        return None;
    }
    let parse_channel = |part: &str| -> Option<f64> {
        let value = if let Some(pct) = part.strip_suffix('%') {
            pct.parse::<f64>().ok()? / 100.0
        } else {
            part.parse::<f64>().ok()? / 255.0
        };
        value.is_finite().then(|| value.clamp(0.0, 1.0))
    };
    let parse_alpha = |part: &str| -> Option<f64> {
        let value = if let Some(pct) = part.strip_suffix('%') {
            pct.parse::<f64>().ok()? / 100.0
        } else {
            part.parse::<f64>().ok()?
        };
        value.is_finite().then(|| value.clamp(0.0, 1.0))
    };
    let r = parse_channel(parts[0])?;
    let g = parse_channel(parts[1])?;
    let b = parse_channel(parts[2])?;
    let a = if parts.len() == 4 {
        parse_alpha(parts[3])?
    } else {
        1.0
    };
    Some((r, g, b, a))
}

#[cfg(target_os = "ios")]
pub(crate) use platform::register_components;

#[cfg(not(target_os = "ios"))]
mod platform {
    pub(super) fn available() -> bool {
        false
    }
}

#[cfg(target_os = "ios")]
mod platform {
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
        sync::atomic::{AtomicBool, Ordering},
    };

    use nsh_core::JsonValue;
    use nsh_platform_ios::{ComponentContext, Components, NativeComponent};
    use objc2::{
        DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, sel,
    };
    use objc2_core_foundation::{CGAffineTransform, CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSObject, NSString};
    use objc2_ui_kit::{
        NSObjectUIAccessibility, UIAccessibilityIdentification, UIColor, UIControl,
        UIControlEvents, UIEvent, UIResponder, UISwitch, UISwitchStyle, UIView,
    };

    use super::{DEFAULT_SWITCH_SCALE, HIT_TARGET_SIZE, IOS_SWITCH_COMPONENT, parse_css_color};

    static REGISTERED: AtomicBool = AtomicBool::new(false);

    pub(super) fn available() -> bool {
        REGISTERED.load(Ordering::Relaxed)
    }

    /// Registers `ochi.iosSwitch` with `nsh-platform-ios`'s component registry.
    pub(crate) fn register_components(components: &Components) {
        REGISTERED.store(true, Ordering::Relaxed);
        components.register(
            IOS_SWITCH_COMPONENT,
            Rc::new(|context: ComponentContext| -> Box<dyn NativeComponent> {
                // SAFETY: `nsh-platform-ios` invokes `ComponentFactory` exclusively on
                // the main thread during `Mounter::apply_batch`.
                let mtm = MainThreadMarker::new()
                    .unwrap_or_else(|| unsafe { MainThreadMarker::new_unchecked() });
                Box::new(IosSwitchComponent::new(context, mtm))
            }),
        );
    }

    define_class!(
        /// `UISwitch` subclass whose touch hit area expands to match its `44x44`
        /// host container even while visually scaled to `0.65`.
        #[unsafe(super(UISwitch, UIControl, UIView, UIResponder, NSObject))]
        #[thread_kind = MainThreadOnly]
        struct OchiNativeSwitch;

        impl OchiNativeSwitch {
            #[unsafe(method(pointInside:withEvent:))]
            fn point_inside(&self, point: CGPoint, event: Option<&UIEvent>) -> bool {
                self.is_point_inside(point, event)
            }
        }
    );

    impl OchiNativeSwitch {
        fn is_point_inside(&self, point: CGPoint, event: Option<&UIEvent>) -> bool {
            // SAFETY: calling `UIView`'s superclass implementation on the main thread.
            let inside_self: bool =
                unsafe { msg_send![super(self), pointInside: point, withEvent: event] };
            if inside_self {
                return true;
            }
            if let Some(host) = self.superview() {
                let in_host = self.convertPoint_toView(point, Some(&host));
                let bounds = host.bounds();
                return in_host.x >= bounds.origin.x
                    && in_host.x <= bounds.origin.x + bounds.size.width
                    && in_host.y >= bounds.origin.y
                    && in_host.y <= bounds.origin.y + bounds.size.height;
            }
            false
        }
    }

    struct HostViewIvars {
        switch_view: RefCell<Option<Retained<OchiNativeSwitch>>>,
        scale: Cell<f64>,
    }

    define_class!(
        /// Untransformed `44x44` container owned by `ComponentHost`; centers and
        /// scales the inner `OchiNativeSwitch` on every layout pass without
        /// mixing `CGAffineTransform` with `ComponentHost`'s autoresizing frame.
        #[unsafe(super(UIView, UIResponder, NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = HostViewIvars]
        struct OchiSwitchHostView;

        impl OchiSwitchHostView {
            #[unsafe(method(layoutSubviews))]
            fn layout_subviews(&self) {
                // SAFETY: calling `UIView`'s superclass implementation on the main thread.
                let (): () = unsafe { msg_send![super(self), layoutSubviews] };
                self.layout_switch();
            }
        }
    );

    impl OchiSwitchHostView {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(HostViewIvars {
                switch_view: RefCell::new(None),
                scale: Cell::new(DEFAULT_SWITCH_SCALE),
            });
            let frame = CGRect::new(
                CGPoint::ZERO,
                CGSize::new(f64::from(HIT_TARGET_SIZE), f64::from(HIT_TARGET_SIZE)),
            );
            // SAFETY: `UIView`'s designated initializer on the main thread.
            let view: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: frame] };
            view.setBackgroundColor(Some(&UIColor::clearColor()));
            view.setClipsToBounds(false);
            view.setIsAccessibilityElement(false, mtm);
            view
        }

        fn set_scale(&self, scale: f64) {
            if (self.ivars().scale.get() - scale).abs() > f64::EPSILON {
                self.ivars().scale.set(scale);
                self.layout_switch();
            }
        }

        fn layout_switch(&self) {
            let Some(switch_view) = self.ivars().switch_view.borrow().clone() else {
                return;
            };
            let mut intrinsic = switch_view.intrinsicContentSize();
            if intrinsic.width <= 0.0 || intrinsic.height <= 0.0 {
                intrinsic = switch_view.sizeThatFits(CGSize::ZERO);
            }
            if intrinsic.width <= 0.0 || intrinsic.height <= 0.0 {
                intrinsic = CGSize::new(51.0, 31.0);
            }

            let bounds = self.bounds();
            let center = CGPoint::new(
                bounds.origin.x + bounds.size.width * 0.5,
                bounds.origin.y + bounds.size.height * 0.5,
            );
            let scale = self.ivars().scale.get();

            // UIKit requires setting `bounds` + `center` + `transform` rather than
            // `frame` whenever `transform` is non-identity.
            switch_view.setBounds(CGRect::new(CGPoint::ZERO, intrinsic));
            switch_view.setCenter(center);
            switch_view.setTransform(CGAffineTransform {
                a: scale,
                b: 0.0,
                c: 0.0,
                d: scale,
                tx: 0.0,
                ty: 0.0,
            });
            // Pill corner radius for `backgroundColor` (`ios_backgroundColor` parity)
            // without enabling `masksToBounds`, preserving UIKit shadows and Liquid Glass.
            switch_view.layer().setCornerRadius(intrinsic.height * 0.5);
        }
    }

    struct TargetIvars {
        context: ComponentContext,
        disabled: Rc<Cell<bool>>,
        updating: Rc<Cell<bool>>,
    }

    define_class!(
        /// Target-action receiver for `UIControlEvents::ValueChanged`.
        /// Holds no strong reference to the `UISwitch` or host view (no retain cycle).
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = TargetIvars]
        struct OchiSwitchTarget;

        impl OchiSwitchTarget {
            #[unsafe(method(handleValueChanged:))]
            fn handle_value_changed(&self, sender: &UISwitch) {
                if self.ivars().updating.get() || self.ivars().disabled.get() {
                    return;
                }
                let checked = sender.isOn();
                self.ivars()
                    .context
                    .emit("change", serde_json::json!({ "checked": checked }));
            }
        }
    );

    impl OchiSwitchTarget {
        fn new(
            context: ComponentContext,
            disabled: Rc<Cell<bool>>,
            updating: Rc<Cell<bool>>,
            mtm: MainThreadMarker,
        ) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(TargetIvars {
                context,
                disabled,
                updating,
            });
            // SAFETY: `NSObject`'s designated initializer on the main thread.
            unsafe { msg_send![super(this), init] }
        }
    }

    struct UpdatingGuard<'a>(&'a Cell<bool>);

    impl Drop for UpdatingGuard<'_> {
        fn drop(&mut self) {
            self.0.set(false);
        }
    }

    struct IosSwitchComponent {
        host: Retained<OchiSwitchHostView>,
        switch_view: Retained<OchiNativeSwitch>,
        target: Retained<OchiSwitchTarget>,
        mtm: MainThreadMarker,
        checked: bool,
        has_initial_checked: bool,
        disabled: Rc<Cell<bool>>,
        updating: Rc<Cell<bool>>,
    }

    impl IosSwitchComponent {
        fn new(context: ComponentContext, mtm: MainThreadMarker) -> Self {
            context.set_size(HIT_TARGET_SIZE, HIT_TARGET_SIZE);

            let host = OchiSwitchHostView::new(mtm);
            // SAFETY: `UISwitch`'s designated initializer on the main thread.
            let switch_view: Retained<OchiNativeSwitch> =
                unsafe { msg_send![OchiNativeSwitch::alloc(mtm), initWithFrame: CGRect::ZERO] };
            switch_view.setPreferredStyle(UISwitchStyle::Sliding);
            switch_view.setIsAccessibilityElement(true, mtm);

            host.addSubview(&switch_view);
            *host.ivars().switch_view.borrow_mut() = Some(switch_view.clone());
            host.layout_switch();

            let disabled = Rc::new(Cell::new(false));
            let updating = Rc::new(Cell::new(false));
            let target =
                OchiSwitchTarget::new(context, Rc::clone(&disabled), Rc::clone(&updating), mtm);

            // SAFETY: `target` implements `handleValueChanged:` and is removed from
            // `switch_view` in `Drop` before `target` is released.
            unsafe {
                switch_view.addTarget_action_forControlEvents(
                    Some(&*target),
                    sel!(handleValueChanged:),
                    UIControlEvents::ValueChanged,
                );
            }

            Self {
                host,
                switch_view,
                target,
                mtm,
                checked: false,
                has_initial_checked: false,
                disabled,
                updating,
            }
        }

        fn apply_checked(&self, checked: bool, animated: bool) {
            if self.switch_view.isOn() == checked {
                return;
            }
            self.updating.set(true);
            let _guard = UpdatingGuard(&self.updating);
            self.switch_view.setOn_animated(checked, animated);
        }
    }

    impl Drop for IosSwitchComponent {
        fn drop(&mut self) {
            // SAFETY: detach target-action before `self.target` is dropped so UIKit
            // can never message a deallocated target during in-flight animations.
            unsafe {
                self.switch_view.removeTarget_action_forControlEvents(
                    Some(&*self.target),
                    Some(sel!(handleValueChanged:)),
                    UIControlEvents::ValueChanged,
                );
            }
            self.host.ivars().switch_view.borrow_mut().take();
            self.switch_view.removeFromSuperview();
            self.host.removeFromSuperview();
        }
    }

    fn non_empty_str(value: Option<&JsonValue>) -> Option<&str> {
        value.and_then(JsonValue::as_str).filter(|s| !s.is_empty())
    }

    fn parse_ui_color(value: Option<&JsonValue>) -> Option<Retained<UIColor>> {
        let raw = non_empty_str(value)?;
        let (r, g, b, a) = parse_css_color(raw)?;
        Some(UIColor::colorWithRed_green_blue_alpha(r, g, b, a))
    }

    impl NativeComponent for IosSwitchComponent {
        fn view(&self) -> &UIView {
            &self.host
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            match name {
                "checked" => {
                    let next = value.and_then(JsonValue::as_bool).unwrap_or(false);
                    let animated = self.has_initial_checked;
                    self.has_initial_checked = true;
                    self.checked = next;
                    self.apply_checked(next, animated);
                }
                "disabled" => {
                    let disabled = value.and_then(JsonValue::as_bool).unwrap_or(false);
                    self.disabled.set(disabled);
                    self.switch_view.setEnabled(!disabled);
                }
                "label" => {
                    let label = non_empty_str(value).map(NSString::from_str);
                    self.switch_view
                        .setAccessibilityLabel(label.as_deref(), self.mtm);
                }
                "hint" => {
                    let hint = non_empty_str(value).map(NSString::from_str);
                    self.switch_view
                        .setAccessibilityHint(hint.as_deref(), self.mtm);
                }
                "testId" => {
                    let test_id = non_empty_str(value).map(NSString::from_str);
                    self.switch_view
                        .setAccessibilityIdentifier(test_id.as_deref());
                }
                "scale" => {
                    let scale = value
                        .and_then(JsonValue::as_f64)
                        .filter(|s| s.is_finite() && *s > 0.0)
                        .unwrap_or(DEFAULT_SWITCH_SCALE)
                        .clamp(0.25, 2.0);
                    self.host.set_scale(scale);
                }
                "onTintColor" => {
                    let color = parse_ui_color(value);
                    self.switch_view.setOnTintColor(color.as_deref());
                }
                "offTintColor" => {
                    let color = parse_ui_color(value);
                    // SAFETY: `UIView.tintColor` is `null_resettable` in UIKit; passing
                    // `None` resets the switch's off-track tint to inherit normally.
                    unsafe {
                        self.switch_view.setTintColor(color.as_deref());
                    }
                    self.switch_view.setBackgroundColor(color.as_deref());
                    self.host.layout_switch();
                }
                "thumbTintColor" => {
                    let color = parse_ui_color(value);
                    self.switch_view.setThumbTintColor(color.as_deref());
                }
                _ => {}
            }
        }

        fn command(&mut self, name: &str, args: &JsonValue) {
            if name == "sync" {
                let target_checked = args
                    .as_bool()
                    .or_else(|| args.get("checked").and_then(JsonValue::as_bool))
                    .unwrap_or(self.checked);
                self.checked = target_checked;
                self.apply_checked(target_checked, true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{IosSwitch, parse_css_color};

    #[test]
    fn parse_css_color_handles_ochi_tokens() {
        let approx = |actual: Option<(f64, f64, f64, f64)>, expected: (f64, f64, f64, f64)| {
            let Some((r, g, b, a)) = actual else {
                panic!("expected Some color");
            };
            assert!((r - expected.0).abs() < 1e-3, "r: {r} != {}", expected.0);
            assert!((g - expected.1).abs() < 1e-3, "g: {g} != {}", expected.1);
            assert!((b - expected.2).abs() < 1e-3, "b: {b} != {}", expected.2);
            assert!((a - expected.3).abs() < 1e-3, "a: {a} != {}", expected.3);
        };

        approx(
            parse_css_color("#f3f3f3"),
            (243.0 / 255.0, 243.0 / 255.0, 243.0 / 255.0, 1.0),
        );
        approx(
            parse_css_color("#111"),
            (17.0 / 255.0, 17.0 / 255.0, 17.0 / 255.0, 1.0),
        );
        approx(
            parse_css_color("rgba(255, 255, 255, 0.208)"),
            (1.0, 1.0, 1.0, 0.208),
        );
        approx(
            parse_css_color("rgba(21, 22, 25, 0.17)"),
            (21.0 / 255.0, 22.0 / 255.0, 25.0 / 255.0, 0.17),
        );
        approx(parse_css_color("transparent"), (0.0, 0.0, 0.0, 0.0));
        assert!(parse_css_color("").is_none());
        assert!(parse_css_color("not-a-color").is_none());
    }

    #[test]
    fn ios_switch_unavailable_on_non_ios_host() {
        #[cfg(not(target_os = "ios"))]
        assert!(!IosSwitch::available());
    }
}
