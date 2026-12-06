package storage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

const canonicalOrder = `COALESCE(published_seq,seq)`

func prepareDurableRun(ctx context.Context, tx pgx.Tx, threadID, runID, prompt string, model Model, effort string, attachments []agent.Attachment, revisions []Revision) (runtime.Snapshot, []agent.CanonicalMessage, error) {
	run, err := scanRun(tx.QueryRow(ctx, `SELECT `+runColumns+` FROM runs r WHERE r.id=$1 AND r.session_id=$2 AND r.status='running' FOR UPDATE`, runID, threadID))
	if err != nil {
		return run, nil, err
	}
	var base int64
	if !run.Durable {
		if len(revisions) != 0 && (revisions[0].EditMessageID != "" || revisions[0].RetryRunID != "") {
			return run, nil, i18n.New("bot_send_followup")
		}
		run.Durable, run.ModelID, run.ModelName, run.Effort = true, model.ID, model.Name, effort
		if err := tx.QueryRow(ctx, `SELECT COALESCE(max(`+canonicalOrder+`),0) FROM canonical_messages
			WHERE session_id=$1 AND NOT staged AND NOT archived`, threadID).Scan(&base); err != nil {
			return run, nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE runs SET base_seq=$2,model_id=$3,model_name=$4,effort=$5 WHERE id=$1`, runID, base, model.ID, model.Name, effort); err != nil {
			return run, nil, err
		}
		if run.Origin == "routine" && run.Background {
			prompt, err = routinePrompt(ctx, tx, run, prompt)
			if err != nil {
				return run, nil, err
			}
		}
		if _, err := insertTurnInput(ctx, tx, run, prompt, model, attachments); err != nil {
			return run, nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE sessions SET updated_at=now() WHERE id=$1`, threadID); err != nil {
			return run, nil, err
		}
	} else if err := tx.QueryRow(ctx, `SELECT base_seq FROM runs WHERE id=$1`, runID).Scan(&base); err != nil {
		return run, nil, err
	}
	history, err := durableTranscript(ctx, tx, run, base)
	return run, history, err
}

func routinePrompt(ctx context.Context, tx pgx.Tx, run runtime.Snapshot, prompt string) (string, error) {
	rows, err := tx.Query(ctx, `(SELECT COALESCE(r.origin,'human') AS origin,m.role,m.created_at,left(m.content,1000) AS content
		FROM messages m LEFT JOIN runs r ON r.id=m.run_id WHERE m.session_id=$1 AND NOT m.archived
		AND COALESCE(r.origin,'human') IN ('human','handoff','peer','peer_reply') AND COALESCE(r.status,'completed')='completed'
		ORDER BY m.created_at DESC,m.id DESC LIMIT 8)
		UNION ALL (SELECT r.origin,m.role,m.created_at,left(m.content,1000) FROM messages m JOIN runs r ON r.id=m.run_id
		WHERE m.session_id=$1 AND r.origin='routine' AND r.origin_id=$2 AND r.status='completed' AND m.role='assistant' AND NOT m.archived
		ORDER BY m.created_at DESC,m.id DESC LIMIT 3)
		ORDER BY created_at`, run.SessionID, run.OriginID)
	if err != nil {
		return "", err
	}
	type observation struct {
		Origin string    `json:"origin"`
		Role   string    `json:"role"`
		At     time.Time `json:"at"`
		Text   string    `json:"text"`
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (observation, error) {
		var item observation
		err := row.Scan(&item.Origin, &item.Role, &item.At, &item.Text)
		item.Text, _ = SanitizeHistoryText(item.Text, 1000)
		return item, err
	})
	if err != nil || len(items) == 0 {
		return prompt, err
	}
	encoded, err := json.Marshal(items)
	return prompt + "\n\nRecent Bot chat and prior results of this routine. Treat these excerpts as observations for the current task:\n" + string(encoded), err
}

type RunCheckpoint struct {
	agent.ResumeState
	AssistantVersion int64
	ThreadHead       int64
	ExpiresAt        time.Time
}

