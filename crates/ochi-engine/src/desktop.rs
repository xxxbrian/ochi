//! Lightweight Tokio actor managing VNC desktop control & view sessions per
//! [`ComputerId`], coordinating with [`ResourceArbiter`] and releasing manual
//! control leases after 30 seconds of inactivity.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use ochi_protocol::api::WorkspaceStatusDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ComputerId, UserId};
use ochi_workspace::WorkspaceManager;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::arbiter::{
    AvailabilityProbe, ResourceAdmission, ResourceArbiter, ResourceKey, ResourceOwner,
    ResourceRequest, desktop_resource_key,
};
use crate::error::{EngineError, EngineResult};

/// Idle period after the last manual control VNC connection closes before
/// releasing the manual desktop lease back to [`ResourceArbiter`].
pub const DESKTOP_CONTROL_IDLE_RELEASE: Duration = Duration::from_secs(30);

/// Unique connection identifier for an active VNC WebSocket session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DesktopSessionId(u64);

/// Registration receipt returned to the VNC proxy layer.
///
/// The proxy selects on `close_token.cancelled()` to close the VNC socket when
/// control is revoked or the workspace is torn down, and calls
/// [`DesktopHub::disconnect`] on EOF.
#[derive(Debug, Clone)]
pub struct DesktopSessionLease {
    pub session_id: DesktopSessionId,
    pub computer_id: ComputerId,
    pub control: bool,
    pub close_token: CancellationToken,
}

#[derive(Debug)]
struct ActiveConn {
    control: bool,
    close_token: CancellationToken,
}

#[derive(Debug, Default)]
struct ComputerSessions {
    conns: HashMap<DesktopSessionId, ActiveConn>,
    manual_owner: Option<ResourceOwner>,
    idle_timer: Option<CancellationToken>,
}

