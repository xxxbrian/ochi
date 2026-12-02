package storage

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/runtime"
)

type SessionHead struct {
	Session         Session       `json:"session"`
	LatestRun       *runtime.Head `json:"latest_run"`
	HistoryRevision string        `json:"history_revision"`
	QueueRevision   string        `json:"queue_revision"`
	BotRuns         []BotRunHead  `json:"bot_runs,omitempty"`
}

type BotRunHead struct {
	runtime.Head
	agent.RunOrigin
	WaitingInput *agent.WaitingInput `json:"waiting_input,omitempty"`
	Decisions    []agent.RunDecision `json:"decisions,omitempty"`
}

// SessionHead reads metadata only. Process bodies are loaded on selection,
// changed run identity, or stream recovery rather than every polling interval.
func (s *Store) SessionHead(ctx context.Context, userID, sessionID string) (SessionHead, error) {
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return SessionHead{}, err
	}
	defer tx.Rollback(context.Background())
	var head SessionHead
	if err = scanSession(tx.QueryRow(ctx, `SELECT `+sessionColumns+` FROM sessions WHERE id=$1 AND user_id=$2`, sessionID, userID), &head.Session); err != nil {
		return SessionHead{}, err
	}
	var latest runtime.Head
	err = tx.QueryRow(ctx, `SELECT id::text,seq,status,updated_at FROM runs
 WHERE session_id=$1 AND NOT archived AND NOT background AND (holds_thread OR status<>'waiting_user')
 ORDER BY `+foregroundRunOrder+` LIMIT 1`,
		sessionID).Scan(&latest.RunID, &latest.Seq, &latest.Status, &latest.UpdatedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return SessionHead{}, err
	}
	if err == nil {
		head.LatestRun = &latest
	}
	if head.Session.Source == "bot" {
		rows, err := tx.Query(ctx, `SELECT id::text,seq,status,updated_at,origin,COALESCE(origin_id::text,''),origin_name,COALESCE(sender_id::text,''),background,waiting_input,decisions
			FROM runs WHERE session_id=$1 AND NOT archived AND origin<>'group' AND (
				status='waiting_user' OR background AND status IN ('running','queued','waiting_resource','cancelling'))
			ORDER BY created_at,id`, sessionID)
		if err != nil {
			return head, err
		}
		head.BotRuns, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotRunHead, error) {
			var v BotRunHead
			var raw, decisions []byte
			err := row.Scan(&v.RunID, &v.Seq, &v.Status, &v.UpdatedAt, &v.Origin, &v.OriginID, &v.OriginName, &v.SenderID, &v.Background, &raw, &decisions)
			if err == nil && len(raw) != 0 {
				err = json.Unmarshal(raw, &v.WaitingInput)
			}
			if err == nil {
				err = json.Unmarshal(decisions, &v.Decisions)
			}
			return v, err
		})
		if err != nil {
			return head, err
		}
	}
	if err = tx.QueryRow(ctx, `SELECT md5(COALESCE(string_agg(id::text||':'||seq::text,',' ORDER BY created_at,id),'')) FROM runs WHERE session_id=$1 AND status='queued'`, sessionID).Scan(&head.QueueRevision); err != nil {
		return SessionHead{}, err
	}
	// Visible history transactions touch the parent session atomically.
	// Other session edits can cause one extra refresh, never process-body reads
	// while an unchanged conversation is idle.
	head.HistoryRevision = head.Session.UpdatedAt.UTC().Format(time.RFC3339Nano)
	if err = tx.Commit(ctx); err != nil {
		return SessionHead{}, err
	}
	return head, nil
}
