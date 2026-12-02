package storage

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

type BotGroup struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Members []string `json:"members"`
	Version int64    `json:"version"`
}

// BotGroupSummary adds the latest message and the state of the runs this group's
// messages started to a list row.
type BotGroupSummary struct {
	BotGroup
	LastActivityAt time.Time `json:"last_activity_at"`
	Excerpt        string    `json:"excerpt,omitempty"`
	ExcerptBotName string    `json:"excerpt_bot_name,omitempty"`
	RunActivity
}

type BotGroupEntry struct {
	ID        string              `json:"id"`
	BotID     string              `json:"bot_id,omitempty"`
	BotName   string              `json:"bot_name,omitempty"`
	RunID     string              `json:"run_id,omitempty"`
	Status    string              `json:"status,omitempty"`
	Body      string              `json:"body"`
	CreatedAt time.Time           `json:"created_at"`
	Files     []agent.Attachment  `json:"attachments,omitempty"`
	Waiting   *agent.WaitingInput `json:"waiting_input,omitempty"`
	Decisions []agent.RunDecision `json:"decisions,omitempty"`
	// Process summary of the reply's run, as on direct-chat messages; clients show the process
	// only when the administrator's Bot process policy allows it.
	StepCount    int  `json:"step_count,omitempty"`
	HasReasoning bool `json:"has_reasoning,omitempty"`
	HasProcess   bool `json:"has_process,omitempty"`
}

func (s *Store) BotGroups(ctx context.Context, userID string) ([]BotGroupSummary, error) {
	// The message sources and the [NO_REPLY] rule match groupEntriesSQL.
	rows, err := s.db.Query(ctx, `SELECT g.id::text,g.name,ARRAY(SELECT assistant_id::text FROM bot_group_members WHERE group_id=g.id ORDER BY assistant_id),g.version,
		COALESCE(latest.created_at,g.created_at),COALESCE(latest.body,''),COALESCE(latest.bot_name,''),
		COALESCE(active.status,''),COALESCE(active.waiting_kind,'')
		FROM bot_groups g LEFT JOIN LATERAL (SELECT * FROM (
			SELECT i.id,''::text AS bot_name,left(i.body,4000) AS body,i.created_at FROM bot_group_inputs i WHERE i.group_id=g.id
			UNION ALL SELECT r.id,a.name,left(m.content,4000),m.created_at
			FROM bot_group_inputs i JOIN runs r ON r.origin='group' AND r.origin_id=i.id JOIN sessions s ON s.id=r.session_id
			JOIN assistants a ON a.id=s.assistant_id JOIN messages m ON m.run_id=r.id AND m.role='assistant'
			WHERE i.group_id=g.id AND NOT m.archived AND m.content NOT IN ('','[NO_REPLY]')
		) entries ORDER BY created_at DESC,id DESC LIMIT 1) latest ON true
		LEFT JOIN LATERAL (SELECT `+runActivityColumns+` FROM bot_group_inputs i JOIN runs r ON r.origin='group' AND r.origin_id=i.id
			WHERE i.group_id=g.id AND `+unfinishedRun+`) active ON true
		WHERE g.user_id=$1 ORDER BY g.created_at DESC,g.id`, userID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotGroupSummary, error) {
		var v BotGroupSummary
		var body string
		err := row.Scan(&v.ID, &v.Name, &v.Members, &v.Version, &v.LastActivityAt, &body, &v.ExcerptBotName, &v.RunStatus, &v.WaitingKind)
		v.Excerpt, v.Waiting = listExcerpt(body), v.WaitingKind != ""
		return v, err
	})
}

func (s *Store) SaveBotGroup(ctx context.Context, userID string, group BotGroup) (BotGroup, error) {
	group.Name = strings.TrimSpace(group.Name)
	slices.Sort(group.Members)
	group.Members = slices.Compact(group.Members)
	if group.Name == "" || len([]rune(group.Name)) > 80 || len(group.Members) < 2 || len(group.Members) > 10 {
		return group, i18n.New("invalid_bot_group")
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return group, err
	}
	defer tx.Rollback(context.Background())
	if group.ID == "" {
		err = tx.QueryRow(ctx, `INSERT INTO bot_groups(user_id,name) VALUES($1,$2) RETURNING id::text,version`, userID, group.Name).Scan(&group.ID, &group.Version)
	} else {
		err = tx.QueryRow(ctx, `UPDATE bot_groups SET name=$3,version=version+1 WHERE user_id=$1 AND id=$2 AND version=$4 RETURNING version`,
			userID, group.ID, group.Name, group.Version).Scan(&group.Version)
	}
	if err != nil {
		return group, err
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM assistants WHERE user_id=$1 AND kind='bot' AND archived_at IS NULL AND id::text=ANY($2::text[])`,
		userID, group.Members).Scan(&count); err != nil {
		return group, err
	}
	if count != len(group.Members) {
		return group, i18n.New("invalid_bot_group")
	}
	if _, err := tx.Exec(ctx, `DELETE FROM bot_group_members WHERE group_id=$1 AND NOT (assistant_id::text=ANY($2::text[]))`, group.ID, group.Members); err != nil {
		return group, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO bot_group_members(group_id,assistant_id) SELECT $1,id FROM assistants WHERE user_id=$2 AND id::text=ANY($3::text[]) ON CONFLICT DO NOTHING`, group.ID, userID, group.Members); err != nil {
		return group, err
	}
	return group, tx.Commit(ctx)
}

