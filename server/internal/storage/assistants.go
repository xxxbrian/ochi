package storage

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/i18n"
)

type Assistant struct {
	ID           string     `json:"id"`
	UserID       string     `json:"-"`
	Kind         string     `json:"kind"`
	ComputerID   string     `json:"-"`
	SessionID    string     `json:"session_id,omitempty"`
	Name         string     `json:"name"`
	Description  string     `json:"description"`
	Instructions string     `json:"instructions,omitempty"`
	Avatar       string     `json:"avatar"`
	ArchivedAt   *time.Time `json:"archived_at,omitempty"`
	Version      int64      `json:"version"`
}

const assistantColumns = `a.id::text,a.user_id,a.kind,a.computer_id,COALESCE(s.id::text,''),a.name,a.description,a.instructions,a.avatar,a.archived_at,a.version`
const assistantThread = ` FROM assistants a LEFT JOIN sessions s ON s.assistant_id=a.id AND s.source='bot' `

func (a *Assistant) scanTargets() []any {
	return []any{&a.ID, &a.UserID, &a.Kind, &a.ComputerID, &a.SessionID, &a.Name, &a.Description, &a.Instructions, &a.Avatar, &a.ArchivedAt, &a.Version}
}

func scanAssistant(row pgx.Row) (Assistant, error) {
	var item Assistant
	err := row.Scan(item.scanTargets()...)
	return item, err
}

// avatarChoice is "shape:color". Clients own the shape and color catalogs; an
// empty value lets them derive both from the Bot ID.
var avatarChoice = regexp.MustCompile(`^(?:[a-z0-9-]{1,24}:[a-z0-9-]{1,24})?$`)

