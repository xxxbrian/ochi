//! PostgreSQL mappings that a derive cannot express: text-column [`ErrorCode`]s
//! and the run lifecycle columns that fold into [`RunPhase`] and [`RunOrigin`].
//!
//! A stored value the domain cannot represent is a decode error, never a default.

use std::str::FromStr;

use sqlx::error::BoxDynError;
use sqlx::postgres::{PgArgumentBuffer, PgRow, PgTypeInfo, PgValueRef};
use sqlx::types::Json;
use sqlx::{Decode, Encode, FromRow, Postgres, Row, Type, encode::IsNull};
use uuid::Uuid;

use crate::domain::{RunOrigin, RunPhase, RunStatus, TerminalOutcome};
use crate::i18n::{ErrorCode, ErrorParams};

impl Type<Postgres> for ErrorCode {
    fn type_info() -> PgTypeInfo {
        <str as Type<Postgres>>::type_info()
    }

    fn compatible(ty: &PgTypeInfo) -> bool {
        <str as Type<Postgres>>::compatible(ty)
    }
}

impl<'q> Encode<'q, Postgres> for ErrorCode {
    fn encode_by_ref(&self, buf: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
        <&str as Encode<'q, Postgres>>::encode(self.as_str(), buf)
    }
}

impl<'r> Decode<'r, Postgres> for ErrorCode {
    fn decode(value: PgValueRef<'r>) -> Result<Self, BoxDynError> {
        let text = <&str as Decode<'r, Postgres>>::decode(value)?;
        Self::from_str(text).map_err(|()| format!("unknown error code {text:?}").into())
    }
}

/// Discriminator stored in `runs.origin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Type)]
#[sqlx(type_name = "run_origin", rename_all = "snake_case")]
pub enum RunOriginKind {
    Human,
    Handoff,
    Peer,
    PeerReply,
    Routine,
    Group,
}

/// The `runs.origin`, `origin_id`, `origin_name` and `sender_id` values of a [`RunOrigin`].
#[derive(Debug, Clone, Copy)]
pub struct RunOriginColumns<'a> {
    pub origin: RunOriginKind,
    pub origin_id: Option<Uuid>,
    pub origin_name: &'a str,
    pub sender_id: Option<Uuid>,
}

impl RunOrigin {
    /// Splits the origin into the columns it is stored as.
    pub fn columns(&self) -> RunOriginColumns<'_> {
        let columns = |origin, origin_id| RunOriginColumns {
            origin,
            origin_id,
            origin_name: "",
            sender_id: None,
        };
        match self {
            Self::Human => columns(RunOriginKind::Human, None),
            Self::Handoff { source_thread_id } => {
                columns(RunOriginKind::Handoff, Some(source_thread_id.as_uuid()))
            }
            Self::Peer {
                delivery_id,
                sender_assistant_id,
            } => RunOriginColumns {
                sender_id: Some(sender_assistant_id.as_uuid()),
                ..columns(RunOriginKind::Peer, Some(delivery_id.as_uuid()))
            },
            Self::PeerReply {
                delivery_id,
                sender_assistant_id,
            } => RunOriginColumns {
                sender_id: Some(sender_assistant_id.as_uuid()),
                ..columns(RunOriginKind::PeerReply, Some(delivery_id.as_uuid()))
            },
            Self::Routine {
                routine_id,
                origin_name,
            } => RunOriginColumns {
                origin_name,
                ..columns(RunOriginKind::Routine, Some(routine_id.as_uuid()))
            },
            Self::Group { group_thread_id } => {
                columns(RunOriginKind::Group, Some(group_thread_id.as_uuid()))
            }
        }
    }
}

impl<'r> FromRow<'r, PgRow> for RunOrigin {
    fn from_row(row: &'r PgRow) -> sqlx::Result<Self> {
        Ok(match row.try_get("origin")? {
            RunOriginKind::Human => Self::Human,
            RunOriginKind::Handoff => Self::Handoff {
                source_thread_id: row.try_get("origin_id")?,
            },
            RunOriginKind::Peer => Self::Peer {
                delivery_id: row.try_get("origin_id")?,
                sender_assistant_id: row.try_get("sender_id")?,
            },
            RunOriginKind::PeerReply => Self::PeerReply {
                delivery_id: row.try_get("origin_id")?,
                sender_assistant_id: row.try_get("sender_id")?,
            },
            RunOriginKind::Routine => Self::Routine {
                routine_id: row.try_get("origin_id")?,
                origin_name: row.try_get("origin_name")?,
            },
            RunOriginKind::Group => Self::Group {
                group_thread_id: row.try_get("origin_id")?,
            },
        })
    }
}

impl<'r> FromRow<'r, PgRow> for RunPhase {
    fn from_row(row: &'r PgRow) -> sqlx::Result<Self> {
        let outcome = match row.try_get("status")? {
            RunStatus::Queued => return Ok(Self::Queued),
            RunStatus::Running => return Ok(Self::Running),
            RunStatus::WaitingUser => {
                let Json(prompt) = row.try_get("waiting_prompt")?;
                return Ok(Self::WaitingUser { prompt });
            }
            RunStatus::WaitingResource => {
                return Ok(Self::WaitingResource {
                    resource: row.try_get("resource")?,
                });
            }
            RunStatus::Cancelling => {
                return Ok(Self::Cancelling {
                    actor: row.try_get("cancel_actor")?,
                });
            }
            RunStatus::Completed => TerminalOutcome::Completed,
            RunStatus::Cancelled => TerminalOutcome::Cancelled {
                actor: row.try_get("cancel_actor")?,
            },
            RunStatus::Failed => TerminalOutcome::Failed {
                code: row.try_get("error_code")?,
                message: row
                    .try_get::<Option<String>, _>("error_message")?
                    .unwrap_or_default(),
                params: row
                    .try_get::<Option<Json<ErrorParams>>, _>("error_params")?
                    .map(|Json(params)| params),
            },
            RunStatus::Interrupted => TerminalOutcome::Interrupted {
                code: row.try_get("error_code")?,
                message: row
                    .try_get::<Option<String>, _>("error_message")?
                    .unwrap_or_default(),
            },
        };
        Ok(Self::Terminal { outcome })
    }
}
