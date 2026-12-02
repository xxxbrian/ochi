package storage

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
)

type ProjectFileGrant struct {
	ProjectID  string `json:"project_id"`
	ArtifactID string `json:"artifact_id"`
	Name       string `json:"name"`
}

type BotAccess struct {
	Plugins []string           `json:"plugins"`
	Files   []ProjectFileGrant `json:"files"`
}

const projectHasArtifact = `EXISTS(
	SELECT 1 FROM sessions src WHERE src.project_id=p.id AND src.user_id=f.user_id AND (
		src.id=f.session_id OR EXISTS(SELECT 1 FROM messages m WHERE m.session_id=src.id AND NOT m.archived
			AND m.attachments @> jsonb_build_array(jsonb_build_object('id',f.id::text)))
	))`

func (s *Store) BotAccess(ctx context.Context, userID, botID string) (BotAccess, error) {
	out := BotAccess{Plugins: []string{}, Files: []ProjectFileGrant{}}
	if _, err := s.Bot(ctx, userID, botID); err != nil {
		return out, err
	}
	rows, err := s.db.Query(ctx, `SELECT plugin_id FROM bot_plugin_grants WHERE assistant_id=$1 ORDER BY plugin_id`, botID)
	if err != nil {
		return out, err
	}
	out.Plugins, err = pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return out, err
	}
	rows, err = s.db.Query(ctx, `SELECT g.project_id::text,artifact_id::text,f.name FROM bot_project_files g
		JOIN projects p ON p.id=g.project_id JOIN artifacts f ON f.id=g.artifact_id AND f.user_id=p.user_id
		WHERE g.assistant_id=$1 AND `+projectHasArtifact+`
		ORDER BY f.name,f.id`, botID)
	if err != nil {
		return out, err
	}
	out.Files, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (ProjectFileGrant, error) {
		var grant ProjectFileGrant
		err := row.Scan(&grant.ProjectID, &grant.ArtifactID, &grant.Name)
		return grant, err
	})
	return out, err
}

func (s *Store) SetBotPlugin(ctx context.Context, userID, botID, pluginID string, enabled bool) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var id string
	if err = tx.QueryRow(ctx, `UPDATE assistants SET version=version+1 WHERE user_id=$1 AND id=$2 AND kind='bot' AND archived_at IS NULL RETURNING id::text`, userID, botID).Scan(&id); err != nil {
		return err
	}
	if enabled {
		tag, err := tx.Exec(ctx, `INSERT INTO bot_plugin_grants(assistant_id,plugin_id)
			SELECT $2,p.id FROM plugins p LEFT JOIN user_plugins u ON u.plugin_id=p.id AND u.user_id=$1
			WHERE p.id=$3 AND p.enabled AND (p.default_enabled OR COALESCE(u.enabled,false)) ON CONFLICT DO NOTHING`, userID, botID, pluginID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var already bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM bot_plugin_grants WHERE assistant_id=$1 AND plugin_id=$2)`, botID, pluginID).Scan(&already); err != nil {
				return err
			}
			if !already {
				return pgx.ErrNoRows
			}
		}
	} else if _, err := tx.Exec(ctx, `DELETE FROM bot_plugin_grants WHERE assistant_id=$1 AND plugin_id=$2`, botID, pluginID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Store) SetBotProjectFile(ctx context.Context, userID, botID, projectID, artifactID string, enabled bool) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var id string
	if err = tx.QueryRow(ctx, `UPDATE assistants SET version=version+1 WHERE user_id=$1 AND id=$2 AND kind='bot' AND archived_at IS NULL RETURNING id::text`, userID, botID).Scan(&id); err != nil {
		return err
	}
	if enabled {
		tag, err := tx.Exec(ctx, `INSERT INTO bot_project_files(assistant_id,project_id,artifact_id)
			SELECT $2,p.id,f.id FROM projects p JOIN artifacts f ON f.user_id=p.user_id
			WHERE p.user_id=$1 AND p.id=$3 AND f.id=$4 AND `+projectHasArtifact+`
			ON CONFLICT(assistant_id,artifact_id) DO UPDATE SET project_id=EXCLUDED.project_id`, userID, botID, projectID, artifactID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return pgx.ErrNoRows
		}
	} else if _, err := tx.Exec(ctx, `DELETE FROM bot_project_files WHERE assistant_id=$1 AND project_id=$2 AND artifact_id=$3`, botID, projectID, artifactID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Store) ProjectFiles(ctx context.Context, userID, projectID string) ([]ProjectFileGrant, error) {
	if _, err := s.Project(ctx, userID, projectID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT p.id::text,f.id::text,f.name FROM projects p JOIN artifacts f ON f.user_id=p.user_id
		WHERE p.id=$2 AND p.user_id=$1 AND `+projectHasArtifact+` ORDER BY f.created_at DESC,f.id LIMIT 200`, userID, projectID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ProjectFileGrant, error) {
		var grant ProjectFileGrant
		err := row.Scan(&grant.ProjectID, &grant.ArtifactID, &grant.Name)
		return grant, err
	})
}

