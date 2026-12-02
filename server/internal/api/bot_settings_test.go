package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"ochi/server/internal/agent"
	"ochi/server/internal/storage"
)

func TestBotSettingsAdministratorOwnsModelAndProcessPolicy(t *testing.T) {
	f := newCoreHTTPFixture(t)
	ctx := context.Background()
	models, err := f.server.store.Models(ctx, false)
	if err != nil || len(models) != 1 {
		t.Fatal("missing default chat model fixture")
	}
	session := models[0]
	botModel, err := f.server.store.SaveModel(ctx, storage.Model{ProviderID: session.ProviderID, Name: "Bot model", Model: "fixture-bot", Kind: "chat",
		Available: true, Enabled: true, EffortParameter: "reasoning_effort", Efforts: []string{"low", "high"}, DefaultEffort: "low", ReasoningKind: "effort"})
	if err != nil {
		t.Fatal(err)
	}

	var policy botPolicy
	if json.Unmarshal(f.request(t, f.token, http.MethodGet, "/api/bot-settings", "", http.StatusOK), &policy) != nil || policy.ProcessVisible {
		t.Fatal("Bot processing steps must be hidden by default")
	}
	f.request(t, f.token, http.MethodPatch, "/api/admin/settings", `{"bot_process_visible":true}`, http.StatusForbidden)
	f.request(t, f.foreign, http.MethodPatch, "/api/admin/settings", `{"bot_effort":"high"}`, http.StatusBadRequest)
	f.request(t, f.foreign, http.MethodPatch, "/api/admin/settings", fmt.Sprintf(`{"bot_model_id":%q,"bot_effort":"max"}`, botModel.ID), http.StatusBadRequest)
	f.request(t, f.foreign, http.MethodPatch, "/api/admin/settings", `{"bot_model_id":"00000000-0000-4000-8000-000000000000"}`, http.StatusBadRequest)
	var saved storage.Settings
	body := fmt.Sprintf(`{"bot_model_id":%q,"bot_effort":"high","bot_process_visible":true}`, botModel.ID)
	if json.Unmarshal(f.request(t, f.foreign, http.MethodPatch, "/api/admin/settings", body, http.StatusOK), &saved) != nil ||
		saved.BotModelID != botModel.ID || saved.BotEffort != "high" || !saved.BotProcessVisible {
		t.Fatal("administrator Bot settings were not saved")
	}
	if json.Unmarshal(f.request(t, f.token, http.MethodGet, "/api/bot-settings", "", http.StatusOK), &policy) != nil || !policy.ProcessVisible {
		t.Fatal("clients did not receive the saved process policy")
	}

	bot, err := f.server.store.SaveBot(ctx, f.owner, storage.Assistant{Name: "Model QA", Description: "Checks model ownership"}, 0, false)
	if err != nil || bot.SessionID == "" {
		t.Fatal("could not create Bot fixture")
	}
	// A value written before this policy existed must not leak into Bot runs.
	if _, err := f.server.store.UpdateSession(ctx, f.owner, bot.SessionID, "", session.ID, ""); err != nil {
		t.Fatal(err)
	}
	thread := "/api/sessions/" + bot.SessionID
	f.request(t, f.token, http.MethodPatch, thread, fmt.Sprintf(`{"model_id":%q}`, session.ID), http.StatusBadRequest)
	f.request(t, f.token, http.MethodPatch, thread, `{"effort":"low"}`, http.StatusBadRequest)
	f.request(t, f.token, http.MethodPatch, thread, `{"reasoning_enabled":true}`, http.StatusBadRequest)
	f.request(t, f.token, http.MethodPost, thread+"/runs", fmt.Sprintf(`{"message":"hi","model_id":%q}`, session.ID), http.StatusBadRequest)
	f.request(t, f.token, http.MethodPost, thread+"/runs", `{"message":"hi","effort":"low"}`, http.StatusBadRequest)
	// Ordinary Sessions keep their own selection.
	ordinary, err := f.server.store.CreateSession(ctx, f.owner)
	if err != nil {
		t.Fatal(err)
	}
	f.request(t, f.token, http.MethodPatch, "/api/sessions/"+ordinary.ID, fmt.Sprintf(`{"model_id":%q,"effort":"low"}`, botModel.ID), http.StatusOK)

	capture := coreMemoryRequestCapture{requests: make(chan agent.Request, 1)}
	f.server.agent = capture
	var queued struct {
		RunID string `json:"run_id"`
	}
	if json.Unmarshal(f.request(t, f.token, http.MethodPost, thread+"/runs", `{"message":"Admitted with the administrator model"}`, http.StatusAccepted), &queued) != nil || queued.RunID == "" {
		t.Fatal("Bot run was not accepted")
	}
	var request agent.Request
	select {
	case request = <-capture.requests:
	case <-time.After(5 * time.Second):
		t.Fatal("Bot run did not reach the generator")
	}
	if request.Config.ModelID != botModel.ID || request.Config.Effort != "high" {
		t.Fatalf("Bot run used %s/%s, want the administrator selection", request.Config.ModelID, request.Config.Effort)
	}
	run, err := f.server.store.GetRun(ctx, f.owner, queued.RunID)
	if err != nil || run.ModelID != botModel.ID || run.Effort != "high" {
		t.Fatal("first admission did not record the administrator selection")
	}

	// Clearing the model falls back to the published default chat model, never the Bot thread's stored value.
	f.request(t, f.foreign, http.MethodPatch, "/api/admin/settings", `{"bot_model_id":"","bot_effort":""}`, http.StatusOK)
	if err := f.server.store.SaveModelOrder(ctx, []string{botModel.ID, session.ID}, botModel.ID); err != nil {
		t.Fatal(err)
	}
	model, _, effort, err := f.server.botSelection(ctx)
	if err != nil || model.ID != botModel.ID || effort != "low" {
		t.Fatalf("default Bot selection = %s/%s, %v", model.ID, effort, err)
	}
}