func (s *Store) DeleteBotGroup(ctx context.Context, userID, id string) error {
	tag, err := s.db.Exec(ctx, `DELETE FROM bot_groups g WHERE id=$2 AND user_id=$1 AND NOT EXISTS(
		SELECT 1 FROM bot_group_inputs i JOIN runs r ON r.origin_id=i.id AND r.origin='group'
		WHERE i.group_id=g.id AND r.status IN ('queued','running','cancelling','waiting_resource','waiting_user'))`, userID, id)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrActiveRun
	}
	return err
}

const groupEntriesSQL = `SELECT i.id::text,'' AS bot_id,'' AS bot_name,'' AS run_id,'' AS status,i.body,i.created_at,'[]'::jsonb AS files,NULL::jsonb AS waiting,'[]'::jsonb AS decisions,0::bigint AS step_count,false AS has_reasoning,false AS has_process
	FROM bot_group_inputs i WHERE i.group_id=$1
	UNION ALL SELECT r.id::text,a.id::text,a.name,r.id::text,r.status,COALESCE(m.content,''),COALESCE(m.created_at,r.created_at),r.artifacts,r.waiting_input,r.decisions,` + itemStepCountSQL + `,` + itemHasReasoningSQL + `,
	EXISTS(SELECT 1 FROM jsonb_array_elements(r.items) item WHERE item->>'kind'<>'text' OR item->>'phase'<>'final')
	FROM bot_group_inputs i JOIN runs r ON r.origin='group' AND r.origin_id=i.id JOIN sessions s ON s.id=r.session_id
	JOIN assistants a ON a.id=s.assistant_id LEFT JOIN messages m ON m.run_id=r.id AND m.role='assistant'
	WHERE i.group_id=$1 AND COALESCE(m.content,'')<>'[NO_REPLY]'`

func groupEntries(ctx context.Context, query userMaintenanceQuery, groupID string, limit int) ([]BotGroupEntry, error) {
	rows, err := query.Query(ctx, `SELECT * FROM (`+groupEntriesSQL+`) entries ORDER BY created_at DESC,id DESC LIMIT $2`, groupID, limit)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotGroupEntry, error) {
		var v BotGroupEntry
		err := row.Scan(&v.ID, &v.BotID, &v.BotName, &v.RunID, &v.Status, &v.Body, &v.CreatedAt, &v.Files, &v.Waiting, &v.Decisions, &v.StepCount, &v.HasReasoning, &v.HasProcess)
		return v, err
	})
	slices.Reverse(items)
	return items, err
}

func (s *Store) BotGroupMessages(ctx context.Context, userID, groupID string) ([]BotGroupEntry, error) {
	var id string
	if err := s.db.QueryRow(ctx, `SELECT id::text FROM bot_groups WHERE user_id=$1 AND id=$2`, userID, groupID).Scan(&id); err != nil {
		return nil, err
	}
	return groupEntries(ctx, s.db, groupID, 180)
}

func groupMention(text, name string) bool {
	needle := "@" + strings.ToLower(name)
	for index := strings.Index(text, needle); index >= 0; index = strings.Index(text, needle) {
		rest := text[index+len(needle):]
		if rest == "" {
			return true
		}
		for _, first := range rest {
			if unicode.IsSpace(first) || unicode.IsPunct(first) {
				return true
			}
			break
		}
		text = rest
	}
	return false
}

func groupRecipients(members []Assistant, body, replyTo, waiting string) []Assistant {
	mentions := []Assistant{}
	text := strings.ToLower(body)
	for _, member := range members {
		if groupMention(text, member.Name) {
			mentions = append(mentions, member)
		}
	}
	for _, alias := range []string{"everyone", "all", "所有人"} {
		if groupMention(text, alias) && !slices.ContainsFunc(members, func(member Assistant) bool { return strings.EqualFold(member.Name, alias) }) {
			return members
		}
	}
	if len(mentions) > 0 {
		return mentions
	}
	for _, id := range []string{replyTo, waiting} {
		if index := slices.IndexFunc(members, func(member Assistant) bool { return member.ID == id }); index >= 0 {
			return []Assistant{members[index]}
		}
	}
	return members
}