func mainAssistantTx(ctx context.Context, tx pgx.Tx, userID string) (string, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO assistants(user_id,kind,computer_id) VALUES($1,'main',$1) ON CONFLICT(user_id) WHERE kind='main' DO NOTHING`, userID); err != nil {
		return "", err
	}
	var id string
	err := tx.QueryRow(ctx, `SELECT id::text FROM assistants WHERE user_id=$1 AND kind='main'`, userID).Scan(&id)
	return id, err
}

func (s *Store) Bots(ctx context.Context, userID string, includeArchived bool) ([]Assistant, error) {
	rows, err := s.db.Query(ctx, `SELECT `+assistantColumns+assistantThread+`
		WHERE a.user_id=$1 AND a.kind='bot' AND ($2 OR a.archived_at IS NULL) ORDER BY a.archived_at NULLS FIRST,lower(a.name),a.id`, userID, includeArchived)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []Assistant{}
	for rows.Next() {
		bot, err := scanAssistant(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, bot)
	}
	return items, rows.Err()
}

func (s *Store) Bot(ctx context.Context, userID, botID string) (Assistant, error) {
	return scanAssistant(s.db.QueryRow(ctx, `SELECT `+assistantColumns+assistantThread+`
		WHERE a.user_id=$1 AND a.id=$2 AND a.kind='bot'`, userID, botID))
}

// RunActivity is what a list row shows about unfinished runs.
type RunActivity struct {
	RunStatus   string `json:"run_status,omitempty"`
	Waiting     bool   `json:"waiting"`
	WaitingKind string `json:"waiting_kind,omitempty"`
}

// These aggregate the unfinished runs of one row: the most active status, and
// the decision kind of the most recently parked run.
const runActivityColumns = `(array_agg(r.status ORDER BY array_position(ARRAY['running','cancelling','waiting_resource','waiting_user','queued'],r.status)))[1] AS status,
	(array_agg(CASE WHEN r.waiting_input->>'kind' IN ('approval','computer_permission','uncertain') THEN r.waiting_input->>'kind' ELSE 'question' END
		ORDER BY r.updated_at DESC,r.id DESC) FILTER (WHERE r.status='waiting_user'))[1] AS waiting_kind`
const unfinishedRun = `NOT r.archived AND r.status IN ('running','queued','waiting_user','waiting_resource','cancelling')`

// BotSummary adds what a list row shows. It stays apart from Assistant, which
// also serves agent tools: chat previews must not reach a model through bot_list.
type BotSummary struct {
	Assistant
	LastActivityAt time.Time `json:"last_activity_at"`
	Excerpt        string    `json:"excerpt,omitempty"`
	RunActivity
}

// Everything here describes the direct chat. Group work runs in the same session
// (and touches its updated_at), but belongs to the group's row.
const botSummarySQL = `SELECT ` + assistantColumns + `,
	COALESCE(GREATEST(msg.created_at,recent.updated_at),a.created_at),
	COALESCE(msg.origin,''),COALESCE(msg.role,''),COALESCE(msg.content,''),
	COALESCE(active.status,''),COALESCE(active.waiting_kind,'')` + assistantThread + `
	LEFT JOIN LATERAL (SELECT m.created_at,m.role,COALESCE(r.origin,'') AS origin,left(m.content,4000) AS content
		FROM messages m LEFT JOIN runs r ON r.id=m.run_id
		WHERE m.session_id=s.id AND NOT m.archived AND m.role IN ('user','assistant') AND m.content<>'' AND COALESCE(r.origin,'')<>'group'
		ORDER BY m.created_at DESC,m.id DESC LIMIT 1) msg ON true
	LEFT JOIN LATERAL (SELECT max(updated_at) AS updated_at FROM runs
		WHERE session_id=s.id AND NOT archived AND origin<>'group') recent ON true
	LEFT JOIN LATERAL (SELECT ` + runActivityColumns + ` FROM runs r
		WHERE r.session_id=s.id AND r.origin<>'group' AND ` + unfinishedRun + `) active ON true
	WHERE a.user_id=$1 AND a.kind='bot' `

func scanBotSummary(row pgx.Row) (BotSummary, error) {
	var item BotSummary
	var origin, role, content string
	err := row.Scan(append(item.scanTargets(), &item.LastActivityAt, &origin, &role, &content, &item.RunStatus, &item.WaitingKind)...)
	item.Waiting = item.WaitingKind != ""
	if role == "user" {
		content = withoutRunContext(origin, content)
	}
	item.Excerpt = listExcerpt(content)
	return item, err
}

// BotSummaries is Bots with list activity, in the same order.
func (s *Store) BotSummaries(ctx context.Context, userID string, includeArchived bool) ([]BotSummary, error) {
	rows, err := s.db.Query(ctx, botSummarySQL+`AND ($2 OR a.archived_at IS NULL) ORDER BY a.archived_at NULLS FIRST,lower(a.name),a.id`, userID, includeArchived)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotSummary, error) { return scanBotSummary(row) })
}

func (s *Store) BotSummary(ctx context.Context, userID, botID string) (BotSummary, error) {
	return scanBotSummary(s.db.QueryRow(ctx, botSummarySQL+`AND a.id=$2`, userID, botID))
}

var peerReplyHeader = regexp.MustCompile(`^Result for request \S+ \(\w+\)\.\n`)

// withoutRunContext removes what the server added around a stored input: the
// handoff excerpts (HandoffContext) and the peer result header (QueueBotReply).
func withoutRunContext(origin, content string) string {
	switch origin {
	case "handoff":
		if end := strings.LastIndex(content, "\n\nSelected excerpts from another conversation, provided for this request:\n"); end >= 0 {
			return content[:end]
		}
	case "peer_reply":
		return peerReplyHeader.ReplaceAllString(content, "")
	}
	return content
}

const listExcerptRunes = 140

func listExcerpt(content string) string {
	content, _ = SanitizeHistoryText(content, 0)
	content = strings.Join(strings.Fields(content), " ")
	if runes := []rune(content); len(runes) > listExcerptRunes {
		return string(runes[:listExcerptRunes-1]) + "…"
	}
	return content
}

func (s *Store) ThreadAssistant(ctx context.Context, userID, threadID string) (Assistant, error) {
	return scanAssistant(s.db.QueryRow(ctx, `SELECT `+assistantColumns+` FROM sessions s
		JOIN assistants a ON a.user_id=s.user_id AND a.id=s.assistant_id WHERE s.user_id=$1 AND s.id=$2`, userID, threadID))
}

func (s *Store) SaveBot(ctx context.Context, userID string, v Assistant, expectedVersion int64, archived bool) (Assistant, error) {
	v.Name, v.Description, v.Instructions = strings.TrimSpace(v.Name), strings.TrimSpace(v.Description), strings.TrimSpace(v.Instructions)
	if v.Name == "" || len([]rune(v.Name)) > 80 || len(v.Description) > 2000 || len(v.Instructions) > 32000 {
		return Assistant{}, i18n.New("invalid_bot")
	}
	if !avatarChoice.MatchString(v.Avatar) {
		return Assistant{}, i18n.New("bad_request")
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Assistant{}, err
	}
	defer tx.Rollback(context.Background())
	if v.ID == "" {
		err = tx.QueryRow(ctx, `WITH identity AS (SELECT gen_random_uuid() AS id)
			INSERT INTO assistants(id,user_id,kind,computer_id,name,description,instructions,avatar)
			SELECT id,$1,'bot','bot:'||id,$2,$3,$4,$5 FROM identity RETURNING id::text`, userID, v.Name, v.Description, v.Instructions, v.Avatar).Scan(&v.ID)
		if err == nil {
			_, err = tx.Exec(ctx, `INSERT INTO sessions(user_id,assistant_id,source,title,title_source,workspace_path,computer_enabled)
				VALUES($1,$2,'bot',$3,'manual','/data/work',true)`, userID, v.ID, v.Name)
		}
	} else {
		var threadID string
		err = tx.QueryRow(ctx, `SELECT id::text FROM sessions WHERE user_id=$1 AND assistant_id=$2 AND source='bot' FOR UPDATE`, userID, v.ID).Scan(&threadID)
		if err != nil {
			return Assistant{}, err
		}
		if archived {
			var busy bool
			err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('queued','running','waiting_user','waiting_resource','cancelling'))`, threadID).Scan(&busy)
			if err != nil {
				return Assistant{}, err
			}
			if busy {
				return Assistant{}, ErrActiveRun
			}
		}
		// A new avatar alone keeps the version, so pending approvals stay current.
		tag, updateErr := tx.Exec(ctx, `UPDATE assistants SET name=$3,description=$4,instructions=$5,avatar=$8,
			version=version+CASE WHEN avatar<>$8 AND name=$3 AND description=$4 AND instructions=$5 AND (archived_at IS NOT NULL)=$7 THEN 0 ELSE 1 END,
			archived_at=CASE WHEN $7 THEN COALESCE(archived_at,now()) ELSE NULL END
			WHERE user_id=$1 AND id=$2 AND kind='bot' AND version=$6`, userID, v.ID, v.Name, v.Description, v.Instructions, expectedVersion, archived, v.Avatar)
		if updateErr != nil {
			return Assistant{}, updateErr
		}
		if tag.RowsAffected() == 0 {
			return Assistant{}, i18n.New("bot_changed")
		}
		_, err = tx.Exec(ctx, `UPDATE sessions SET title=$2,updated_at=now() WHERE id=$1`, threadID, v.Name)
	}
	if err != nil {
		return Assistant{}, err
	}
	v, err = scanAssistant(tx.QueryRow(ctx, `SELECT `+assistantColumns+assistantThread+` WHERE a.id=$1 AND a.user_id=$2`, v.ID, userID))
	if err != nil {
		return Assistant{}, err
	}
	return v, tx.Commit(ctx)
}