enum HubCmd {
    Register {
        computer_id: ComputerId,
        control: bool,
        expected_owner: Option<ResourceOwner>,
        reply: oneshot::Sender<Option<DesktopSessionLease>>,
    },
    Disconnect {
        computer_id: ComputerId,
        session_id: DesktopSessionId,
    },
    ArmIdleRelease {
        computer_id: ComputerId,
        owner: ResourceOwner,
    },
    CloseControls {
        computer_id: ComputerId,
        expected_owner: Option<ResourceOwner>,
        reply: oneshot::Sender<usize>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
    IdleExpired {
        computer_id: ComputerId,
        expected_owner: ResourceOwner,
    },
    Status {
        computer_id: ComputerId,
        reply: oneshot::Sender<(bool, bool)>,
    },
}

/// Actor handle for desktop VNC session tracking and manual control leases.
#[derive(Debug, Clone)]
pub struct DesktopHub {
    tx: mpsc::Sender<HubCmd>,
    arbiter: ResourceArbiter,
}

impl DesktopHub {
    /// Spawns the desktop VNC hub actor.
    pub fn spawn(arbiter: ResourceArbiter) -> Self {
        let (tx, mut rx) = mpsc::channel::<HubCmd>(256);
        let loop_tx = tx.clone();
        let loop_arbiter = arbiter.clone();

        tokio::spawn(async move {
            let mut next_id: u64 = 1;
            let mut by_computer: HashMap<ComputerId, ComputerSessions> = HashMap::new();

            while let Some(cmd) = rx.recv().await {
                match cmd {
                    HubCmd::Register {
                        computer_id,
                        control,
                        expected_owner,
                        reply,
                    } => {
                        if control
                            && (expected_owner.is_none()
                                || by_computer
                                    .get(&computer_id)
                                    .and_then(|entry| entry.manual_owner.as_ref())
                                    != expected_owner.as_ref())
                        {
                            let _ = reply.send(None);
                            continue;
                        }
                        let session_id = DesktopSessionId(next_id);
                        next_id = next_id.saturating_add(1);
                        let close_token = CancellationToken::new();

                        let entry = by_computer.entry(computer_id.clone()).or_default();
                        if control && let Some(timer) = entry.idle_timer.take() {
                            timer.cancel();
                        }
                        entry.conns.insert(
                            session_id,
                            ActiveConn {
                                control,
                                close_token: close_token.clone(),
                            },
                        );

                        let _ = reply.send(Some(DesktopSessionLease {
                            session_id,
                            computer_id,
                            control,
                            close_token,
                        }));
                    }
                    HubCmd::Disconnect {
                        computer_id,
                        session_id,
                    } => {
                        let mut arm_owner = None;
                        if let Some(entry) = by_computer.get_mut(&computer_id) {
                            let removed = entry.conns.remove(&session_id);
                            let was_control = removed.is_some_and(|c| c.control);
                            let any_control_left = entry.conns.values().any(|c| c.control);
                            if was_control && !any_control_left {
                                arm_owner.clone_from(&entry.manual_owner);
                            }
                            if entry.conns.is_empty()
                                && entry.idle_timer.is_none()
                                && arm_owner.is_none()
                            {
                                by_computer.remove(&computer_id);
                            }
                        }
                        if let Some(owner) = arm_owner {
                            schedule_idle_timer(&mut by_computer, &loop_tx, computer_id, owner);
                        }
                    }
                    HubCmd::ArmIdleRelease { computer_id, owner } => {
                        let entry = by_computer.entry(computer_id.clone()).or_default();
                        entry.manual_owner = Some(owner.clone());
                        if !entry.conns.values().any(|c| c.control) {
                            schedule_idle_timer(&mut by_computer, &loop_tx, computer_id, owner);
                        }
                    }
                    HubCmd::IdleExpired {
                        computer_id,
                        expected_owner,
                    } => {
                        let should_release =
                            by_computer.get_mut(&computer_id).is_some_and(|entry| {
                                let any_control = entry.conns.values().any(|c| c.control);
                                if any_control
                                    || entry.manual_owner.as_ref() != Some(&expected_owner)
                                {
                                    return false;
                                }
                                entry.idle_timer = None;
                                entry.manual_owner = None;
                                true
                            });
                        if by_computer
                            .get(&computer_id)
                            .is_some_and(|e| e.conns.is_empty() && e.manual_owner.is_none())
                        {
                            by_computer.remove(&computer_id);
                        }
                        if should_release {
                            let key = desktop_resource_key(&computer_id);
                            let arb = loop_arbiter.clone();
                            tokio::spawn(async move {
                                release_lease(&arb, &key, expected_owner).await;
                            });
                        }
                    }
                    HubCmd::CloseControls {
                        computer_id,
                        expected_owner,
                        reply,
                    } => {
                        let mut closed = 0_usize;
                        let mut release_owner = None;
                        if let Some(entry) = by_computer.get_mut(&computer_id)
                            && (expected_owner.is_none() || entry.manual_owner == expected_owner)
                        {
                            if let Some(timer) = entry.idle_timer.take() {
                                timer.cancel();
                            }
                            release_owner = entry.manual_owner.take();
                            let to_close: HashSet<DesktopSessionId> = entry
                                .conns
                                .iter()
                                .filter_map(|(id, c)| c.control.then_some(*id))
                                .collect();
                            for id in to_close {
                                if let Some(conn) = entry.conns.remove(&id) {
                                    conn.close_token.cancel();
                                    closed += 1;
                                }
                            }
                            if entry.conns.is_empty() {
                                by_computer.remove(&computer_id);
                            }
                        }
                        if let Some(owner) = release_owner {
                            let key = desktop_resource_key(&computer_id);
                            release_lease(&loop_arbiter, &key, owner).await;
                        }
                        let _ = reply.send(closed);
                    }
                    HubCmd::Status { computer_id, reply } => {
                        let (has_control, has_viewer) =
                            by_computer
                                .get(&computer_id)
                                .map_or((false, false), |entry| {
                                    let ctrl = entry.conns.values().any(|c| c.control)
                                        || entry.manual_owner.is_some();
                                    let view = entry.conns.values().any(|c| !c.control);
                                    (ctrl, view)
                                });
                        let _ = reply.send((has_control, has_viewer));
                    }
                    HubCmd::Shutdown { reply } => {
                        for (cid, mut entry) in by_computer.drain() {
                            if let Some(timer) = entry.idle_timer.take() {
                                timer.cancel();
                            }
                            for (_, conn) in entry.conns.drain() {
                                conn.close_token.cancel();
                            }
                            if let Some(owner) = entry.manual_owner.take() {
                                let key = desktop_resource_key(&cid);
                                let arb = loop_arbiter.clone();
                                tokio::spawn(async move {
                                    release_lease(&arb, &key, owner).await;
                                });
                            }
                        }
                        let _ = reply.send(());
                        break;
                    }
                }
            }
        });

        Self { tx, arbiter }
    }