func (s *Store) AgentArtifact(ctx context.Context, scope agent.RunScope, id string) (Artifact, error) {
	return scanArtifact(s.db.QueryRow(ctx, `SELECT `+artifactColumns+` FROM artifacts f
		WHERE id=$2 AND user_id=$1 AND (
			($3='' AND computer_id='') OR session_id=NULLIF($4,'')::uuid OR ($3<>'' AND computer_id=$3) OR
			EXISTS(SELECT 1 FROM run_file_grants g WHERE g.run_id=NULLIF($5,'')::uuid AND g.artifact_id=f.id) OR
			EXISTS(SELECT 1 FROM bot_project_files g JOIN projects p ON p.id=g.project_id AND p.user_id=f.user_id
				WHERE g.assistant_id=NULLIF($6,'')::uuid AND g.artifact_id=f.id AND `+projectHasArtifact+`) OR
			EXISTS(SELECT 1 FROM messages m WHERE m.session_id=NULLIF($4,'')::uuid AND NOT m.archived
				AND m.attachments @> jsonb_build_array(jsonb_build_object('id',f.id::text)))
		)`, scope.UserID, id, botArtifactComputer(scope.ComputerID(), scope.Bot), scope.SessionID, scope.RunID, scope.AssistantID))
}

// AgentArtifacts resolves each distinct ID through AgentArtifact, the policy every tool that reads a
// stored file in a run's name uses. Any ID outside that scope fails the whole request.
func (s *Store) AgentArtifacts(ctx context.Context, scope agent.RunScope, ids []string) ([]Artifact, error) {
	if len(ids) > 12 {
		return nil, i18n.New("attachments_limit")
	}
	items := make([]Artifact, 0, len(ids))
	seen := map[string]bool{}
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		item, err := s.AgentArtifact(ctx, scope, id)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func botArtifactComputer(computer string, bot bool) string {
	if bot {
		return computer
	}
	return ""
}

func (s *Store) SetBotSuggestion(ctx context.Context, scope agent.RunScope, botID string) error {
	tag, err := s.db.Exec(ctx, `UPDATE runs r SET bot_suggestion=a.id FROM sessions s JOIN assistants a ON a.user_id=s.user_id
		WHERE r.session_id=s.id AND s.user_id=$1 AND s.source='chat' AND r.id=$2 AND r.origin='human'
		AND r.bot_suggestion IS NULL AND a.id=$3 AND a.kind='bot' AND a.archived_at IS NULL`,
		scope.UserID, scope.RunID, botID)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

type BotHistoryEntry struct {
	ID        string    `json:"message_id"`
	BotID     string    `json:"bot_id"`
	BotName   string    `json:"bot_name"`
	Role      string    `json:"role"`
	Origin    string    `json:"origin"`
	Text      string    `json:"text"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *Store) BotHistory(ctx context.Context, scope agent.RunScope, botID, query string, before time.Time, limit int) ([]BotHistoryEntry, error) {
	query = strings.TrimSpace(query)
	if len(query) > 1000 || limit < 1 || limit > 30 {
		return nil, i18n.New("invalid_pagination")
	}
	if before.IsZero() {
		before = time.Now().Add(time.Second)
	}
	rows, err := s.db.Query(ctx, `SELECT m.id::text,a.id::text,a.name,m.role,COALESCE(r.origin,'human'),left(m.content,2000),m.created_at
		FROM assistants a JOIN sessions s ON s.assistant_id=a.id AND s.source='bot' JOIN messages m ON m.session_id=s.id
		LEFT JOIN runs r ON r.id=m.run_id WHERE a.user_id=$1 AND a.kind='bot' AND a.archived_at IS NULL
		AND ($2='' OR a.id=NULLIF($2,'')::uuid) AND NOT m.archived AND COALESCE(r.origin,'')<>'group' AND m.created_at<$4
		AND ($3='' OR strpos(lower(m.content),lower($3))>0)
		AND ($5='' OR EXISTS(SELECT 1 FROM runs src JOIN sessions t ON t.id=src.session_id
			JOIN messages u ON u.run_id=src.id AND u.role='user' AND NOT u.archived
			WHERE src.id=NULLIF($5,'')::uuid AND t.user_id=$1 AND t.id=$6 AND NOT src.archived AND src.origin IN ('human','handoff')))
		ORDER BY m.created_at DESC,m.id DESC LIMIT $7`, scope.UserID, botID, query, before, scope.RunID, scope.SessionID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotHistoryEntry, error) {
		var v BotHistoryEntry
		err := row.Scan(&v.ID, &v.BotID, &v.BotName, &v.Role, &v.Origin, &v.Text, &v.CreatedAt)
		v.Text, _ = SanitizeHistoryText(v.Text, 2000)
		return v, err
	})
}

func (s *Store) HandoffContext(ctx context.Context, userID, sessionID string, messageIDs []string) (string, error) {
	if len(messageIDs) > 12 || !sessionUUID.MatchString(sessionID) {
		return "", i18n.New("invalid_pagination")
	}
	var id string
	if err := s.db.QueryRow(ctx, `SELECT id::text FROM sessions WHERE id=$1 AND user_id=$2 AND source='chat'`, sessionID, userID).Scan(&id); err != nil {
		return "", err
	}
	var excerpts []string
	for _, messageID := range messageIDs {
		var role, text string
		err := s.db.QueryRow(ctx, `SELECT role,left(content,3000) FROM messages WHERE session_id=$1 AND id=$2 AND NOT archived`, sessionID, messageID).Scan(&role, &text)
		if err != nil {
			return "", err
		}
		text, _ = SanitizeHistoryText(text, 3000)
		excerpts = append(excerpts, role+": "+text)
	}
	if len(excerpts) == 0 {
		return "", nil
	}
	data, _ := json.Marshal(excerpts)
	if len(data) > 32000 {
		return "", errors.New("handoff exceeds the context limit")
	}
	return "\n\nSelected excerpts from another conversation, provided for this request:\n" + string(data), nil
}
