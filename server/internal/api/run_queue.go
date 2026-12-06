package api

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
	"ochi/server/internal/storage"
)

const checkpointTimeout = 5 * time.Second

func (s *Server) startRun(parent context.Context, userID, sessionID, prompt, modelID, effort string, attachmentIDs []string, revision ...storage.Revision) (runtime.Snapshot, error) {
	parent, finishAdmission, err := s.accounts.begin(parent, userID)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	defer finishAdmission()
	if s.agent == nil {
		return runtime.Snapshot{}, i18n.New("runner_unconfigured")
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), 10*time.Second)
	defer cancel()
	session, err := s.store.GetSession(ctx, userID, sessionID)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	bot := session.Source == "bot"
	if bot && (modelID != "" || effort != "") {
		// Bots run on the administrator's model; a client cannot override it.
		return runtime.Snapshot{}, i18n.New("bot_model_managed")
	}
	if modelID == "" && !bot {
		modelID = session.ModelID
	}
	if effort == "" && modelID == session.ModelID && !bot {
		effort = session.Effort
	}
	var model storage.Model
	if _, demo := s.agent.(agent.DemoGenerator); demo {
		model.Name = "Demo"
	} else {
		if bot {
			// Fail early with the same explicit error admission would report.
			model, _, effort, err = s.botSelection(ctx)
		} else {
			model, _, err = s.selectedModel(ctx, modelID, effort)
		}
		if err != nil {
			return runtime.Snapshot{}, err
		}
		if err = s.checkHistoryCompatibility(ctx, sessionID, model); err != nil {
			return runtime.Snapshot{}, err
		}
	}
	if effort == "" {
		effort = model.DefaultEffort
	}
	if _, err = s.attachmentsForRun(ctx, userID, sessionID, attachmentIDs); err != nil {
		return runtime.Snapshot{}, err
	}
	var rev storage.Revision
	if len(revision) > 0 {
		rev = revision[0]
	}
	if session.Source == "bot" && (rev.EditMessageID != "" || rev.RetryRunID != "") {
		return runtime.Snapshot{}, i18n.New("bot_send_followup")
	}
	if rev.EditMessageID != "" || rev.RetryRunID != "" {
		if rev.EditMessageID != "" && rev.RetryRunID != "" {
			return runtime.Snapshot{}, i18n.New("edit_retry_conflict")
		}
		if session.ActiveRunID != "" {
			return runtime.Snapshot{}, i18n.New("stop_before_edit")
		}
		last, lastErr := s.store.LastUserMessage(ctx, userID, sessionID, rev)
		if lastErr != nil {
			return runtime.Snapshot{}, lastErr
		}
		if rev.RetryRunID != "" {
			prompt = last.Content
		}
	}
	id, err := newID()
	if err != nil {
		return runtime.Snapshot{}, err
	}
	origin, excerpt, err := s.botHandoff(ctx, agent.RunScope{UserID: userID, Bot: session.Source == "bot"}, rev)
	if err != nil {
		return runtime.Snapshot{}, err
	}
	if session.Source == "schedule" || isLegacySchedule(ctx) {
		origin.Origin = "legacy_schedule"
	}
	snapshot, err := s.store.EnqueueRun(ctx, storage.PendingRun{RunID: id, SessionID: sessionID, UserID: userID, Message: prompt + excerpt, ModelID: model.ID, ModelName: model.Name, Effort: effort, AttachmentIDs: attachmentIDs, Revision: rev, Timezone: clientTimezone(ctx), RunOrigin: origin}, rev.Priority)
	if err != nil {
		return snapshot, err
	}
	s.runtime.Restore(snapshot)
	if rev.Priority {
		s.cancelSessionActive(ctx, userID, sessionID)
	}
	s.launchQueued(sessionID)
	if live, ok := s.runtime.Get(id); ok {
		return live.Snapshot(), nil
	}
	return snapshot, nil
}

