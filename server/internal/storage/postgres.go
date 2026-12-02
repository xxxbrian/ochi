package storage

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

//go:embed schema.sql
var schemaSQL string

var ErrActiveRun = i18n.New("session_busy")

type Store struct{ db *pgxpool.Pool }

type Session struct {
	ID              string     `json:"id"`
	AssistantID     string     `json:"assistant_id,omitempty"`
	Source          string     `json:"source"`
	Title           string     `json:"title"`
	TitleSource     string     `json:"title_source"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
	PinnedAt        *time.Time `json:"pinned_at"`
	ModelID         string     `json:"model_id,omitempty"`
	Effort          string     `json:"effort"`
	SystemPrompt    string     `json:"-"`
	ProjectID       string     `json:"project_id,omitempty"`
	WorkspacePath   string     `json:"workspace_path"`
	RunStatus       string     `json:"run_status,omitempty"`
	ActiveRunID     string     `json:"active_run_id,omitempty"`
	QueuedCount     int        `json:"queued_count"`
	ComputerEnabled bool       `json:"computer_enabled"`
	MemoryEnabled   bool       `json:"memory_enabled"`
}

type Message struct {
	ID           string          `json:"id"`
	RunID        *string         `json:"run_id,omitempty"`
	RunStatus    string          `json:"run_status,omitempty"`
	RunError     string          `json:"run_error,omitempty"`
	RunErrorCode string          `json:"run_error_code,omitempty"`
	RunCreatedAt *time.Time      `json:"run_created_at,omitempty"`
	RunUpdatedAt *time.Time      `json:"run_updated_at,omitempty"`
	Role         string          `json:"role"`
	Content      string          `json:"content"`
	StepCount    int             `json:"step_count"`
	HasReasoning bool            `json:"has_reasoning"`
	HasProcess   bool            `json:"has_process"`
	CreatedAt    time.Time       `json:"created_at"`
	ModelID      string          `json:"model_id,omitempty"`
	ModelName    string          `json:"model_name,omitempty"`
	Effort       string          `json:"effort,omitempty"`
	Attachments  json.RawMessage `json:"attachments"`
	agent.RunOrigin
	BotSuggestion     string              `json:"bot_suggestion,omitempty"`
	BotSuggestionName string              `json:"bot_suggestion_name,omitempty"`
	Decisions         []agent.RunDecision `json:"decisions,omitempty"`
}

func Open(ctx context.Context, url string) (*Store, error) {
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if err := db.Ping(ctx); err != nil {
		db.Close()
		return nil, err
	}
	store := &Store{db: db}
	if err := store.initialize(ctx); err != nil {
		db.Close()
		return nil, err
	}
	if err := store.recoverStartup(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
}

func (s *Store) recoverStartup(ctx context.Context) error {
	// A browser reconnect is supported, but process restart is not automatic
	// agent resumption. Persist that distinction rather than leaving runs stuck.
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	rows, err := tx.Query(ctx, `UPDATE runs r SET status='interrupted',error=$1,error_code='run_interrupted',updated_at=now(),seq=seq+1
 WHERE status IN ('running','cancelling','waiting_user','waiting_resource') AND base_seq IS NULL AND NOT EXISTS(SELECT 1 FROM run_requests q WHERE q.run_id=r.id)
 RETURNING `+runColumns, i18n.Text(i18n.English, "run_interrupted", nil))
	if err != nil {
		return err
	}
	var interrupted []runtime.Snapshot
	for rows.Next() {
		snapshot, scanErr := scanRun(rows)
		if scanErr != nil {
			rows.Close()
			return scanErr
		}
		interrupted = append(interrupted, snapshot)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	// A checkpoint has no assistant history row yet. Finalize its public
	// projection atomically with interruption so later turns cannot hide it.
	for _, snapshot := range interrupted {
		if err = completeRunTx(ctx, tx, snapshot); err != nil {
			return err
		}
	}
	// A request is deleted in the same transaction that appends its canonical
	// user turn. A claimed-but-not-admitted input is therefore safe to requeue.
	if _, err = tx.Exec(ctx, `UPDATE runs SET status='queued',error=NULL,error_code='',resource='',updated_at=now(),seq=seq+1
		WHERE (status IN ('running','waiting_resource') OR base_seq IS NULL AND status IN ('cancelling','waiting_user','interrupted'))
		AND EXISTS(SELECT 1 FROM run_requests q WHERE q.run_id=runs.id)`); err != nil {
		return err
	}
	rows, err = tx.Query(ctx, `SELECT `+runColumns+` FROM runs r WHERE base_seq IS NOT NULL AND status='cancelling'`)
	if err != nil {
		return err
	}
	cancelled, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (runtime.Snapshot, error) { return scanRun(row) })
	if err != nil {
		return err
	}
	for _, snapshot := range cancelled {
		snapshot.Status, snapshot.UpdatedAt, snapshot.Seq = runtime.StatusCancelled, time.Now().UTC(), snapshot.Seq+1
		snapshot = runtime.ReconcileTerminal(snapshot)
		if err = completeRunTx(ctx, tx, snapshot); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) Close() { s.db.Close() }

func (s *Store) initialize(ctx context.Context) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var initialized bool
	if err = tx.QueryRow(ctx, `SELECT to_regclass(format('%I.sessions',current_schema())) IS NOT NULL`).Scan(&initialized); err != nil {
		return err
	}
	// Existing deployments are updated explicitly, never by replaying old designs.
	if !initialized {
		if _, err = tx.Exec(ctx, schemaSQL); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

const sessionColumns = `id::text,title,created_at,updated_at,COALESCE(model_id::text,''),effort,system_prompt,COALESCE(project_id::text,''),workspace_path,
 COALESCE((SELECT status FROM runs WHERE session_id=sessions.id AND NOT archived AND NOT background ORDER BY ` + foregroundRunOrder + ` LIMIT 1),''),
 COALESCE((SELECT id::text FROM runs WHERE session_id=sessions.id AND holds_thread AND status IN ('running','waiting_user','waiting_resource','cancelling') LIMIT 1),''),
 (SELECT count(*) FROM runs WHERE session_id=sessions.id AND status='queued' AND NOT background),computer_enabled,memory_enabled,title_source,pinned_at,COALESCE(assistant_id::text,''),source`

func scanSession(row pgx.Row, session *Session, extra ...any) error {
	fields := []any{&session.ID, &session.Title, &session.CreatedAt, &session.UpdatedAt, &session.ModelID, &session.Effort, &session.SystemPrompt, &session.ProjectID, &session.WorkspacePath, &session.RunStatus, &session.ActiveRunID, &session.QueuedCount, &session.ComputerEnabled, &session.MemoryEnabled, &session.TitleSource, &session.PinnedAt, &session.AssistantID, &session.Source}
	return row.Scan(append(fields, extra...)...)
}

func (s *Store) CreateSession(ctx context.Context, userID string, projectIDs ...string) (Session, error) {
	var projectID string
	if len(projectIDs) > 0 {
		projectID = projectIDs[0]
	}
	return s.CreateSessionWithMemory(ctx, userID, projectID, true)
}

func (s *Store) CreateSessionWithMemory(ctx context.Context, userID, projectID string, memoryEnabled bool) (Session, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Session{}, err
	}
	defer tx.Rollback(context.Background())
	assistantID, err := mainAssistantTx(ctx, tx, userID)
	if err != nil {
		return Session{}, err
	}
	var path string
	if projectID != "" {
		if err = tx.QueryRow(ctx, `SELECT workspace_path FROM projects WHERE id=$1 AND user_id=$2`, projectID, userID).Scan(&path); err != nil {
			return Session{}, err
		}
	}
	var id string
	if err = tx.QueryRow(ctx, `INSERT INTO sessions(user_id,project_id,workspace_path,computer_enabled,memory_enabled,assistant_id) VALUES($1,NULLIF($2,'')::uuid,$3,CASE WHEN $2<>'' THEN true ELSE COALESCE((SELECT computer_default FROM user_preferences WHERE user_id=$1),false) END,$4,$5) RETURNING id::text`, userID, projectID, path, memoryEnabled, assistantID).Scan(&id); err != nil {
		return Session{}, err
	}
	if path == "" {
		if _, err = tx.Exec(ctx, `UPDATE sessions SET workspace_path='/data/work/'||to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD-HH24MI')||'-'||id::text WHERE id=$1`, id); err != nil {
			return Session{}, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return Session{}, err
	}
	return s.GetSession(ctx, userID, id)
}

