package storage

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

type BotRoutine struct {
	ID       string          `json:"id"`
	BotID    string          `json:"bot_id"`
	Schedule Schedule        `json:"schedule"`
	InChat   bool            `json:"in_chat"`
	Version  int64           `json:"version"`
	Results  []RoutineResult `json:"results,omitempty"`
}

type RoutineResult struct {
	RunID     string    `json:"run_id"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"created_at"`
	// Expired marks a cancelled run whose parked wait expired unanswered.
	Expired bool `json:"expired,omitempty"`
}

type routineDefinition struct {
	Schedule Schedule `json:"schedule"`
	InChat   bool     `json:"in_chat"`
}

const botRoutineColumns = `b.id::text,b.assistant_id::text,b.definition,b.enabled,b.next_run_at,b.version`

func scanBotRoutine(row pgx.Row) (BotRoutine, error) {
	var v BotRoutine
	var raw []byte
	var enabled bool
	var next time.Time
	if err := row.Scan(&v.ID, &v.BotID, &raw, &enabled, &next, &v.Version); err != nil {
		return v, err
	}
	var definition routineDefinition
	if err := json.Unmarshal(raw, &definition); err != nil {
		return v, err
	}
	v.Schedule, v.InChat = definition.Schedule, definition.InChat
	v.Schedule.Enabled, v.Schedule.NextRunAt = enabled, next
	return v, nil
}