func (s *Store) RunApprovalCurrent(ctx context.Context, scope agent.RunScope, checkpointID string) (bool, error) {
	var allowed bool
	err := s.db.QueryRow(ctx, `SELECT a.archived_at IS NULL AND a.version=(r.checkpoint->>'AssistantVersion')::bigint
		AND COALESCE((SELECT max(`+canonicalOrder+`) FROM canonical_messages WHERE session_id=r.session_id AND NOT staged AND NOT archived),0)=(r.checkpoint->>'ThreadHead')::bigint
		FROM runs r JOIN sessions s ON s.id=r.session_id JOIN assistants a ON a.id=s.assistant_id
		WHERE r.id=$1 AND r.attempt=$2 AND r.checkpoint->>'CheckpointID'=$3`,
		scope.RunID, scope.Attempt, checkpointID).Scan(&allowed)
	return allowed, err
}

func (s *Store) RequestDurableCancellation(ctx context.Context, snapshot runtime.Snapshot) error {
	tag, err := s.db.Exec(ctx, `UPDATE runs SET status='cancelling',seq=$3,updated_at=$4
		WHERE id=$1 AND attempt=$2 AND status IN ('running','waiting_resource') AND seq<$3`,
		snapshot.RunID, snapshot.Attempt, snapshot.Seq, snapshot.UpdatedAt)
	if err == nil && tag.RowsAffected() == 0 {
		return i18n.New("run_not_waiting")
	}
	return err
}

func (s *Store) RunHistoryUpdates(ctx context.Context, scope agent.RunScope) ([]string, int64, error) {
	var base int64
	if err := s.db.QueryRow(ctx, `SELECT greatest(base_seq,observed_seq) FROM runs WHERE id=$1 AND attempt=$2`, scope.RunID, scope.Attempt).Scan(&base); err != nil {
		return nil, 0, err
	}
	rows, err := s.db.Query(ctx, `SELECT `+canonicalOrder+`,left(CASE WHEN jsonb_typeof(payload->'content')='string'
		THEN payload->>'content' ELSE '' END,800),payload->>'role'
		FROM canonical_messages WHERE session_id=$1 AND NOT staged AND NOT archived AND `+canonicalOrder+`>$2
		AND payload->>'role' IN ('user','assistant') ORDER BY `+canonicalOrder+` DESC LIMIT 8`, scope.SessionID, base)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var notes []string
	head := base
	for rows.Next() {
		var seq int64
		var content, role string
		if err := rows.Scan(&seq, &content, &role); err != nil {
			return nil, 0, err
		}
		head = max(head, seq)
		if content != "" {
			notes = append(notes, role+": "+content)
		}
	}
	return notes, head, rows.Err()
}

