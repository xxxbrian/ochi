package storage

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
)

const PeerHopLimit = 100

type PeerDelivery struct {
	ID        string `json:"id"`
	RunID     string `json:"run_id"`
	SessionID string `json:"session_id"`
}

func (s *Store) SendBotMessage(ctx context.Context, scope agent.RunScope, targetID, message, timezone string, files []string) (PeerDelivery, error) {
	out := PeerDelivery{}
	message = strings.TrimSpace(message)
	if !scope.Bot || scope.AssistantID == targetID || scope.Hops >= PeerHopLimit || message == "" || len(message) > 20000 || len(files) > 12 {
		return out, i18n.New("invalid_bot_message")
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.Background())
	occurrence := scope.RoundID + "/" + scope.OperationID
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "peer:"+scope.RunID+":"+occurrence); err != nil {
		return out, err
	}
	err = tx.QueryRow(ctx, `SELECT d.id::text,r.id::text,r.session_id::text FROM bot_deliveries d JOIN runs r ON r.id=d.recipient_run_id
		WHERE d.sender_run_id=$1 AND d.occurrence=$2 AND d.sender_id=$3`, scope.RunID, occurrence, scope.AssistantID).
		Scan(&out.ID, &out.RunID, &out.SessionID)
	if err == nil {
		return out, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if err := tx.QueryRow(ctx, `SELECT s.id::text FROM sessions s JOIN assistants a ON a.id=s.assistant_id
		WHERE a.id=$1 AND a.user_id=$2 AND a.kind='bot' AND a.archived_at IS NULL AND s.source='bot' FOR UPDATE OF s`, targetID, scope.UserID).
		Scan(&out.SessionID); err != nil {
		return out, err
	}
	var open bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM bot_deliveries d JOIN runs r ON r.id=d.recipient_run_id
		WHERE d.sender_id=$1 AND d.recipient_id=$2 AND r.status IN ('queued','running','waiting_user','waiting_resource'))`, scope.AssistantID, targetID).Scan(&open); err != nil {
		return out, err
	}
	if open {
		return out, i18n.New("bot_message_pending")
	}
	if err := tx.QueryRow(ctx, `SELECT gen_random_uuid()::text,gen_random_uuid()::text FROM runs r JOIN sessions s ON s.id=r.session_id
		WHERE r.id=$1 AND r.attempt=$2 AND r.status='running' AND s.assistant_id=$3 AND s.user_id=$4`, scope.RunID, scope.Attempt, scope.AssistantID, scope.UserID).
		Scan(&out.ID, &out.RunID); err != nil {
		return out, err
	}
	_, err = enqueueRunTx(ctx, tx, PendingRun{RunID: out.RunID, UserID: scope.UserID, SessionID: out.SessionID, Message: message,
		AttachmentIDs: files, Timezone: timezone,
		RunOrigin: agent.RunOrigin{Origin: "peer", OriginID: out.ID, SenderID: scope.AssistantID, Hops: scope.Hops + 1}}, false)
	if err != nil {
		return out, err
	}
	for _, id := range files {
		tag, err := tx.Exec(ctx, `INSERT INTO run_file_grants(run_id,artifact_id) SELECT $1,f.id FROM artifacts f
			WHERE f.id=$2 AND f.user_id=$3 AND (f.computer_id=$4 OR f.session_id=$5 OR EXISTS(
				SELECT 1 FROM run_file_grants g WHERE g.run_id=$6 AND g.artifact_id=f.id))
			ON CONFLICT DO NOTHING`, out.RunID, id, scope.UserID, scope.ComputerID(), scope.SessionID, scope.RunID)
		if err != nil {
			return out, err
		}
		if tag.RowsAffected() == 0 {
			return out, pgx.ErrNoRows
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO bot_deliveries(id,sender_run_id,sender_id,recipient_id,recipient_run_id,occurrence)
		VALUES($1,$2,$3,$4,$5,$6)`, out.ID, scope.RunID, scope.AssistantID, targetID, out.RunID, occurrence); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}

func (s *Store) PendingBotReplies(ctx context.Context) ([]string, error) {
	rows, err := s.db.Query(ctx, `SELECT d.id::text FROM bot_deliveries d
		JOIN runs r ON r.id=d.recipient_run_id JOIN assistants a ON a.id=d.sender_id JOIN users u ON u.id=a.user_id
		WHERE d.response_run_id IS NULL AND r.status IN ('completed','failed','cancelled','interrupted')
		AND a.archived_at IS NULL AND u.enabled ORDER BY r.updated_at,d.id LIMIT 30`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (s *Store) QueueBotReply(ctx context.Context, id string) (string, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(context.Background())
	var threadID, userID, responseTo, sender, recipient, zone, result, status string
	var hop int
	err = tx.QueryRow(ctx, `SELECT s.id::text,a.user_id,d.sender_run_id::text,d.recipient_id::text,d.recipient_run_id::text,
		r.timezone,COALESCE(m.content,''),`+runEndSQL+`,r.hops
		FROM bot_deliveries d JOIN assistants a ON a.id=d.sender_id JOIN sessions s ON s.assistant_id=a.id AND s.source='bot'
		JOIN runs r ON r.id=d.recipient_run_id LEFT JOIN messages m ON m.run_id=r.id AND m.role='assistant'
		WHERE d.id=$1 AND d.response_run_id IS NULL AND a.archived_at IS NULL AND r.status IN ('completed','failed','cancelled','interrupted')
		FOR UPDATE OF d,s`, id).
		Scan(&threadID, &userID, &responseTo, &sender, &recipient, &zone, &result, &status, &hop)
	if err != nil {
		return "", err
	}
	result, _ = SanitizeHistoryText(result, 12000)
	var runID string
	if err = tx.QueryRow(ctx, `SELECT gen_random_uuid()::text`).Scan(&runID); err != nil {
		return "", err
	}
	rows, err := tx.Query(ctx, `SELECT id::text FROM artifacts WHERE user_id=$1 AND run_id=$2 ORDER BY created_at,id LIMIT 12`, userID, recipient)
	if err != nil {
		return "", err
	}
	files, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", err
	}
	snapshot, err := enqueueRunTx(ctx, tx, PendingRun{RunID: runID, SessionID: threadID, UserID: userID, Timezone: zone, AttachmentIDs: files,
		Message:   "Result for request " + responseTo + " (" + status + ").\n" + result,
		RunOrigin: agent.RunOrigin{Origin: "peer_reply", OriginID: id, SenderID: sender, Hops: hop}}, false)
	if err != nil {
		return "", err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO run_file_grants(run_id,artifact_id) SELECT $1,id FROM artifacts WHERE user_id=$2 AND id::text=ANY($3::text[])`, runID, userID, files); err != nil {
		return "", err
	}
	if _, err = tx.Exec(ctx, `UPDATE bot_deliveries SET response_run_id=$2 WHERE id=$1 AND response_run_id IS NULL`, id, snapshot.RunID); err != nil {
		return "", err
	}
	return threadID, tx.Commit(ctx)
}
