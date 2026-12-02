package api

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/storage"
)

type botSettings struct {
	Name         string  `json:"name"`
	Description  string  `json:"description"`
	Instructions string  `json:"instructions"`
	Avatar       *string `json:"avatar"` // omitted keeps the current choice
	Version      int64   `json:"version"`
	Archived     bool    `json:"archived"`
}

func (s *Server) registerBotRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/bot-settings", s.auth.require(s.botPolicy))
	mux.HandleFunc("GET /api/bots", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.BotSummaries(r.Context(), currentUser(r).ID, r.URL.Query().Get("archived") == "1")
		writeBotResult(w, items, err)
	}))
	mux.HandleFunc("GET /api/bots/{bot}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		item, err := s.store.BotSummary(r.Context(), currentUser(r).ID, r.PathValue("bot"))
		writeBotResult(w, item, err)
	}))
	saveBot := s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var v botSettings
		if !decodeRequest(w, r, &v) {
			return
		}
		bot := storage.Assistant{ID: r.PathValue("bot"), Name: v.Name, Description: v.Description, Instructions: v.Instructions}
		if v.Avatar != nil {
			bot.Avatar = *v.Avatar
		} else if bot.ID != "" {
			// SaveBot's version check rejects a change between this read and the write.
			current, err := s.store.Bot(r.Context(), currentUser(r).ID, bot.ID)
			if err != nil {
				writeStoreError(w, err)
				return
			}
			bot.Avatar = current.Avatar
		}
		item, err := s.store.SaveBot(r.Context(), currentUser(r).ID, bot, v.Version, v.Archived)
		writeBotResult(w, item, err)
	})
	mux.HandleFunc("POST /api/bots", saveBot)
	mux.HandleFunc("PATCH /api/bots/{bot}", saveBot)
	mux.HandleFunc("GET /api/bots/{bot}/memory", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.BotMemories(r.Context(), currentUser(r).ID, r.PathValue("bot"), "")
		writeBotResult(w, items, err)
	}))
	mux.HandleFunc("DELETE /api/bots/{bot}/memory/{memory}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		writeBotResult(w, nil, s.store.DeleteBotMemory(r.Context(), currentUser(r).ID, r.PathValue("bot"), r.PathValue("memory")))
	}))
	mux.HandleFunc("GET /api/bots/{bot}/access", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		access, err := s.store.BotAccess(r.Context(), currentUser(r).ID, r.PathValue("bot"))
		writeBotResult(w, access, err)
	}))
	mux.HandleFunc("PUT /api/bots/{bot}/plugins/{plugin}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			Enabled bool `json:"enabled"`
		}
		if decodeRequest(w, r, &v) {
			writeBotResult(w, nil, s.store.SetBotPlugin(r.Context(), currentUser(r).ID, r.PathValue("bot"), r.PathValue("plugin"), v.Enabled))
		}
	}))
	mux.HandleFunc("GET /api/projects/{project}/files", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.ProjectFiles(r.Context(), currentUser(r).ID, r.PathValue("project"))
		writeBotResult(w, items, err)
	}))
	mux.HandleFunc("PUT /api/bots/{bot}/projects/{project}/files/{file}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			Enabled bool `json:"enabled"`
		}
		if decodeRequest(w, r, &v) {
			writeBotResult(w, nil, s.store.SetBotProjectFile(r.Context(), currentUser(r).ID, r.PathValue("bot"), r.PathValue("project"), r.PathValue("file"), v.Enabled))
		}
	}))
	mux.HandleFunc("GET /api/bots/{bot}/routines", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.BotRoutines(r.Context(), currentUser(r).ID, r.PathValue("bot"))
		writeBotResult(w, items, err)
	}))
	saveRoutine := s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var req storage.BotRoutine
		req.Schedule.Enabled = true
		req.Schedule.Timezone = validTimezone(r.Header.Get("X-Client-Timezone"))
		if !decodeRequest(w, r, &req) {
			return
		}
		req.ID, req.BotID = r.PathValue("routine"), r.PathValue("bot")
		item, err := s.store.SaveBotRoutine(r.Context(), currentUser(r).ID, req, time.Now())
		writeBotResult(w, item, err)
	})
	mux.HandleFunc("POST /api/bots/{bot}/routines", saveRoutine)
	mux.HandleFunc("PATCH /api/bots/{bot}/routines/{routine}", saveRoutine)
	mux.HandleFunc("DELETE /api/bots/{bot}/routines/{routine}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		writeBotResult(w, nil, s.store.DeleteBotRoutine(r.Context(), currentUser(r).ID, r.PathValue("bot"), r.PathValue("routine")))
	}))
	mux.HandleFunc("POST /api/bots/{bot}/routines/{routine}/run", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		run, err := s.store.QueueBotRoutine(r.Context(), currentUser(r).ID, r.PathValue("bot"), r.PathValue("routine"), true)
		if err == nil {
			s.launchQueued(run.SessionID)
		}
		writeBotResult(w, run, err)
	}))
	s.registerBotGroupRoutes(mux)
}

