package api

import (
	"context"
	"net/http"

	"ochi/server/internal/i18n"
	"ochi/server/internal/storage"
)

// botPolicy is what every signed-in client needs to present Bot chats. Model
// and effort stay server-side: clients do not choose them for Bots.
type botPolicy struct {
	ProcessVisible bool `json:"process_visible"`
}

func (s *Server) botPolicy(w http.ResponseWriter, r *http.Request) {
	visible, err := s.store.BotProcessVisible(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, botPolicy{ProcessVisible: visible})
}

// botSelection resolves the administrator's Bot model and effort. An empty
// model follows the published default chat model. A user's Session or
// preferred model is never consulted, and an unavailable configured model
// fails explicitly instead of falling back.
func (s *Server) botSelection(ctx context.Context) (storage.Model, storage.Provider, string, error) {
	settings, err := s.store.Settings(ctx)
	if err != nil {
		return storage.Model{}, storage.Provider{}, "", err
	}
	model, provider, err := s.selectedModel(ctx, settings.BotModelID, settings.BotEffort)
	if err != nil {
		return model, provider, "", err
	}
	if model.Kind != "chat" {
		return model, provider, "", i18n.New("bot_model_invalid")
	}
	effort := settings.BotEffort
	if effort == "" {
		effort = model.DefaultEffort
	}
	return model, provider, effort, nil
}

// validateBotSettings uses the same catalog checks as a Session selection.
func (s *Server) validateBotSettings(ctx context.Context, settings storage.Settings) error {
	if settings.BotModelID == "" {
		if settings.BotEffort != "" {
			return i18n.New("bot_effort_requires_model")
		}
		return nil
	}
	model, err := s.store.Model(ctx, settings.BotModelID)
	if err != nil || model.Kind != "chat" {
		return i18n.New("bot_model_invalid")
	}
	_, _, err = s.selectedModel(ctx, settings.BotModelID, settings.BotEffort)
	return err
}