func (s *Store) QueueGroupMessage(ctx context.Context, userID, groupID, body, replyID, timezone string) ([]runtime.Snapshot, error) {
	body = strings.TrimSpace(body)
	if body == "" || len(body) > 20000 {
		return nil, i18n.New("message_required")
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.Background())
	var id string
	if err := tx.QueryRow(ctx, `SELECT id::text FROM bot_groups WHERE id=$1 AND user_id=$2 FOR UPDATE`, groupID, userID).Scan(&id); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT `+assistantColumns+` FROM assistants a JOIN sessions s ON s.assistant_id=a.id AND s.source='bot'
		JOIN bot_group_members g ON g.assistant_id=a.id WHERE g.group_id=$1 AND a.user_id=$2 AND a.archived_at IS NULL ORDER BY s.id`, groupID, userID)
	if err != nil {
		return nil, err
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Assistant, error) { return scanAssistant(row) })
	if err != nil {
		return nil, err
	}
	if len(members) == 0 {
		return nil, i18n.New("invalid_bot_group")
	}
	var replyTo, waiting, waitingRun string
	if replyID != "" {
		err := tx.QueryRow(ctx, `SELECT s.assistant_id::text FROM runs r JOIN sessions s ON s.id=r.session_id
			JOIN bot_group_inputs i ON i.id=r.origin_id WHERE r.id=$1 AND r.origin='group' AND i.group_id=$2`, replyID, groupID).Scan(&replyTo)
		if err != nil {
			return nil, err
		}
	}
	err = tx.QueryRow(ctx, `SELECT s.assistant_id::text,r.id::text FROM runs r JOIN bot_group_inputs i ON i.id=r.origin_id JOIN sessions s ON s.id=r.session_id
		WHERE r.origin='group' AND r.status='waiting_user' AND i.group_id=$1 AND r.waiting_input->>'kind'='question'
		AND (r.checkpoint->>'ExpiresAt')::timestamptz>now()
		ORDER BY r.updated_at DESC,r.id DESC LIMIT 1`, groupID).Scan(&waiting, &waitingRun)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	entries, err := groupEntries(ctx, tx, groupID, 16)
	if err != nil {
		return nil, err
	}
	var history []string
	for _, entry := range entries {
		if entry.Body != "" {
			name := entry.BotName
			if name == "" {
				name = "person"
			}
			text, _ := SanitizeHistoryText(entry.Body, 800)
			history = append(history, name+": "+text)
		}
	}
	if err := tx.QueryRow(ctx, `INSERT INTO bot_group_inputs(group_id,body) VALUES($1,$2) RETURNING id::text`, groupID, body).Scan(&id); err != nil {
		return nil, err
	}
	var snapshots []runtime.Snapshot
	targets := groupRecipients(members, body, replyTo, waiting)
	for _, bot := range targets {
		if err := lockOpenThread(ctx, tx, userID, bot.SessionID); err != nil {
			return nil, err
		}
		responseRun := ""
		if replyID != "" && bot.ID == replyTo {
			responseRun = replyID
		} else if bot.ID == waiting {
			responseRun = waitingRun
		}
		if responseRun != "" {
			snapshot, err := scanRun(tx.QueryRow(ctx, `UPDATE runs AS r SET checkpoint_answer=$2,decisions=`+appendDecisionSQL("$2")+`,status='queued',
				seq=seq+1,updated_at=now(),waiting_input=NULL WHERE id=$1 AND status='waiting_user'
				AND waiting_input->>'kind'='question' AND (checkpoint->>'ExpiresAt')::timestamptz>now() RETURNING `+runColumns,
				responseRun, body))
			if err == nil {
				snapshots = append(snapshots, snapshot)
				continue
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
		}
		var runID string
		if err := tx.QueryRow(ctx, `SELECT gen_random_uuid()::text`).Scan(&runID); err != nil {
			return nil, err
		}
		contextJSON, _ := json.Marshal(history)
		prompt := body + "\n\nGroup transcript excerpts (context): " + string(contextJSON)
		if len(targets) > 1 {
			prompt += "\nAnswer only when your role contributes to the request. Otherwise respond exactly [NO_REPLY]."
		}
		snapshot, err := enqueueRunTx(ctx, tx, PendingRun{RunID: runID, UserID: userID, SessionID: bot.SessionID,
			Message: prompt, Timezone: timezone, RunOrigin: agent.RunOrigin{Origin: "group", OriginID: id, Background: true}}, false)
		if err != nil {
			return nil, err
		}
		snapshots = append(snapshots, snapshot)
	}
	return snapshots, tx.Commit(ctx)
}