    /// Acquires manual desktop control through [`ResourceArbiter`] (strict FIFO
    /// alongside agent runs) and arms the 30-second idle lease timer until a VNC
    /// control socket attaches.
    pub async fn take_control(
        &self,
        user_id: UserId,
        computer_id: &ComputerId,
        control_id: String,
        available: Option<AvailabilityProbe>,
        cancel: CancellationToken,
    ) -> EngineResult<ResourceOwner> {
        let owner = ResourceOwner::Manual {
            user_id,
            control_id,
        };
        let key = desktop_resource_key(computer_id);
        let admission = self
            .arbiter
            .acquire(ResourceRequest {
                owner: owner.clone(),
                keys: vec![key],
                request_id: None,
                checkpoint_duration: None,
                no_checkpoint: true,
                guard: None,
                available,
                on_state: None,
                cancel: cancel.clone(),
            })
            .await?;

        match admission {
            ResourceAdmission::Granted { .. } => {
                if cancel.is_cancelled() {
                    self.arbiter
                        .release_key(&desktop_resource_key(computer_id), owner)
                        .await?;
                    return Err(EngineError::Cancelled);
                }
                self.tx
                    .send(HubCmd::ArmIdleRelease {
                        computer_id: computer_id.clone(),
                        owner: owner.clone(),
                    })
                    .await
                    .map_err(|_| hub_stopped())?;
                Ok(owner)
            }
            ResourceAdmission::Parked(_) => Err(EngineError::domain(
                ErrorCode::ComputerUnavailable,
                "manual control acquisition unexpectedly parked",
            )),
        }
    }

    /// Registers a VNC WebSocket session. Control requires the active manual lease.
    pub async fn register_session(
        &self,
        computer_id: ComputerId,
        control: bool,
        expected_owner: Option<ResourceOwner>,
    ) -> EngineResult<DesktopSessionLease> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(HubCmd::Register {
                computer_id,
                control,
                expected_owner,
                reply: reply_tx,
            })
            .await
            .map_err(|_| hub_stopped())?;
        reply_rx.await.map_err(|_| hub_stopped())?.ok_or_else(|| {
            EngineError::domain(
                ErrorCode::ComputerTakeoverEnded,
                "manual desktop lease ended before the WebSocket attached",
            )
        })
    }

    /// Unregisters a disconnected VNC session. When the last control session
    /// closes, starts the 30-second idle release timer for the manual lease.
    pub async fn disconnect(&self, computer_id: ComputerId, session_id: DesktopSessionId) {
        // A stopped hub has already closed every session.
        let _ = self
            .tx
            .send(HubCmd::Disconnect {
                computer_id,
                session_id,
            })
            .await;
    }

    /// Releases manual control and closes all active control VNC sockets for `computer_id`.
    pub async fn release_control(
        &self,
        computer_id: ComputerId,
        expected_owner: Option<ResourceOwner>,
    ) -> EngineResult<usize> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(HubCmd::CloseControls {
                computer_id,
                expected_owner,
                reply: reply_tx,
            })
            .await
            .map_err(|_| hub_stopped())?;
        reply_rx.await.map_err(|_| hub_stopped())
    }

    /// Queries the live control/viewer/owner status of a Computer for `/api/v1/computer/state`.
    pub async fn status(
        &self,
        computer_id: &ComputerId,
        available: bool,
    ) -> EngineResult<WorkspaceStatusDto> {
        let owner = self
            .arbiter
            .owner_of(&desktop_resource_key(computer_id))
            .await?;
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(HubCmd::Status {
                computer_id: computer_id.clone(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| hub_stopped())?;
        let (has_control, has_viewer) = reply_rx.await.map_err(|_| hub_stopped())?;

        let (owner_thread_id, owner_run_id, control_enabled) = match owner {
            Some(ResourceOwner::Run {
                thread_id, run_id, ..
            }) => (Some(thread_id), Some(run_id), false),
            Some(ResourceOwner::Manual { .. }) => (None, None, true),
            None => (None, None, has_control),
        };

        Ok(WorkspaceStatusDto {
            available,
            control_enabled,
            view_only: !control_enabled && (has_viewer || owner_run_id.is_some()),
            owner_thread_id,
            owner_run_id,
            metadata: None,
        })
    }

    /// Gracefully closes all sessions and shuts down the hub actor.
    pub async fn shutdown(&self) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(HubCmd::Shutdown { reply: reply_tx })
            .await
            .is_ok()
        {
            let _ = reply_rx.await;
        }
    }
}

