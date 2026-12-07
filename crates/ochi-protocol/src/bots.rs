//! Shared Bot identity and avatar helpers.
//!
//! Preserves deterministic avatar derivation (`shipped_hash` FNV-1a + Mulberry32
//! PRNG) so Bots keep identical default shape and color choices across all
//! native and web surfaces without persisting defaults.

use serde::{Deserialize, Serialize};

use crate::ids::AssistantId;

/// SVG viewBox shared by all Bot avatar bodies.
pub const BOT_AVATAR_VIEWBOX: &str = "-15 -15 259 259";

/// Canonical Bot avatar shape keys in picker order (8 organic, 8 geometric).
pub const BOT_SHAPE_KEYS: &[&str] = &[
    "puff", "drop", "orb", "star", "flower", "cushion", "bell", "mushroom", "hex", "wedge",
    "squircle", "tablet", "pebble", "blob", "teardrop", "cloud",
];

/// Canonical Bot avatar color token keys in picker order.
pub const BOT_COLOR_KEYS: &[&str] = &[
    "white", "violet", "green", "orange", "cyan", "blue", "yellow", "brown", "red", "magenta",
    "gray",
];

/// Eye geometry in `BOT_AVATAR_VIEWBOX` units.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BotAvatarEyes {
    pub width: f32,
    pub height: f32,
    pub left_cx: f32,
    pub right_cx: f32,
    pub cy: f32,
    pub rx: f32,
}

/// Shared bar-eye geometry matching all 16 Bot shapes.
pub const BOT_AVATAR_EYES: BotAvatarEyes = BotAvatarEyes {
    width: 15.0,
    height: 52.0,
    left_cx: 91.7705,
    right_cx: 136.7705,
    cy: 106.2705,
    rx: 7.5,
};

/// Validated `"shape:color"` Bot avatar choice.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BotAvatarChoice {
    pub shape: String,
    pub color: String,
}

impl BotAvatarChoice {
    /// Formats this choice into the canonical `"shape:color"` storage string.
    pub fn format(&self) -> String {
        format!("{}:{}", self.shape, self.color)
    }

    /// Parses a stored `"shape:color"` value; returns `None` for empty, unknown, or malformed input.
    pub fn parse(raw: &str) -> Option<Self> {
        let (shape, color) = raw.split_once(':')?;
        if color.contains(':') {
            return None;
        }
        if !BOT_SHAPE_KEYS.contains(&shape) || !BOT_COLOR_KEYS.contains(&color) {
            return None;
        }
        Some(Self {
            shape: shape.to_owned(),
            color: color.to_owned(),
        })
    }

    /// Resolves a Bot's effective avatar from an optional stored choice, falling
    /// back to the deterministic look derived from its [`AssistantId`].
    pub fn resolve(bot_id: AssistantId, stored: Option<&str>) -> Self {
        if let Some(choice) = stored.and_then(Self::parse) {
            return choice;
        }
        let id_str = bot_id.to_string();
        let shape_key = format!("shape/{id_str}");
        Self {
            shape: hashed_pick(BOT_SHAPE_KEYS, &shape_key).to_owned(),
            color: hashed_pick(BOT_COLOR_KEYS, &id_str).to_owned(),
        }
    }
}

/// Horizontal slot alignment inside a composite group avatar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotX {
    Start,
    Center,
    End,
}

/// Vertical slot alignment inside a composite group avatar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotY {
    Start,
    End,
}

/// Position of a member's avatar inside a Bot group avatar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct GroupAvatarSlot {
    pub x: SlotX,
    pub y: SlotY,
}

/// Computed layout for rendering up to 3 visible members plus an overflow counter.
#[derive(Debug, Clone, PartialEq)]
pub struct GroupAvatarLayout<M> {
    pub scale: f32,
    pub shown: Vec<(M, GroupAvatarSlot)>,
    pub more: usize,
}

const TOP: GroupAvatarSlot = GroupAvatarSlot {
    x: SlotX::Center,
    y: SlotY::Start,
};
const TOP_START: GroupAvatarSlot = GroupAvatarSlot {
    x: SlotX::Start,
    y: SlotY::Start,
};
const BOTTOM_START: GroupAvatarSlot = GroupAvatarSlot {
    x: SlotX::Start,
    y: SlotY::End,
};
const BOTTOM_END: GroupAvatarSlot = GroupAvatarSlot {
    x: SlotX::End,
    y: SlotY::End,
};

/// Computes the deterministic composite layout for a Bot group avatar.
pub fn group_avatar_layout<M: Clone>(members: &[M]) -> GroupAvatarLayout<M> {
    match members {
        [] => GroupAvatarLayout {
            scale: 1.0,
            shown: Vec::new(),
            more: 0,
        },
        [first] => GroupAvatarLayout {
            scale: 1.0,
            shown: vec![(first.clone(), TOP_START)],
            more: 0,
        },
        [first, second] => GroupAvatarLayout {
            scale: 0.65,
            shown: vec![(first.clone(), TOP_START), (second.clone(), BOTTOM_END)],
            more: 0,
        },
        [first, second, third] => GroupAvatarLayout {
            scale: 0.54,
            shown: vec![
                (first.clone(), TOP),
                (second.clone(), BOTTOM_START),
                (third.clone(), BOTTOM_END),
            ],
            more: 0,
        },
        [first, second, rest @ ..] => GroupAvatarLayout {
            scale: 0.54,
            shown: vec![(first.clone(), TOP), (second.clone(), BOTTOM_START)],
            more: rest.len(),
        },
    }
}

fn fnv1a_32_utf16(value: &str) -> u32 {
    let mut hash: u32 = 2_166_136_261;
    for unit in value.encode_utf16() {
        hash = (hash ^ u32::from(unit)).wrapping_mul(16_777_619);
    }
    hash
}

fn mulberry32_next(seed: u32) -> f64 {
    let value = seed.wrapping_add(1_831_565_813);
    let mut next = (value ^ (value >> 15)).wrapping_mul(value | 1);
    next = next.wrapping_add((next ^ (next >> 7)).wrapping_mul(next | 0x3d)) ^ next;
    f64::from(next ^ (next >> 14)) / 4_294_967_296.0
}

fn hashed_pick<'a>(options: &[&'a str], identity: &str) -> &'a str {
    let r = mulberry32_next(fnv1a_32_utf16(identity));
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    let idx = ((r * (options.len() as f64)).floor() as usize).min(options.len().saturating_sub(1));
    options.get(idx).copied().unwrap_or("")
}