func (s *Store) SessionMemoryEnabled(ctx context.Context, userID, sessionID string) (bool, error) {
	enabled, _, err := s.SessionMemorySettings(ctx, userID, sessionID)
	return enabled, err
}

func (s *Store) SessionMemorySettings(ctx context.Context, userID, sessionID string) (enabled bool, revision int64, err error) {
	err = s.db.QueryRow(ctx, `SELECT s.memory_enabled AND COALESCE(p.memory_enabled,true) AND s.source<>'bot',COALESCE(p.memory_revision,0)
 FROM sessions s LEFT JOIN user_preferences p ON p.user_id=s.user_id WHERE s.id=$1 AND s.user_id=$2`, sessionID, userID).Scan(&enabled, &revision)
	return
}

func (s *Store) ListSessions(ctx context.Context, userID string) ([]Session, error) {
	return s.SearchSessions(ctx, userID, "", "", 200)
}

func (s *Store) GetSession(ctx context.Context, userID, sessionID string) (Session, error) {
	var session Session
	err := scanSession(s.db.QueryRow(ctx, `SELECT `+sessionColumns+` FROM sessions WHERE id=$1 AND user_id=$2`, sessionID, userID), &session)
	return session, err
}

func (s *Store) LatestRun(ctx context.Context, userID, sessionID string) (*runtime.Snapshot, error) {
	snapshot, err := scanRun(s.db.QueryRow(ctx, `SELECT `+runColumns+`
		FROM runs r JOIN sessions s ON s.id=r.session_id
		WHERE r.session_id=$1 AND s.user_id=$2 AND NOT r.archived AND NOT r.background ORDER BY CASE WHEN r.holds_thread AND r.status IN ('running','waiting_user','waiting_resource','cancelling') THEN 0 WHEN r.status='queued' THEN 1 ELSE 2 END,r.created_at DESC,r.id DESC LIMIT 1`, sessionID, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &snapshot, nil
}

// CompleteRun commits the visible final reply separately from the complete
// canonical tool transcript, whose messages are checkpointed during execution.
func (s *Store) CompleteRun(ctx context.Context, snapshot runtime.Snapshot) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	if snapshot.Durable {
		var id string
		if err := tx.QueryRow(ctx, `SELECT id::text FROM sessions WHERE id=$1 FOR UPDATE`, snapshot.SessionID).Scan(&id); err != nil {
			return err
		}
	}
	if err = completeRunTx(ctx, tx, snapshot); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func completeRunTx(ctx context.Context, tx pgx.Tx, snapshot runtime.Snapshot) error {
	items, err := marshalItems(snapshot.Items)
	if err != nil {
		return err
	}
	usage, _ := json.Marshal(snapshot.Usage)
	waiting, _ := json.Marshal(snapshot.WaitingInput)
	artifacts, _ := json.Marshal(snapshot.Artifacts)
	var sessionID string
	err = tx.QueryRow(ctx, `UPDATE runs SET status=$2,error=NULLIF($3,''),items=$4,seq=$5,updated_at=$6,usage=$7,waiting_input=$8,artifacts=$9,resource=$10,computer_granted=$11,error_code=$12,checkpoint=NULL,checkpoint_answer=NULL
		WHERE id=$1 AND seq<=$5 AND (base_seq IS NULL OR attempt=$13 AND status IN ('running','waiting_user','waiting_resource','cancelling','queued')) RETURNING session_id::text`,
		snapshot.RunID, snapshot.Status, snapshot.Error, items, snapshot.Seq, snapshot.UpdatedAt, usage, waiting, artifacts, snapshot.Resource, snapshot.ComputerGranted, snapshot.ErrorCode, snapshot.Attempt).Scan(&sessionID)
	if err != nil {
		return err
	}
	if snapshot.Durable {
		if err := publishDurableTranscript(ctx, tx, snapshot); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM run_requests WHERE run_id=$1`, snapshot.RunID); err != nil {
		return err
	}
	if snapshot.Background || len(snapshot.Items) > 0 || len(snapshot.Artifacts) > 0 || snapshot.Status != runtime.StatusCompleted {
		content := runtime.PublicReply(snapshot)
		_, err = tx.Exec(ctx, `INSERT INTO messages (session_id,run_id,role,content,model_id,model_name,effort,attachments) VALUES ($1,$2,'assistant',$3,$4,$5,$6,$7)
   ON CONFLICT (run_id) WHERE role='assistant' DO UPDATE SET content=EXCLUDED.content,attachments=EXCLUDED.attachments`, sessionID, snapshot.RunID, content, snapshot.ModelID, snapshot.ModelName, snapshot.Effort, artifacts)
		if err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `UPDATE sessions SET updated_at=now() WHERE id=$1`, sessionID); err != nil {
		return err
	}
	if err = queueLateInstructionsTx(ctx, tx, snapshot.RunID); err != nil {
		return err
	}
	if snapshot.Status == runtime.StatusCompleted {
		if err = enqueueMemoryJobTx(ctx, tx, snapshot.RunID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) GetRun(ctx context.Context, userID, runID string) (runtime.Snapshot, error) {
	snapshot, err := scanRun(s.db.QueryRow(ctx, `SELECT `+runColumns+`
		FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND s.user_id=$2`, runID, userID))
	if err != nil {
		return runtime.Snapshot{}, err
	}
	return snapshot, nil
}

func (s *Store) Messages(ctx context.Context, userID, sessionID string) ([]Message, error) {
	if _, err := s.GetSession(ctx, userID, sessionID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT m.id::text, m.run_id::text, m.role, m.content, m.created_at,
		CASE WHEN m.role='assistant' THEN `+itemStepCountSQL+` ELSE 0 END, m.model_id, m.model_name, m.effort, m.attachments,
		CASE WHEN m.role='assistant' THEN `+itemHasReasoningSQL+` ELSE false END,
		CASE WHEN m.role='assistant' THEN COALESCE(r.status,'') ELSE '' END,
		`+messageProcessSQL+`,r.created_at,r.updated_at,`+messagePublicSQL+`,`+messageOriginSQL+`,`+messageDecisionsSQL+`
		FROM messages m LEFT JOIN runs r ON r.id=m.run_id WHERE m.session_id=$1 AND NOT m.archived AND COALESCE(r.origin,'')<>'group'
		ORDER BY m.created_at, CASE WHEN m.role='user' THEN 0 ELSE 1 END, m.id`, sessionID)
	if err != nil {
		return nil, err
	}
	return collectMessages(rows)
}

func collectMessages(rows pgx.Rows) ([]Message, error) {
	defer rows.Close()
	items := make([]Message, 0)
	for rows.Next() {
		var item Message
		var publicJSON, decisions []byte
		if err := rows.Scan(&item.ID, &item.RunID, &item.Role, &item.Content, &item.CreatedAt, &item.StepCount, &item.ModelID, &item.ModelName, &item.Effort, &item.Attachments, &item.HasReasoning, &item.RunStatus, &item.HasProcess, &item.RunCreatedAt, &item.RunUpdatedAt, &item.RunError, &item.RunErrorCode, &publicJSON, &item.Origin, &item.OriginID, &item.OriginName, &item.SenderID, &item.Background, &item.BotSuggestion, &item.BotSuggestionName, &decisions); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(decisions, &item.Decisions); err != nil {
			return nil, err
		}
		if item.Role == "assistant" && runtime.IsTerminal(item.RunStatus) {
			var items []runtime.Item
			if err := json.Unmarshal(publicJSON, &items); err != nil {
				return nil, err
			}
			item.Content = runtime.PublicReply(runtime.Snapshot{Status: item.RunStatus, Items: items})
		}
		if item.Role != "assistant" {
			item.RunError, item.RunErrorCode = "", ""
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
