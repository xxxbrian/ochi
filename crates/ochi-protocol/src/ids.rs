//! Strongly typed newtype identifiers for Ochi domain entities.
//!
//! UUID-backed IDs use `#[serde(transparent)]` so they serialize as standard
//! hyphenated UUID strings on the wire while remaining impossible to confuse
//! at compile time. Slug/text-backed IDs (`UserId`, `PluginId`, `ComputerId`,
//! `CheckpointId`, `OccurrenceId`) validate or carry semantic names cleanly.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Error returned when parsing a typed identifier from a string fails.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IdParseError {
    #[error("invalid uuid identifier: {0}")]
    InvalidUuid(#[from] uuid::Error),
    #[error("identifier cannot be empty")]
    Empty,
    #[error("invalid identifier format: {0}")]
    InvalidFormat(String),
}

macro_rules! define_uuid_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        #[cfg_attr(feature = "sqlx", derive(sqlx::Type), sqlx(transparent))]
        pub struct $name(Uuid);

        impl $name {
            /// Wraps an existing [`Uuid`].
            pub const fn from_uuid(uuid: Uuid) -> Self {
                Self(uuid)
            }

            /// Returns the underlying [`Uuid`].
            pub const fn as_uuid(self) -> Uuid {
                self.0
            }

            /// Returns the nil UUID sentinel.
            pub const fn nil() -> Self {
                Self(Uuid::nil())
            }

            /// Generates a new random v4 identifier (native targets).
            #[cfg(not(target_arch = "wasm32"))]
            pub fn new_v4() -> Self {
                Self(Uuid::new_v4())
            }

            /// Generates a time-ordered v7 identifier (native targets).
            #[cfg(not(target_arch = "wasm32"))]
            pub fn new_v7() -> Self {
                Self(Uuid::now_v7())
            }
        }

        impl From<Uuid> for $name {
            fn from(value: Uuid) -> Self {
                Self(value)
            }
        }

        impl From<$name> for Uuid {
            fn from(value: $name) -> Self {
                value.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.fmt(f)
            }
        }

        impl FromStr for $name {
            type Err = IdParseError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Ok(Self(Uuid::parse_str(s)?))
            }
        }
    };
}

macro_rules! define_string_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        #[cfg_attr(feature = "sqlx", derive(sqlx::Type), sqlx(transparent))]
        pub struct $name(String);

        impl $name {
            /// Constructs a non-empty identifier.
            pub fn new(value: impl Into<String>) -> Result<Self, IdParseError> {
                let s = value.into();
                if s.trim().is_empty() {
                    return Err(IdParseError::Empty);
                }
                Ok(Self(s))
            }

            /// Wraps a string without validation (for trusted storage rows).
            pub fn from_raw(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            /// Borrows the underlying string slice.
            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// Consumes the wrapper and returns the inner `String`.
            pub fn into_inner(self) -> String {
                self.0
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdParseError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::new(s)
            }
        }
    };
}

define_uuid_id!(
    /// Unique identifier for a user account (UUID v4/v7).
    UserId
);
define_uuid_id!(
    /// Unique identifier for an assistant (main assistant or named Bot).
    AssistantId
);
define_uuid_id!(
    /// Unique identifier for a conversation thread (`direct`, `bot_direct`, or `bot_group`).
    ThreadId
);
define_uuid_id!(
    /// Unique identifier for an agent execution run.
    RunId
);
define_uuid_id!(
    /// Unique identifier for a visible chat message.
    MessageId
);
define_uuid_id!(
    /// Unique identifier for a user project.
    ProjectId
);
define_uuid_id!(
    /// Unique identifier for a published or uploaded artifact.
    ArtifactId
);
define_uuid_id!(
    /// Unique identifier for a unified routine (owned by main assistant or Bot).
    RoutineId
);
define_uuid_id!(
    /// Unique identifier for a scoped memory record.
    MemoryId
);
define_uuid_id!(
    /// Unique identifier for a configured model provider.
    ProviderId
);
define_uuid_id!(
    /// Unique identifier for a configured model.
    ModelId
);
define_uuid_id!(
    /// Unique identifier for a durable wait/approval checkpoint.
    CheckpointId
);
define_uuid_id!(
    /// Unique identifier for a bot-to-bot delivery receipt.
    DeliveryId
);
define_uuid_id!(
    /// Unique identifier for a mid-run user steering instruction.
    InstructionId
);
define_uuid_id!(
    /// Unique identifier for a verified skill.
    SkillId
);
define_uuid_id!(
    /// Unique identifier for a background job.
    JobId
);
define_uuid_id!(
    /// Unique identifier for a provider HTTP request trace.
    TraceId
);

define_string_id!(
    /// Slug identifier for a plugin (`^[a-z0-9][a-z0-9_-]{0,63}$`).
    PluginId
);
define_string_id!(
    /// Unique identifier for a persistent Computer workspace container/volume owner.
    ComputerId
);
define_string_id!(
    /// Stable occurrence identifier for a public run item or tool invocation.
    OccurrenceId
);
define_string_id!(
    /// Round identifier grouping items emitted within a single provider turn.
    RoundId
);