func (s *Server) StartQueue(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	s.queueCancel = cancel
	s.backgroundWG.Add(1)
	go func() {
		defer s.backgroundWG.Done()
		ticker := time.NewTicker(750 * time.Millisecond)
		defer ticker.Stop()
		for {
			if ctx.Err() != nil || s.backgroundCtx.Err() != nil {
				return
			}
			query, done := context.WithTimeout(ctx, 5*time.Second)
			expired, err := s.store.ExpireCheckpoints(query)
			done()
			if err != nil && ctx.Err() == nil {
				log.Printf("expire waiting runs: %v", err)
			}
			for _, item := range expired {
				s.runtime.ApplySnapshot(item.Snapshot)
				s.finishTerminalRunSnapshot(ctx, item.UserID, item.Snapshot)
				s.launchQueued(item.Snapshot.SessionID)
			}
			query, done = context.WithTimeout(ctx, 5*time.Second)
			sessions, err := s.store.ReadyQueuedSessions(query)
			done()
			if err != nil && ctx.Err() == nil {
				log.Printf("pending requests: %v", err)
			}
			for _, id := range sessions {
				s.launchQueued(id)
			}
			replies, finishReplies := context.WithTimeout(ctx, 10*time.Second)
			s.deliverBotReplies(replies)
			finishReplies()
			select {
			case <-ctx.Done():
				return
			case <-s.backgroundCtx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func (s *Server) launchQueued(sessionID string) {
	if !s.beginQueueAdmission() {
		return
	}
	defer s.queueAdmissions.Done()
	// Admission serializes only one session's short row-lock transaction. Its
	// canonical user turn is appended only after this pending input is claimed.
	ctx, cancel := context.WithTimeout(s.backgroundCtx, 15*time.Second)
	defer cancel()
	userID, err := s.store.SessionOwner(ctx, sessionID)
	if err != nil {
		return
	}
	ctx, finishAccount, err := s.accounts.begin(ctx, userID)
	if err != nil {
		return
	}
	defer finishAccount()
	if enabled, err := s.store.UserEnabled(ctx, userID); err != nil || !enabled {
		return
	}
	v, err := s.store.ClaimQueuedRun(ctx, sessionID)
	if errors.Is(err, storage.ErrActiveRun) || errors.Is(err, pgx.ErrNoRows) {
		return
	}
	if err != nil {
		log.Printf("claim queued request: %v", err)
		return
	}
	// Publish the claim before preparing attachments so a stop request can
	// cancel this manager-owned context even during slow file/provider setup.
	claimed, readErr := s.store.GetRun(ctx, v.UserID, v.RunID)
	if readErr != nil {
		log.Printf("read queued claim %s: %v", v.RunID, readErr)
		return
	}
	s.runtime.ApplySnapshot(claimed)
	ctx = withClientTimezone(ctx, v.Timezone)
	if v.Resuming {
		// A run that already started keeps the selection recorded on it, even
		// if an administrator has since changed the Bot model.
		ctx = context.WithValue(ctx, resumeRunContextKey{}, true)
		v.ModelID, v.Effort = claimed.ModelID, claimed.Effort
	}
	_, err = s.startQueuedRun(ctx, v.UserID, v.SessionID, v.RunID, v.Message, v.ModelID, v.Effort, v.AttachmentIDs, v.Revision)
	if err == nil {
		return
	}
	persist, finish := context.WithTimeout(context.Background(), checkpointTimeout)
	defer finish()
	if errors.Is(err, runtime.ErrRunExists) && v.Resuming {
		if err := s.store.ReturnClaim(persist, v.RunID, claimed.Attempt); err != nil {
			log.Printf("return queued claim %s: %v", v.RunID, err)
		}
		return
	}
	snapshot, readErr := s.store.GetRun(persist, v.UserID, v.RunID)
	if readErr == nil {
		if runtime.IsTerminal(snapshot.Status) {
			s.runtime.ApplySnapshot(snapshot)
			if snapshot.Durable {
				s.finishTerminalRunSnapshot(persist, v.UserID, snapshot)
			}
			return
		}
		if snapshot.Status == runtime.StatusCancelling {
			snapshot.Status = runtime.StatusCancelled
			snapshot = runtime.ReconcileTerminal(snapshot)
		} else {
			code := runtime.FailureCode(err)
			snapshot.Status, snapshot.Error, snapshot.ErrorCode = runtime.StatusFailed, i18n.Text(i18n.English, code, nil), code
		}
		snapshot.Seq++
		snapshot.UpdatedAt = time.Now().UTC()
		if err := s.store.CompleteRun(persist, snapshot); err == nil {
			s.runtime.ApplySnapshot(snapshot)
			if snapshot.Durable {
				s.finishTerminalRunSnapshot(persist, v.UserID, snapshot)
			}
		} else {
			log.Printf("persist failed run %s: %v", v.RunID, err)
			return
		}
	}
	log.Printf("start queued run %s: %v", v.RunID, err)
}

func (s *Server) beginQueueAdmission() bool {
	s.queueAdmissionMu.Lock()
	defer s.queueAdmissionMu.Unlock()
	if s.draining || s.backgroundCtx.Err() != nil {
		return false
	}
	// Add and the drain boundary share a lock: Wait cannot miss a claimed run
	// that has not reached runtime.Start yet.
	s.queueAdmissions.Add(1)
	return true
}

func (s *Server) cancelSessionActive(ctx context.Context, userID, sessionID string) {
	session, err := s.store.GetSession(ctx, userID, sessionID)
	if err != nil || session.ActiveRunID == "" {
		return
	}
	if live, ok := s.runtime.Get(session.ActiveRunID); ok {
		live.Cancel()
	}
}

func (s *Server) registerQueueRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/sessions/{id}/queue", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		v, err := s.store.PendingRuns(r.Context(), currentUser(r).ID, r.PathValue("id"))
		if err != nil {
			writeStoreError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, v)
	}))
	mux.HandleFunc("DELETE /api/sessions/{id}/queue/{runId}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		userID := currentUser(r).ID
		if err := s.store.CancelPendingRun(r.Context(), userID, r.PathValue("id"), r.PathValue("runId")); err != nil {
			writeStoreError(w, err)
			return
		}
		if snapshot, err := s.store.GetRun(r.Context(), userID, r.PathValue("runId")); err == nil {
			s.runtime.ApplySnapshot(snapshot)
			if snapshot.Durable {
				s.finishTerminalRunSnapshot(r.Context(), userID, snapshot)
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.HandleFunc("PATCH /api/sessions/{id}/queue/{runId}", s.auth.require(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Message *string `json:"message"`
			ModelID *string `json:"model_id"`
			Effort  *string `json:"effort"`
		}
		if !decodeRequest(w, r, &input) {
			return
		}
		userID := currentUser(r).ID
		items, err := s.store.PendingRuns(r.Context(), userID, r.PathValue("id"))
		if err != nil {
			writeStoreError(w, err)
			return
		}
		var selected *storage.PendingRun
		for i := range items {
			if items[i].RunID == r.PathValue("runId") {
				selected = &items[i]
				break
			}
		}
		if selected == nil {
			writeStoreError(w, pgx.ErrNoRows)
			return
		}
		if input.ModelID != nil || input.Effort != nil {
			session, err := s.store.GetSession(r.Context(), userID, r.PathValue("id"))
			if err != nil {
				writeStoreError(w, err)
				return
			}
			if session.Source == "bot" {
				writeError(w, http.StatusBadRequest, i18n.New("bot_model_managed"))
				return
			}
		}
		if input.Message != nil {
			selected.Message = strings.TrimSpace(*input.Message)
		}
		if input.ModelID != nil {
			selected.ModelID = *input.ModelID
			selected.Effort = ""
		}
		if input.Effort != nil {
			selected.Effort = *input.Effort
		}
		if selected.Message == "" {
			writeError(w, http.StatusBadRequest, i18n.New("message_required"))
			return
		}
		if _, demo := s.agent.(agent.DemoGenerator); !demo {
			model, _, err := s.selectedModel(r.Context(), selected.ModelID, selected.Effort)
			if err != nil {
				writeStartError(w, err)
				return
			}
			selected.ModelName = model.Name
		}
		v, err := s.store.EditPendingRun(r.Context(), userID, selected.SessionID, selected.RunID, selected.Message, selected.ModelID, selected.ModelName, selected.Effort)
		if err != nil {
			writeStartError(w, err)
			return
		}
		if snapshot, err := s.store.GetRun(r.Context(), userID, v.RunID); err == nil {
			s.runtime.ApplySnapshot(snapshot)
		}
		writeJSON(w, http.StatusOK, v)
	}))
}