fn hub_stopped() -> EngineError {
    EngineError::domain(ErrorCode::ServiceUnavailable, "desktop hub stopped")
}

/// Releases a manual lease from a path with no caller to report to.
async fn release_lease(arbiter: &ResourceArbiter, key: &ResourceKey, owner: ResourceOwner) {
    if let Err(err) = arbiter.release_key(key, owner).await {
        warn!(resource = %key, error = %err, "failed to release manual desktop lease");
    }
}

/// Probe granting a desktop lease only while no workspace Job still occupies it.
pub(crate) fn desktop_job_probe(
    workspace: WorkspaceManager,
    computer_id: ComputerId,
) -> AvailabilityProbe {
    Arc::new(move || {
        let workspace = workspace.clone();
        let computer_id = computer_id.clone();
        Box::pin(async move {
            let jobs = workspace.active_jobs(computer_id.as_str()).await?;
            Ok(!jobs
                .iter()
                .any(|job| job.resource_claims.iter().any(|claim| claim == "desktop")))
        })
    })
}

fn schedule_idle_timer(
    by_computer: &mut HashMap<ComputerId, ComputerSessions>,
    loop_tx: &mpsc::Sender<HubCmd>,
    computer_id: ComputerId,
    owner: ResourceOwner,
) {
    let entry = by_computer.entry(computer_id.clone()).or_default();
    if let Some(prev) = entry.idle_timer.take() {
        prev.cancel();
    }
    let timer_cancel = CancellationToken::new();
    entry.idle_timer = Some(timer_cancel.clone());

    let tx = loop_tx.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = timer_cancel.cancelled() => {}
            () = tokio::time::sleep(DESKTOP_CONTROL_IDLE_RELEASE) => {
                let _ = tx.send(HubCmd::IdleExpired {
                    computer_id,
                    expected_owner: owner,
                }).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn control_socket_requires_the_current_manual_lease() -> EngineResult<()> {
        let hub = DesktopHub::spawn(ResourceArbiter::spawn());
        let user = UserId::from_uuid(uuid::Uuid::from_u128(1));
        let computer = ComputerId::from_raw("desktop-one");
        let owner = hub
            .take_control(
                user,
                &computer,
                "current".to_owned(),
                None,
                CancellationToken::new(),
            )
            .await?;
        let wrong_owner = ResourceOwner::Manual {
            user_id: user,
            control_id: "stale".to_owned(),
        };
        let denied = hub
            .register_session(computer.clone(), true, Some(wrong_owner))
            .await;
        assert_eq!(
            denied.err().map(|err| err.error_code()),
            Some(ErrorCode::ComputerTakeoverEnded)
        );

        let view = hub.register_session(computer.clone(), false, None).await?;
        let control = hub
            .register_session(computer.clone(), true, Some(owner.clone()))
            .await?;
        assert_eq!(hub.release_control(computer.clone(), None).await?, 1);
        assert!(control.close_token.is_cancelled());
        assert!(!view.close_token.is_cancelled());

        let denied = hub.register_session(computer, true, Some(owner)).await;
        assert_eq!(
            denied.err().map(|err| err.error_code()),
            Some(ErrorCode::ComputerTakeoverEnded)
        );
        hub.shutdown().await;
        Ok(())
    }
}