func (s *Store) BotRoutines(ctx context.Context, userID, botID string) ([]BotRoutine, error) {
	if _, err := s.Bot(ctx, userID, botID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT `+botRoutineColumns+` FROM bot_routines b WHERE b.assistant_id=$1 ORDER BY b.next_run_at,b.id`, botID)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotRoutine, error) { return scanBotRoutine(row) })
	if err != nil {
		return nil, err
	}
	for index, item := range items {
		rows, err := s.db.Query(ctx, `SELECT r.id::text,r.status,r.created_at,`+runEndSQL+`='expired' FROM runs r WHERE r.origin='routine' AND r.origin_id=$1 ORDER BY r.created_at DESC LIMIT 12`, item.ID)
		if err != nil {
			return nil, err
		}
		items[index].Results, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (RoutineResult, error) {
			var result RoutineResult
			err := row.Scan(&result.RunID, &result.Status, &result.CreatedAt, &result.Expired)
			return result, err
		})
		if err != nil {
			return nil, err
		}
	}
	return items, nil
}

func (s *Store) BotRoutine(ctx context.Context, userID, botID, id string) (BotRoutine, error) {
	return scanBotRoutine(s.db.QueryRow(ctx, `SELECT `+botRoutineColumns+` FROM bot_routines b JOIN assistants a ON a.id=b.assistant_id
		WHERE b.id=$1 AND a.user_id=$2 AND a.id=$3`, id, userID, botID))
}

func (s *Store) SaveBotRoutine(ctx context.Context, userID string, v BotRoutine, now time.Time) (BotRoutine, error) {
	bot, err := s.Bot(ctx, userID, v.BotID)
	if err != nil {
		return v, err
	}
	if bot.ArchivedAt != nil {
		return v, pgx.ErrNoRows
	}
	if err := NormalizeSchedule(&v.Schedule); err != nil {
		return v, err
	}
	next, err := NextScheduleTime(v.Schedule, now)
	if err != nil {
		return v, err
	}
	if v.ID != "" {
		prior, err := s.BotRoutine(ctx, userID, v.BotID, v.ID)
		if err != nil {
			return v, err
		}
		if ScheduleTimingKey(prior.Schedule) == ScheduleTimingKey(v.Schedule) && (prior.Schedule.Enabled || !v.Schedule.Enabled) {
			next = prior.Schedule.NextRunAt
		}
	}
	if v.Schedule.Enabled && v.Schedule.Recurrence == "once" && !next.After(now) {
		return v, i18n.New("schedule_future_required")
	}
	encoded, err := json.Marshal(routineDefinition{Schedule: v.Schedule, InChat: v.InChat})
	if err != nil {
		return v, err
	}
	if v.ID == "" {
		return scanBotRoutine(s.db.QueryRow(ctx, `INSERT INTO bot_routines AS b(assistant_id,definition,enabled,next_run_at)
			VALUES($1,$2,$3,$4) RETURNING `+botRoutineColumns, bot.ID, encoded, v.Schedule.Enabled, next))
	}
	return scanBotRoutine(s.db.QueryRow(ctx, `UPDATE bot_routines b SET definition=$3,enabled=$4,next_run_at=$5,version=version+1
		WHERE b.id=$1 AND b.assistant_id=$2 AND b.version=$6 RETURNING `+botRoutineColumns, v.ID, bot.ID, encoded, v.Schedule.Enabled, next, v.Version))
}

func (s *Store) DeleteBotRoutine(ctx context.Context, userID, botID, id string) error {
	tag, err := s.db.Exec(ctx, `DELETE FROM bot_routines b USING assistants a WHERE b.id=$3 AND a.id=$2 AND a.user_id=$1 AND b.assistant_id=a.id`, userID, botID, id)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

type DueBotRoutine struct {
	UserID, BotID, ID string
}

func (s *Store) DueBotRoutines(ctx context.Context) ([]DueBotRoutine, error) {
	rows, err := s.db.Query(ctx, `SELECT a.user_id,a.id::text,b.id::text FROM bot_routines b JOIN assistants a ON a.id=b.assistant_id JOIN users u ON u.id=a.user_id
		WHERE b.enabled AND b.next_run_at<=now() AND a.archived_at IS NULL AND u.enabled ORDER BY b.next_run_at,b.id LIMIT 25`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (DueBotRoutine, error) {
		var v DueBotRoutine
		err := row.Scan(&v.UserID, &v.BotID, &v.ID)
		return v, err
	})
}

func (s *Store) QueueBotRoutine(ctx context.Context, userID, botID, id string, manual bool) (runtime.Snapshot, error) {
	bot, err := s.Bot(ctx, userID, botID)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	defer tx.Rollback(context.Background())
	if err := lockOpenThread(ctx, tx, userID, bot.SessionID); err != nil {
		return runtime.Snapshot{}, err
	}
	now := time.Now().UTC()
	item, err := scanBotRoutine(tx.QueryRow(ctx, `SELECT `+botRoutineColumns+` FROM bot_routines b WHERE b.id=$1 AND b.assistant_id=$2
		AND ($3 OR b.enabled AND b.next_run_at<=$4) FOR UPDATE`, id, botID, manual, now))
	if err != nil {
		return runtime.Snapshot{}, err
	}
	if !manual {
		next, err := NextScheduleTime(item.Schedule, now)
		if err != nil {
			return runtime.Snapshot{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE bot_routines SET next_run_at=$2,enabled=$3 WHERE id=$1`, id, next, item.Schedule.Recurrence != "once"); err != nil {
			return runtime.Snapshot{}, err
		}
	}
	prior, err := scanRun(tx.QueryRow(ctx, `SELECT `+runColumns+` FROM runs r WHERE r.origin='routine' AND r.origin_id=$1
		AND r.status IN ('queued','running','waiting_resource','waiting_user','cancelling') ORDER BY r.created_at DESC LIMIT 1`, id))
	if err == nil {
		return prior, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return runtime.Snapshot{}, err
	}
	var runID string
	if err := tx.QueryRow(ctx, `SELECT gen_random_uuid()::text`).Scan(&runID); err != nil {
		return runtime.Snapshot{}, err
	}
	// Bot model and effort are resolved from administrator settings at admission.
	snapshot, err := enqueueRunTx(ctx, tx, PendingRun{RunID: runID, SessionID: bot.SessionID, UserID: userID,
		Message: item.Schedule.Prompt, Timezone: item.Schedule.Timezone,
		RunOrigin: agent.RunOrigin{Origin: "routine", OriginID: item.ID, OriginName: item.Schedule.Name, Background: !item.InChat}}, false)
	if err != nil {
		return snapshot, err
	}
	return snapshot, tx.Commit(ctx)
}