func (s *Server) registerBotGroupRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/bot-groups", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.BotGroups(r.Context(), currentUser(r).ID)
		writeBotResult(w, items, err)
	}))
	save := s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var v storage.BotGroup
		if decodeRequest(w, r, &v) {
			v.ID = r.PathValue("group")
			item, err := s.store.SaveBotGroup(r.Context(), currentUser(r).ID, v)
			writeBotResult(w, item, err)
		}
	})
	mux.HandleFunc("POST /api/bot-groups", save)
	mux.HandleFunc("PATCH /api/bot-groups/{group}", save)
	mux.HandleFunc("DELETE /api/bot-groups/{group}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		writeBotResult(w, nil, s.store.DeleteBotGroup(r.Context(), currentUser(r).ID, r.PathValue("group")))
	}))
	mux.HandleFunc("GET /api/bot-groups/{group}/messages", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		items, err := s.store.BotGroupMessages(r.Context(), currentUser(r).ID, r.PathValue("group"))
		writeBotResult(w, items, err)
	}))
	mux.HandleFunc("POST /api/bot-groups/{group}/messages", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			Body    string `json:"body"`
			ReplyID string `json:"reply_id"`
		}
		if !decodeRequest(w, r, &v) {
			return
		}
		items, err := s.store.QueueGroupMessage(r.Context(), currentUser(r).ID, r.PathValue("group"), v.Body, v.ReplyID, validTimezone(r.Header.Get("X-Client-Timezone")))
		if err == nil {
			for _, item := range items {
				s.launchQueued(item.SessionID)
			}
		}
		writeBotResult(w, items, err)
	}))
}

func writeBotResult(w http.ResponseWriter, value any, err error) {
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if value == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, value)
}

func (s *Server) pollBotWork(ctx context.Context) {
	due, err := s.store.DueBotRoutines(ctx)
	if err != nil {
		log.Printf("bot routine poll: %v", err)
		return
	}
	for _, item := range due {
		account, finished, err := s.accounts.begin(ctx, item.UserID)
		if err != nil {
			continue
		}
		v, err := s.store.QueueBotRoutine(account, item.UserID, item.BotID, item.ID, false)
		finished()
		if err == nil {
			s.launchQueued(v.SessionID)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			log.Printf("queue bot routine %s: %v", item.ID, err)
		}
	}
}

func (s *Server) deliverBotReplies(ctx context.Context) {
	ids, err := s.store.PendingBotReplies(ctx)
	if err != nil {
		log.Printf("bot reply poll: %v", err)
		return
	}
	for _, id := range ids {
		threadID, err := s.store.QueueBotReply(ctx, id)
		if err == nil {
			s.launchQueued(threadID)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			log.Printf("queue bot reply %s: %v", id, err)
		}
	}
}

func (s *Server) botHandoff(ctx context.Context, scope agent.RunScope, v storage.Revision) (agent.RunOrigin, string, error) {
	if v.SourceSessionID == "" {
		if len(v.SourceMessageIDs) != 0 {
			return agent.RunOrigin{}, "", i18n.New("invalid_pagination")
		}
		return agent.RunOrigin{Origin: "human"}, "", nil
	}
	if !scope.Bot {
		return agent.RunOrigin{}, "", i18n.New("invalid_bot")
	}
	excerpt, err := s.store.HandoffContext(ctx, scope.UserID, v.SourceSessionID, v.SourceMessageIDs)
	return agent.RunOrigin{Origin: "handoff", OriginID: v.SourceSessionID}, excerpt, err
}
