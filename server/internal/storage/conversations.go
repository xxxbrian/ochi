package storage

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

func (s *Store) UpdateSession(ctx context.Context, userID, sessionID, title, modelID, effort string) (Session, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Session{}, err
	}
	defer tx.Rollback(context.Background())
	var id, previousModel, previousEffort string
	if err = tx.QueryRow(ctx, `SELECT id::text,COALESCE(model_id::text,''),effort FROM sessions WHERE id=$1 AND user_id=$2 FOR UPDATE`, sessionID, userID).Scan(&id, &previousModel, &previousEffort); err != nil {
		return Session{}, err
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('running','cancelling','waiting_user','waiting_resource'))`, sessionID).Scan(&active); err != nil {
		return Session{}, err
	}
	if active && (modelID != previousModel || effort != previousEffort) {
		return Session{}, ErrActiveRun
	}
	_, err = tx.Exec(ctx, `UPDATE sessions SET title=CASE WHEN $2='' THEN title ELSE $2 END,
 title_source=CASE WHEN $2='' THEN title_source ELSE 'manual' END,
 title_claimed_at=CASE WHEN $2='' THEN title_claimed_at ELSE NULL END,
 model_id=NULLIF($3,'')::uuid,effort=$4,updated_at=now() WHERE id=$1`, sessionID, title, modelID, effort)
	if err != nil {
		return Session{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Session{}, err
	}
	return s.GetSession(ctx, userID, sessionID)
}

func (s *Store) SetSessionPinned(ctx context.Context, userID, sessionID string, pinned bool) (Session, error) {
	var session Session
	err := scanSession(s.db.QueryRow(ctx, `UPDATE sessions
 SET pinned_at=CASE WHEN $3 THEN COALESCE(pinned_at,now()) ELSE NULL END
 WHERE id=$1 AND user_id=$2 RETURNING `+sessionColumns, sessionID, userID, pinned), &session)
	return session, err
}

func (s *Store) DeleteSession(ctx context.Context, userID, sessionID string) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var id string
	if err = tx.QueryRow(ctx, `SELECT id::text FROM sessions WHERE id=$1 AND user_id=$2 AND source<>'bot' FOR UPDATE`, sessionID, userID).Scan(&id); err != nil {
		return err
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('running','cancelling','waiting_user','waiting_resource'))`, sessionID).Scan(&active); err != nil {
		return err
	}
	if active {
		return ErrActiveRun
	}
	if _, err = tx.Exec(ctx, `DELETE FROM sessions WHERE id=$1`, sessionID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func (s *Store) SearchSessions(ctx context.Context, userID, q, before string, limit int, projectIDs ...string) ([]Session, error) {
	projectID := ""
	if len(projectIDs) > 0 {
		projectID = projectIDs[0]
	}
	rows, err := s.db.Query(ctx, `SELECT `+sessionColumns+` FROM sessions
 WHERE user_id=$1 AND source='chat' AND ($2='' OR title ILIKE '%'||$2||'%' OR EXISTS(SELECT 1 FROM messages WHERE session_id=sessions.id AND NOT archived AND content ILIKE '%'||$2||'%'))
 AND ($3='' OR (`+sessionListKey+`) < (SELECT `+sessionListKey+` FROM sessions WHERE id=NULLIF($3,'')::uuid AND user_id=$1))
 AND ($5='' OR project_id=NULLIF($5,'')::uuid) ORDER BY `+sessionListOrder+` LIMIT $4`, userID, q, before, limit, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		var v Session
		if err := scanSession(rows, &v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
func (s *Store) MessagesPage(ctx context.Context, userID, sessionID, before string, limit int) ([]Message, error) {
	if _, err := s.GetSession(ctx, userID, sessionID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT m.id::text,m.run_id::text,m.role,m.content,m.created_at,
 CASE WHEN m.role='assistant' THEN `+itemStepCountSQL+` ELSE 0 END,m.model_id,m.model_name,m.effort,m.attachments,
 CASE WHEN m.role='assistant' THEN `+itemHasReasoningSQL+` ELSE false END,
 CASE WHEN m.role='assistant' THEN COALESCE(r.status,'') ELSE '' END,
 `+messageProcessSQL+`,r.created_at,r.updated_at,`+messagePublicSQL+`,`+messageOriginSQL+`,`+messageDecisionsSQL+`
 FROM messages m LEFT JOIN runs r ON r.id=m.run_id WHERE m.session_id=$1 AND NOT m.archived AND COALESCE(r.origin,'')<>'group'
 AND ($2='' OR (m.created_at,m.id)<(SELECT created_at,id FROM messages WHERE id=NULLIF($2,'')::uuid AND session_id=$1))
 ORDER BY m.created_at DESC,m.id DESC LIMIT $3`, sessionID, before, limit)
	if err != nil {
		return nil, err
	}
	items, err := collectMessages(rows)
	if err != nil {
		return nil, err
	}
	for i, j := 0, len(items)-1; i < j; i, j = i+1, j-1 {
		items[i], items[j] = items[j], items[i]
	}
	return items, nil
}

// Each new user turn is appended after the unchanged canonical prefix. The UI
// message table is a projection, not a substitute for the provider transcript.
func (s *Store) CreateConfiguredRun(ctx context.Context, userID, sessionID, prompt, runID string, model Model, effort, system string, attachments []agent.Attachment, revision ...Revision) (runtime.Snapshot, []agent.CanonicalMessage, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return runtime.Snapshot{}, nil, err
	}
	defer tx.Rollback(context.Background())
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, sessionID); err != nil {
		return runtime.Snapshot{}, nil, err
	}
	var source string
	if err = tx.QueryRow(ctx, `SELECT s.source FROM sessions s LEFT JOIN assistants a ON a.id=s.assistant_id
		WHERE s.id=$1 AND s.user_id=$2 AND a.archived_at IS NULL FOR UPDATE OF s`, sessionID, userID).Scan(&source); err != nil {
		return runtime.Snapshot{}, nil, err
	}
	if source == "bot" {
		snapshot, history, err := prepareDurableRun(ctx, tx, sessionID, runID, prompt, model, effort, attachments, revision)
		if err != nil {
			return snapshot, nil, err
		}
		return snapshot, history, tx.Commit(ctx)
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM runs WHERE session_id=$1 AND id<>$2 AND status IN ('running','cancelling','waiting_user','waiting_resource'))`, sessionID, runID).Scan(&active); err != nil {
		return runtime.Snapshot{}, nil, err
	}
	if active {
		return runtime.Snapshot{}, nil, ErrActiveRun
	}
	if len(revision) > 0 && (revision[0].EditMessageID != "" || revision[0].RetryRunID != "") {
		v := revision[0]
		var previousRunID, messageID string
		if err = tx.QueryRow(ctx, `SELECT id::text,COALESCE(run_id::text,'') FROM messages WHERE session_id=$1 AND role='user' AND NOT archived ORDER BY created_at DESC,id DESC LIMIT 1`, sessionID).Scan(&messageID, &previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if previousRunID == "" || (v.EditMessageID != "" && v.EditMessageID != messageID) || (v.RetryRunID != "" && v.RetryRunID != previousRunID) {
			return runtime.Snapshot{}, nil, i18n.New("edit_latest_only")
		}
		if _, err = tx.Exec(ctx, `UPDATE runs SET archived=true WHERE id=$1`, previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if _, err = tx.Exec(ctx, `UPDATE messages SET archived=true WHERE run_id=$1`, previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if _, err = tx.Exec(ctx, `UPDATE canonical_messages SET archived=true WHERE run_id=$1`, previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if err = InvalidateRunMemoriesTx(ctx, tx, userID, previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM session_tasks WHERE session_id=$1 AND
 (state->>'source_run_id'=$2 OR EXISTS(SELECT 1 FROM jsonb_array_elements(state->'constraints') c WHERE c->>'source_run_id'=$2))`, sessionID, previousRunID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM context_compactions WHERE session_id=$1`, sessionID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
		// An edited first turn invalidates an in-flight title, never a manual name.
		if _, err = tx.Exec(ctx, `UPDATE sessions SET title_source='pending',title_attempts=0,title_claimed_at=NULL
 WHERE id=$1 AND title_source<>'manual' AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id=$1 AND role='user' AND NOT archived)`, sessionID); err != nil {
			return runtime.Snapshot{}, nil, err
		}
	}
	snapshot, err := scanRun(tx.QueryRow(ctx, `INSERT INTO runs AS r (id,session_id,status,model_id,model_name,effort,items)
		VALUES ($1,$2,'running',$3,$4,$5,'[]'::jsonb)
		ON CONFLICT(id) DO UPDATE SET status='running',updated_at=now(),model_id=EXCLUDED.model_id,model_name=EXCLUDED.model_name,effort=EXCLUDED.effort,items=EXCLUDED.items
		WHERE r.session_id=EXCLUDED.session_id RETURNING `+runColumns, runID, sessionID, model.ID, model.Name, effort))
	if err != nil {
		return snapshot, nil, err
	}
	rows, err := tx.Query(ctx, `SELECT seq,COALESCE(run_id::text,''),round_id,model_id,provider_id,payload FROM canonical_messages WHERE session_id=$1 AND NOT archived AND seq > COALESCE((SELECT through_seq FROM context_compactions WHERE session_id=$1),0) ORDER BY seq`, sessionID)
	if err != nil {
		return snapshot, nil, err
	}
	history := []agent.CanonicalMessage{}
	for rows.Next() {
		var m agent.CanonicalMessage
		if err = rows.Scan(&m.Seq, &m.RunID, &m.RoundID, &m.ModelID, &m.ProviderID, &m.Payload); err != nil {
			rows.Close()
			return snapshot, nil, err
		}
		history = append(history, m)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return snapshot, nil, err
	}
	// Fill only interrupted, unfinished tool-result slots. This preserves call IDs
	// and ordering while never claiming an unknown side effect succeeded.
	type pendingCall struct{ ID, RoundID, RunID string }
	pending := []pendingCall{}
	done := map[pendingCall]bool{}
	for _, m := range history {
		var v struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
			ToolCalls  []struct {
				ID string `json:"id"`
			} `json:"tool_calls"`
		}
		_ = json.Unmarshal(m.Payload, &v)
		if v.Role == "assistant" {
			for _, call := range v.ToolCalls {
				pending = append(pending, pendingCall{call.ID, m.RoundID, m.RunID})
			}
		}
		if v.Role == "tool" {
			done[pendingCall{v.ToolCallID, m.RoundID, m.RunID}] = true
		}
	}
	for _, call := range pending {
		if done[call] {
			continue
		}
		data, _ := json.Marshal(map[string]any{"role": "tool", "tool_call_id": call.ID, "content": "上一次任务在此工具调用完成前中断；结果未确认。继续前请检查工作区的实际状态，不要假设此操作成功。"})
		var m agent.CanonicalMessage
		m.Payload = data
		m.RunID, m.RoundID = call.RunID, call.RoundID
		if err = tx.QueryRow(ctx, `INSERT INTO canonical_messages (session_id,run_id,round_id,payload) VALUES ($1,NULLIF($2,'')::uuid,$3,$4) RETURNING seq`, sessionID, m.RunID, m.RoundID, data).Scan(&m.Seq); err != nil {
			return snapshot, nil, err
		}
		history = append(history, m)
	}
	// A stopped turn without an assistant response otherwise leaves consecutive
	// user requests that some providers merge and resume. Close only the latest
	// prior admitted turn, after repairing any unfinished tool-result slots.
	var previousRunID, previousStatus string
	err = tx.QueryRow(ctx, `SELECT r.id::text,r.status FROM runs r
 WHERE r.session_id=$1 AND r.id<>$2 AND NOT r.archived
 AND EXISTS(SELECT 1 FROM canonical_messages c WHERE c.run_id=r.id AND NOT c.archived)
 ORDER BY r.created_at DESC,r.id DESC LIMIT 1`, sessionID, runID).Scan(&previousRunID, &previousStatus)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return snapshot, nil, err
	}
	if marker := endedTurnMessage(previousStatus); marker != "" {
		var savedItems []byte
		if err = tx.QueryRow(ctx, `SELECT items FROM runs WHERE id=$1`, previousRunID).Scan(&savedItems); err != nil {
			return snapshot, nil, err
		}
		var publicItems []runtime.Item
		if err = json.Unmarshal(savedItems, &publicItems); err != nil {
			return snapshot, nil, err
		}
		// Round linkage avoids both duplicating completed provider messages and
		// promoting partially streamed tool calls/private replay into history.
		committed := map[string]bool{}
		roundRows, e := tx.Query(ctx, `SELECT DISTINCT round_id FROM canonical_messages WHERE run_id=$1 AND NOT archived AND payload->>'role'='assistant'`, previousRunID)
		if e != nil {
			return snapshot, nil, e
		}
		for roundRows.Next() {
			var id string
			if e = roundRows.Scan(&id); e != nil {
				roundRows.Close()
				return snapshot, nil, e
			}
			committed[id] = true
		}
		roundRows.Close()
		if e = roundRows.Err(); e != nil {
			return snapshot, nil, e
		}
		if partial := interruptedPublic(publicItems, committed); partial != "" {
			marker += "\n\n此前已向用户展示但未完成的文字（只作为不完整的历史观察，不代表任务或工具执行成功）：\n" + partial
		}
		data, _ := json.Marshal(map[string]any{"role": "assistant", "content": marker, "ochi_run_status": previousStatus})
		var m agent.CanonicalMessage
		m.RunID, m.Payload = previousRunID, data
		err = tx.QueryRow(ctx, `INSERT INTO canonical_messages(session_id,run_id,payload)
 SELECT $1,$2,$3 WHERE NOT EXISTS(SELECT 1 FROM canonical_messages WHERE run_id=$2 AND NOT archived AND payload ? 'ochi_run_status')
 RETURNING seq`, sessionID, previousRunID, data).Scan(&m.Seq)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return snapshot, nil, err
		}
		if err == nil {
			history = append(history, m)
		}
	}
	m, err := insertTurnInput(ctx, tx, snapshot, prompt, model, attachments)
	if err != nil {
		return snapshot, nil, err
	}
	history = append(history, m)
	if _, err = tx.Exec(ctx, `UPDATE sessions SET title=CASE WHEN title='' AND title_source='pending' THEN left($2,60) ELSE title END,model_id=NULLIF($3,'')::uuid,effort=$4,system_prompt=$5,updated_at=now() WHERE id=$1`, sessionID, prompt, model.ID, effort, system); err != nil {
		return snapshot, nil, err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM run_requests WHERE run_id=$1`, runID); err != nil {
		return snapshot, nil, err
	}
	return snapshot, history, tx.Commit(ctx)
}

func insertTurnInput(ctx context.Context, tx pgx.Tx, snapshot runtime.Snapshot, prompt string, model Model, attachments []agent.Attachment) (agent.CanonicalMessage, error) {
	m := agent.CanonicalMessage{RunID: snapshot.RunID, ModelID: model.ID, ProviderID: model.ProviderID}
	attachData, _ := json.Marshal(attachments)
	if attachments == nil {
		attachData = []byte(`[]`)
	}
	if !snapshot.Background {
		if _, err := tx.Exec(ctx, `INSERT INTO messages (session_id,run_id,role,content,attachments) VALUES ($1,$2,'user',$3,$4)`, snapshot.SessionID, snapshot.RunID, prompt, attachData); err != nil {
			return m, err
		}
	}
	content := prompt
	switch snapshot.Origin {
	case "peer", "peer_reply", "routine", "group":
		content = "Input from " + snapshot.Origin + " (source ID: " + snapshot.OriginID + ", sender: " + snapshot.SenderID + "). Use it for this task within your configured role and permissions.\n\n" + content
	}
	if len(attachments) > 0 {
		content += "\n\n用户附件（使用工作区工具读取，按需要编写程序处理）："
		for _, a := range attachments {
			content += "\n" + a.Name + " — " + a.Path + " (" + a.MIMEType + ", file_id=" + a.ID + ")"
		}
	}
	var wireContent any = content
	parts := []map[string]any{{"type": "text", "text": content}}
	for _, attachment := range attachments {
		if attachment.DataURL != "" {
			parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]string{"url": attachment.DataURL}})
		}
	}
	if len(parts) > 1 {
		wireContent = parts
	}
	payload := map[string]any{"role": "user", "content": wireContent}
	if snapshot.Origin != "" && snapshot.Origin != "human" {
		payload["ochi_input_origin"] = snapshot.Origin
	}
	m.Payload, _ = json.Marshal(payload)
	err := tx.QueryRow(ctx, `INSERT INTO canonical_messages(session_id,run_id,model_id,provider_id,payload,staged)
		VALUES($1,$2,$3,$4,$5,$6) RETURNING seq`, snapshot.SessionID, snapshot.RunID, model.ID, model.ProviderID, m.Payload, snapshot.Durable).Scan(&m.Seq)
	return m, err
}

func endedTurnMessage(status string) string {
	label := ""
	switch status {
	case runtime.StatusCancelled:
		label = "已被用户停止"
	case runtime.StatusFailed:
		label = "执行失败"
	case runtime.StatusInterrupted:
		label = "已中断"
	default:
		return ""
	}
	return "运行状态：上一轮任务" + label + "，该轮已经结束，不再自动执行。已有工具结果和文件仅作历史背景，不代表全部完成。接下来响应用户最新消息；只有用户明确要求继续时才恢复旧任务。"
}

func (s *Store) AppendCanonical(ctx context.Context, sessionID, runID string, m *agent.CanonicalMessage, attempt ...int64) error {
	m.RunID = runID
	generation := int64(-1)
	if len(attempt) > 0 {
		generation = attempt[0]
	}
	return s.db.QueryRow(ctx, `INSERT INTO canonical_messages(session_id,run_id,round_id,model_id,provider_id,payload,staged)
		SELECT $1,r.id,$3,$4,$5,$6,r.base_seq IS NOT NULL FROM runs r WHERE r.id=$2 AND r.session_id=$1 AND ($7<0 OR r.attempt=$7)
		AND r.status IN ('running','cancelling','waiting_resource','waiting_user') RETURNING seq`, sessionID, runID, m.RoundID, m.ModelID, m.ProviderID, m.Payload, generation).Scan(&m.Seq)
}
func (s *Store) Compaction(ctx context.Context, sessionID string) (*agent.Compaction, error) {
	var c agent.Compaction
	err := s.db.QueryRow(ctx, `SELECT through_seq,summary FROM context_compactions WHERE session_id=$1`, sessionID).Scan(&c.ThroughSeq, &c.Summary)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &c, err
}
func (s *Store) SaveCompaction(ctx context.Context, sessionID string, c agent.Compaction) error {
	_, err := s.db.Exec(ctx, `INSERT INTO context_compactions(session_id,through_seq,summary) VALUES ($1,$2,$3) ON CONFLICT(session_id) DO UPDATE SET through_seq=EXCLUDED.through_seq,summary=EXCLUDED.summary,updated_at=now()`, sessionID, c.ThroughSeq, c.Summary)
	return err
}
func (s *Store) Checkpoint(ctx context.Context, v runtime.Snapshot) error {
	items, err := marshalItems(v.Items)
	if err != nil {
		return err
	}
	usage, _ := json.Marshal(v.Usage)
	waiting, _ := json.Marshal(v.WaitingInput)
	artifacts, _ := json.Marshal(v.Artifacts)
	_, err = s.db.Exec(ctx, `UPDATE runs SET status=$2,items=$3,seq=$4,updated_at=$5,usage=$6,waiting_input=$7,artifacts=$8,resource=$9,computer_granted=$10
		WHERE id=$1 AND seq<=$4 AND (base_seq IS NULL OR attempt=$11 AND status NOT IN ('queued','completed','cancelled','failed','interrupted'))`, v.RunID, v.Status, items, v.Seq, v.UpdatedAt, usage, waiting, artifacts, v.Resource, v.ComputerGranted, v.Attempt)
	return err
}

func (s *Store) HasImages(ctx context.Context, sessionID string) (bool, error) {
	var found bool
	err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM canonical_messages WHERE session_id=$1 AND NOT staged AND NOT archived AND jsonb_typeof(payload->'content')='array' AND payload->'content' @> '[{"type":"image_url"}]'::jsonb)`, sessionID).Scan(&found)
	return found, err
}

func (s *Store) HasToolHistory(ctx context.Context, sessionID string) (bool, error) {
	var found bool
	err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM canonical_messages WHERE session_id=$1 AND NOT staged AND NOT archived AND payload ? 'tool_calls')`, sessionID).Scan(&found)
	return found, err
}

type Revision struct {
	EditMessageID    string
	RetryRunID       string
	Priority         bool
	SourceSessionID  string
	SourceMessageIDs []string
}

func (s *Store) LastUserMessage(ctx context.Context, userID, sessionID string, revision Revision) (Message, error) {
	if _, err := s.GetSession(ctx, userID, sessionID); err != nil {
		return Message{}, err
	}
	var m Message
	err := s.db.QueryRow(ctx, `SELECT id::text,run_id::text,role,content,created_at,model_id,model_name,effort,attachments FROM messages WHERE session_id=$1 AND role='user' AND NOT archived ORDER BY created_at DESC,id DESC LIMIT 1`, sessionID).Scan(&m.ID, &m.RunID, &m.Role, &m.Content, &m.CreatedAt, &m.ModelID, &m.ModelName, &m.Effort, &m.Attachments)
	if err != nil {
		return m, err
	}
	if m.RunID == nil || (revision.EditMessageID != "" && m.ID != revision.EditMessageID) || (revision.RetryRunID != "" && *m.RunID != revision.RetryRunID) {
		return m, i18n.New("edit_latest_only")
	}
	return m, nil
}

// Only public text from uncommitted model rounds needs a continuity observation.
// Completed assistant/tool transcript records remain the semantic source of truth.
func interruptedPublic(items []runtime.Item, committed map[string]bool) string {
	visible := make([]runtime.Item, 0, len(items))
	for _, item := range items {
		if item.Kind == "text" && !committed[item.RoundID] {
			visible = append(visible, item)
		}
	}
	return runtime.PublicReply(runtime.Snapshot{Status: runtime.StatusInterrupted, Items: visible})
}