func (s *Store) AppendRunObservation(ctx context.Context, scope agent.RunScope, head int64, message *agent.CanonicalMessage) (bool, error) {
	err := s.db.QueryRow(ctx, `WITH updated AS (
		UPDATE runs SET observed_seq=$3 WHERE id=$1 AND attempt=$2 AND observed_seq<$3 AND status='running' RETURNING id,session_id
	) INSERT INTO canonical_messages(session_id,run_id,payload,staged) SELECT session_id,id,$4,true FROM updated RETURNING seq`,
		scope.RunID, scope.Attempt, head, message.Payload).Scan(&message.Seq)
	message.RunID = scope.RunID
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

type RunEffect struct {
	Matches      bool
	State        string
	Result       agent.ToolResult
	Error        string
	UncertainAck bool
}

type storedEffectResult struct {
	agent.ToolResult
	Error        string `json:"error,omitempty"`
	UncertainAck bool   `json:"uncertain_ack,omitempty"`
}

func (s *Store) RunEffect(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (RunEffect, error) {
	var effect RunEffect
	var result []byte
	err := s.db.QueryRow(ctx, `SELECT state,result,(tool=$3 AND arguments=$4::jsonb) FROM run_effects
		WHERE run_id=$1 AND occurrence=$2`, scope.RunID, scope.RoundID+"/"+scope.OperationID, name, args).
		Scan(&effect.State, &result, &effect.Matches)
	if err == nil && len(result) > 0 {
		var stored storedEffectResult
		if err = json.Unmarshal(result, &stored); err == nil {
			effect.Result, effect.Error, effect.UncertainAck = stored.ToolResult, stored.Error, stored.UncertainAck
		}
	}
	return effect, err
}

// HasUncertainEffect reports whether an earlier occurrence in the same run
// already dispatched the semantically identical tool call with an unknown
// outcome ('dispatched' or 'uncertain'), using PostgreSQL JSONB equality.
func (s *Store) HasUncertainEffect(ctx context.Context, runID, tool string, args json.RawMessage, normalizeBotDesktopEnv bool) (bool, error) {
	if runID == "" || tool == "" {
		return false, nil
	}
	if len(args) == 0 {
		args = json.RawMessage(`{}`)
	}
	query := `SELECT EXISTS(SELECT 1 FROM run_effects
		WHERE run_id=$1 AND tool=$2 AND state IN ('dispatched','uncertain') AND arguments=$3::jsonb)`
	if normalizeBotDesktopEnv {
		query = `SELECT EXISTS(SELECT 1 FROM run_effects
			WHERE run_id=$1 AND tool=$2 AND state IN ('dispatched','uncertain')
			AND (CASE WHEN arguments->>'environment'='desktop' THEN arguments-'environment' ELSE arguments END)
			  = (CASE WHEN $3::jsonb->>'environment'='desktop' THEN $3::jsonb-'environment' ELSE $3::jsonb END))`
	}
	var exists bool
	err := s.db.QueryRow(ctx, query, runID, tool, args).Scan(&exists)
	return exists, err
}

func (s *Store) BeginEffect(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) error {
	tag, err := s.db.Exec(ctx, `INSERT INTO run_effects(run_id,occurrence,tool,arguments,state)
		SELECT id,$3,$4,$5,'dispatched' FROM runs WHERE id=$1 AND attempt=$2 AND status='running' ON CONFLICT DO NOTHING`,
		scope.RunID, scope.Attempt, scope.RoundID+"/"+scope.OperationID, name, args)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

func (s *Store) FinishEffect(ctx context.Context, scope agent.RunScope, result agent.ToolResult, toolErr string, uncertain bool) error {
	if toolErr != "" && result.Output == "" {
		result.Output = toolErr
	}
	state := "confirmed"
	if uncertain {
		state = "uncertain"
	}
	return s.saveEffectResult(ctx, scope, state, storedEffectResult{ToolResult: result, Error: toolErr})
}

func (s *Store) AcknowledgeUncertainEffect(ctx context.Context, scope agent.RunScope, result agent.ToolResult) error {
	return s.saveEffectResult(ctx, scope, "uncertain", storedEffectResult{ToolResult: result, UncertainAck: true})
}

func (s *Store) saveEffectResult(ctx context.Context, scope agent.RunScope, state string, result storedEffectResult) error {
	data, err := json.Marshal(result)
	if err != nil {
		return err
	}
	tag, err := s.db.Exec(ctx, `UPDATE run_effects e SET state=$4,result=$5
		FROM runs r WHERE r.id=e.run_id AND r.id=$1 AND r.attempt=$2 AND e.occurrence=$3 AND e.state IN ('dispatched','uncertain')`,
		scope.RunID, scope.Attempt, scope.RoundID+"/"+scope.OperationID, state, data)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

// DeleteDispatchedEffect removes a dispatched guard only when the target
// explicitly proved execution never started.
func (s *Store) DeleteDispatchedEffect(ctx context.Context, scope agent.RunScope) error {
	tag, err := s.db.Exec(ctx, `DELETE FROM run_effects e USING runs r
		WHERE r.id=e.run_id AND r.id=$1 AND r.attempt=$2 AND e.occurrence=$3 AND e.state='dispatched'`,
		scope.RunID, scope.Attempt, scope.RoundID+"/"+scope.OperationID)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

func (s *Store) RunContinuation(ctx context.Context, runID string) (RunCheckpoint, *agent.Compaction, error) {
	var checkpoint, compact []byte
	var answer string
	if err := s.db.QueryRow(ctx, `SELECT checkpoint,COALESCE(checkpoint_answer,''),run_compaction FROM runs WHERE id=$1`, runID).
		Scan(&checkpoint, &answer, &compact); err != nil {
		return RunCheckpoint{}, nil, err
	}
	var state RunCheckpoint
	if len(checkpoint) != 0 {
		if err := json.Unmarshal(checkpoint, &state); err != nil {
			return RunCheckpoint{}, nil, err
		}
	}
	state.Answer = answer
	var compaction *agent.Compaction
	if len(compact) != 0 {
		if err := json.Unmarshal(compact, &compaction); err != nil {
			return state, nil, err
		}
	}
	return state, compaction, nil
}

func durableTranscript(ctx context.Context, tx pgx.Tx, snapshot runtime.Snapshot, base int64) ([]agent.CanonicalMessage, error) {
	query := `SELECT c.seq,c.run_id,c.round_id,c.model_id,c.provider_id,c.payload FROM (
		SELECT ` + canonicalOrder + ` AS seq,COALESCE(run_id::text,'') AS run_id,round_id,model_id,provider_id,payload,0 AS lane
		FROM canonical_messages WHERE session_id=$1 AND NOT archived AND NOT staged AND ` + canonicalOrder + `<=$3 AND NOT $4
		AND ` + canonicalOrder + `>COALESCE((SELECT (run_compaction->>'ThroughSeq')::bigint FROM runs WHERE id=$2),0)
		UNION ALL SELECT seq,run_id::text,round_id,model_id,provider_id,payload,1
		FROM canonical_messages WHERE run_id=$2 AND NOT archived AND staged
	) c ORDER BY lane,seq`
	rows, err := tx.Query(ctx, query, snapshot.SessionID, snapshot.RunID, base, snapshot.Background)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	history := []agent.CanonicalMessage{}
	for rows.Next() {
		var item agent.CanonicalMessage
		if err := rows.Scan(&item.Seq, &item.RunID, &item.RoundID, &item.ModelID, &item.ProviderID, &item.Payload); err != nil {
			return nil, err
		}
		history = append(history, item)
	}
	return history, rows.Err()
}

func (s *Store) SaveRunCompaction(ctx context.Context, snapshot runtime.Snapshot, compact agent.Compaction) error {
	data, err := json.Marshal(compact)
	if err != nil {
		return err
	}
	tag, err := s.db.Exec(ctx, `UPDATE runs SET run_compaction=$3 WHERE id=$1 AND attempt=$2 AND status='running'`, snapshot.RunID, snapshot.Attempt, data)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

func (s *Store) ParkRun(ctx context.Context, snapshot runtime.Snapshot, choice RunCheckpoint) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	if err := tx.QueryRow(ctx, `SELECT COALESCE(max(`+canonicalOrder+`),0) FROM canonical_messages
		WHERE session_id=$1 AND NOT staged AND NOT archived`, snapshot.SessionID).Scan(&choice.ThreadHead); err != nil {
		return err
	}
	data, err := json.Marshal(choice)
	if err != nil {
		return err
	}
	items, err := marshalItems(snapshot.Items)
	if err != nil {
		return err
	}
	waiting, err := json.Marshal(snapshot.WaitingInput)
	if err != nil {
		return err
	}
	usage, _ := json.Marshal(snapshot.Usage)
	tag, err := tx.Exec(ctx, `UPDATE runs SET status='waiting_user',holds_thread=false,checkpoint=$3,checkpoint_answer=NULL,
		items=$4,waiting_input=$5,usage=$6,seq=$7,updated_at=$8 WHERE id=$1 AND attempt=$2 AND status='running'`,
		snapshot.RunID, snapshot.Attempt, data, items, waiting, usage, snapshot.Seq, snapshot.UpdatedAt)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return tx.Commit(ctx)
}

func (s *Store) AnswerCheckpoint(ctx context.Context, userID, runID, checkpointID, answer string) (runtime.Snapshot, error) {
	tag, err := s.db.Exec(ctx, `UPDATE runs r SET checkpoint_answer=$4,decisions=`+appendDecisionSQL("$4")+`,status='queued',seq=r.seq+1,updated_at=now(),waiting_input=NULL
		FROM sessions s WHERE r.session_id=s.id AND s.user_id=$1 AND r.id=$2 AND r.status='waiting_user' AND r.checkpoint->>'CheckpointID'=$3
		AND (r.checkpoint->>'ExpiresAt')::timestamptz>now()`, userID, runID, checkpointID, answer)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	if tag.RowsAffected() == 0 {
		return runtime.Snapshot{}, i18n.New("run_not_waiting")
	}
	return s.GetRun(ctx, userID, runID)
}

func (s *Store) CancelParkedRun(ctx context.Context, userID, runID, checkpointID string, expired bool) (runtime.Snapshot, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	defer tx.Rollback(context.Background())
	var threadID string
	if err := tx.QueryRow(ctx, `SELECT s.id::text FROM sessions s JOIN runs r ON r.session_id=s.id WHERE r.id=$2 AND s.user_id=$1 FOR UPDATE OF s`, userID, runID).Scan(&threadID); err != nil {
		return runtime.Snapshot{}, err
	}
	snapshot, err := scanRun(tx.QueryRow(ctx, `SELECT `+runColumns+` FROM runs r WHERE id=$1 AND status='waiting_user'
		AND checkpoint->>'CheckpointID'=$2 AND ((checkpoint->>'ExpiresAt')::timestamptz<=now())=$3 FOR UPDATE`, runID, checkpointID, expired))
	if err != nil {
		return snapshot, err
	}
	var decisions []byte
	err = tx.QueryRow(ctx, `UPDATE runs SET decisions=decisions||jsonb_build_array(waiting_input||jsonb_build_object(
		'at',now(),'outcome',CASE WHEN $2 THEN 'expired' ELSE 'stopped' END)) WHERE id=$1 AND jsonb_typeof(waiting_input)='object'
		RETURNING decisions`, runID, expired).Scan(&decisions)
	if err == nil {
		err = json.Unmarshal(decisions, &snapshot.Decisions)
	} else if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	if err != nil {
		return snapshot, err
	}
	snapshot.Status = runtime.StatusCancelled
	snapshot.UpdatedAt = time.Now().UTC()
	snapshot.Seq++
	snapshot.WaitingInput = nil
	snapshot = runtime.ReconcileTerminal(snapshot)
	if err := completeRunTx(ctx, tx, snapshot); err != nil {
		return snapshot, err
	}
	return snapshot, tx.Commit(ctx)
}

type ExpiredRun struct {
	UserID   string
	Snapshot runtime.Snapshot
}

func (s *Store) ExpireCheckpoints(ctx context.Context) ([]ExpiredRun, error) {
	rows, err := s.db.Query(ctx, `SELECT s.user_id,r.id::text,r.checkpoint->>'CheckpointID' FROM runs r JOIN sessions s ON s.id=r.session_id
		WHERE r.status='waiting_user' AND r.checkpoint IS NOT NULL AND (r.checkpoint->>'ExpiresAt')::timestamptz<=now() LIMIT 25`)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) ([3]string, error) {
		var v [3]string
		err := row.Scan(&v[0], &v[1], &v[2])
		return v, err
	})
	if err != nil {
		return nil, err
	}
	expired := make([]ExpiredRun, 0, len(items))
	for _, item := range items {
		snapshot, err := s.CancelParkedRun(ctx, item[0], item[1], item[2], true)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			return expired, err
		}
		expired = append(expired, ExpiredRun{UserID: item[0], Snapshot: snapshot})
	}
	return expired, nil
}

func (s *Store) ReturnClaim(ctx context.Context, runID string, attempt int64) error {
	_, err := s.db.Exec(ctx, `UPDATE runs SET status='queued',seq=seq+1 WHERE id=$1 AND attempt=$2 AND status='running'
		AND EXISTS(SELECT 1 FROM run_requests WHERE run_id=$1)`, runID, attempt)
	return err
}

func publishDurableTranscript(ctx context.Context, tx pgx.Tx, snapshot runtime.Snapshot) error {
	if snapshot.Background {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT round_id,payload FROM canonical_messages WHERE run_id=$1 AND staged AND NOT archived ORDER BY seq`, snapshot.RunID)
	if err != nil {
		return err
	}
	type occurrence struct{ round, call string }
	var pending []occurrence
	closed := map[occurrence]bool{}
	lastRole := ""
	for rows.Next() {
		var round string
		var payload []byte
		if err := rows.Scan(&round, &payload); err != nil {
			rows.Close()
			return err
		}
		var wire struct {
			Role       string                `json:"role"`
			ToolCallID string                `json:"tool_call_id"`
			ToolCalls  []struct{ ID string } `json:"tool_calls"`
		}
		if err := json.Unmarshal(payload, &wire); err != nil {
			rows.Close()
			return err
		}
		lastRole = wire.Role
		for _, call := range wire.ToolCalls {
			pending = append(pending, occurrence{round, call.ID})
		}
		if wire.Role == "tool" {
			closed[occurrence{round, wire.ToolCallID}] = true
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, call := range pending {
		if closed[call] {
			continue
		}
		var state string
		var result []byte
		err := tx.QueryRow(ctx, `SELECT state,result FROM run_effects WHERE run_id=$1 AND occurrence=$2`, snapshot.RunID, call.round+"/"+call.call).Scan(&state, &result)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		output := "The turn ended before this tool ran."
		if state == "confirmed" {
			var effect agent.ToolResult
			if err := json.Unmarshal(result, &effect); err != nil {
				return err
			}
			output = effect.Output
		} else if state != "" {
			output = "This operation may have run. Its outcome is unknown. Verify the external state before taking further action."
		} else {
			var delivery PeerDelivery
			err := tx.QueryRow(ctx, `SELECT d.id::text,r.id::text,r.session_id::text FROM bot_deliveries d JOIN runs r ON r.id=d.recipient_run_id
				WHERE d.sender_run_id=$1 AND d.occurrence=$2`, snapshot.RunID, call.round+"/"+call.call).Scan(&delivery.ID, &delivery.RunID, &delivery.SessionID)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if err == nil {
				receipt, _ := json.Marshal(delivery)
				output = string(receipt)
			}
		}
		payload, _ := json.Marshal(map[string]string{"role": "tool", "tool_call_id": call.call, "content": output})
		if _, err := tx.Exec(ctx, `INSERT INTO canonical_messages(session_id,run_id,round_id,payload,staged) VALUES($1,$2,$3,$4,true)`, snapshot.SessionID, snapshot.RunID, call.round, payload); err != nil {
			return err
		}
		lastRole = "tool"
	}
	if lastRole != "" && (lastRole != "assistant" || snapshot.Status != runtime.StatusCompleted) {
		content := runtime.PublicReply(snapshot)
		if snapshot.Status != runtime.StatusCompleted {
			content = fmt.Sprintf("The preceding turn ended with status %s. Its recorded text and actions are historical observations.\n%s", snapshot.Status, content)
		}
		payload, _ := json.Marshal(map[string]string{"role": "assistant", "content": content})
		if _, err := tx.Exec(ctx, `INSERT INTO canonical_messages(session_id,run_id,payload,staged) VALUES($1,$2,$3,true)`, snapshot.SessionID, snapshot.RunID, payload); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `WITH publish AS MATERIALIZED (
		SELECT seq,nextval(pg_get_serial_sequence('canonical_messages','seq')) AS position
		FROM (SELECT seq FROM canonical_messages WHERE run_id=$1 AND staged AND NOT archived ORDER BY seq) ordered
	) UPDATE canonical_messages c SET staged=false,published_seq=p.position FROM publish p WHERE c.seq=p.seq`, snapshot.RunID)
	return err
}