type AssistantMemory struct {
	ID        string    `json:"id"`
	Content   string    `json:"content"`
	Excerpt   string    `json:"excerpt"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *Store) BotMemories(ctx context.Context, userID, botID string, query string) ([]AssistantMemory, error) {
	if _, err := s.Bot(ctx, userID, botID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT id::text,content,excerpt,created_at FROM assistant_memories
		WHERE assistant_id=$1 AND ($2='' OR strpos(lower(content),lower($2))>0) ORDER BY created_at DESC,id DESC LIMIT 100`, botID, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []AssistantMemory{}
	for rows.Next() {
		var item AssistantMemory
		if err := rows.Scan(&item.ID, &item.Content, &item.Excerpt, &item.CreatedAt); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *Store) SaveBotMemory(ctx context.Context, userID, botID, runID, content, excerpt string) (AssistantMemory, error) {
	var item AssistantMemory
	if content == "" || len(content) > 6000 || excerpt == "" || len(excerpt) > 3000 {
		return item, i18n.New("invalid_bot_memory")
	}
	err := s.db.QueryRow(ctx, `INSERT INTO assistant_memories(assistant_id,run_id,content,excerpt)
		SELECT a.id,r.id,$4,$5 FROM assistants a JOIN sessions s ON s.assistant_id=a.id JOIN runs r ON r.session_id=s.id AND r.id=$3
		JOIN messages m ON m.run_id=r.id AND m.role='user' AND NOT m.archived
		WHERE a.user_id=$1 AND a.id=$2 AND a.kind='bot' AND a.archived_at IS NULL AND r.origin='human' AND NOT r.archived
		AND strpos(m.content,$5)>0 ON CONFLICT(assistant_id,content) DO UPDATE SET content=EXCLUDED.content
		RETURNING id::text,content,excerpt,created_at`, userID, botID, runID, content, excerpt).Scan(&item.ID, &item.Content, &item.Excerpt, &item.CreatedAt)
	return item, err
}

func (s *Store) DeleteBotMemory(ctx context.Context, userID, botID, id string) error {
	tag, err := s.db.Exec(ctx, `DELETE FROM assistant_memories m USING assistants a WHERE m.id=$3 AND a.user_id=$1 AND a.id=$2 AND m.assistant_id=a.id`, userID, botID, id)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}
