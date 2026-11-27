package storage

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"ochi/server/internal/i18n"
)

var ErrSessionCursor = i18n.New("invalid_pagination")
var sessionUUID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

const sessionListKey = `(pinned_at IS NOT NULL),COALESCE(pinned_at,updated_at),id`
const sessionListOrder = `(pinned_at IS NOT NULL) DESC,COALESCE(pinned_at,updated_at) DESC,id DESC`

type SessionListItem struct {
	Session
	Excerpt     string `json:"excerpt,omitempty"`
	ProjectName string `json:"project_name,omitempty"`
}

type SessionPage struct {
	Items      []SessionListItem `json:"items"`
	NextCursor string            `json:"next_cursor,omitempty"`
}

type sessionCursor struct {
	Pinned bool      `json:"p"`
	Time   time.Time `json:"t"`
	ID     string    `json:"id"`
}

// The cursor carries the original sort key, not a row whose timestamp can
// change while a conversation is running.
func (s *Store) SessionsPage(ctx context.Context, userID, query, cursor, projectID string, limit int) (SessionPage, error) {
	page := SessionPage{Items: []SessionListItem{}}
	var after sessionCursor
	if cursor != "" {
		data, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil || json.Unmarshal(data, &after) != nil || after.Time.IsZero() || !sessionUUID.MatchString(after.ID) {
			return page, ErrSessionCursor
		}
	}
	if projectID != "" && !sessionUUID.MatchString(projectID) {
		return page, ErrSessionCursor
	}
	if limit < 1 || limit > 100 {
		limit = 50
	}
	query = strings.TrimSpace(query)
	pattern := "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(query) + "%"
	rows, err := s.db.Query(ctx, `SELECT `+sessionColumns+`,
 COALESCE((SELECT substring(m.content FROM greatest(1,position(lower($2) IN lower(m.content))-36) FOR 180)
   FROM messages m WHERE m.session_id=sessions.id AND NOT m.archived AND $2<>'' AND m.content ILIKE $3
   ORDER BY m.created_at DESC,m.id DESC LIMIT 1),''),
 COALESCE((SELECT name FROM projects WHERE id=sessions.project_id),'')
 FROM sessions WHERE user_id=$1 AND source='chat'
 AND ($2='' OR title ILIKE $3 OR EXISTS(SELECT 1 FROM messages m WHERE m.session_id=sessions.id AND NOT m.archived AND m.content ILIKE $3))
 AND ($4='' OR (`+sessionListKey+`)<($8::boolean,$5::timestamptz,NULLIF($4,'')::uuid))
 AND ($6='' OR project_id=NULLIF($6,'')::uuid)
 ORDER BY `+sessionListOrder+` LIMIT $7`, userID, query, pattern, after.ID, after.Time, projectID, limit+1, after.Pinned)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var item SessionListItem
		if err := scanSession(rows, &item.Session, &item.Excerpt, &item.ProjectName); err != nil {
			return page, err
		}
		page.Items = append(page.Items, item)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	if len(page.Items) > limit {
		page.Items = page.Items[:limit]
		last := page.Items[limit-1]
		cursor := sessionCursor{Time: last.UpdatedAt, ID: last.ID}
		if last.PinnedAt != nil {
			cursor.Pinned, cursor.Time = true, *last.PinnedAt
		}
		data, _ := json.Marshal(cursor)
		page.NextCursor = base64.RawURLEncoding.EncodeToString(data)
	}
	return page, nil
}
