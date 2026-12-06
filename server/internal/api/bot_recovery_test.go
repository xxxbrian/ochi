package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ochi/server/internal/agent"
	"ochi/server/internal/runtime"
	"ochi/server/internal/storage"
	"ochi/server/internal/workspace"
)

type botRecoveryTools struct {
	mu           sync.Mutex
	closedRuns   map[string]bool
	finished     []agent.RunScope
	cancelSvc    []bool
	execCalls    int
	fetchCalls   int
	jobCalls     int
	observeCalls int
	onCall       func(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (agent.ToolResult, error)
	onLookup     func(ctx context.Context, scope agent.RunScope, occurrence string) (agent.ToolResult, bool, error)
}

func newBotRecoveryTools() *botRecoveryTools {
	return &botRecoveryTools{closedRuns: map[string]bool{}}
}

func (t *botRecoveryTools) DispatchAware() bool { return true }

func (t *botRecoveryTools) Definitions(ctx context.Context, _ string) ([]agent.ToolDefinition, error) {
	scope, _ := agent.ScopeFromContext(ctx)
	envSchema := `"enum":["compute","desktop"],"default":"compute"`
	if scope.Bot {
		envSchema = `"enum":["desktop"],"default":"desktop"`
	}
	return []agent.ToolDefinition{
		{
			Name:       "exec",
			Parameters: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"},"environment":{"type":"string",` + envSchema + `}},"required":["command"],"additionalProperties":false}`),
			Execution:  &agent.ToolExecution{ExternalSend: true, Irreversible: true, Resources: []string{"desktop", "project"}},
		},
		{
			Name:       "job",
			Parameters: json.RawMessage(`{"type":"object","properties":{"action":{"type":"string","enum":["status","wait","cancel"]},"job_id":{"type":"string"},"environment":{"type":"string",` + envSchema + `}},"required":["action","job_id"],"additionalProperties":false}`),
			Execution:  &agent.ToolExecution{},
		},
		{
			Name:       "web_fetch",
			Parameters: json.RawMessage(`{"type":"object","properties":{"url":{"type":"string"},"path":{"type":"string"},"environment":{"type":"string",` + envSchema + `}},"required":["url"],"additionalProperties":false}`),
			Execution:  &agent.ToolExecution{ExternalSend: true, Resources: []string{"project"}},
		},
		{
			Name:       "browser_observe",
			Parameters: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
			Execution:  &agent.ToolExecution{ReadOnly: true, Resources: []string{"desktop", "project"}},
		},
	}, nil
}

func (t *botRecoveryTools) ToolResources(name string) []string {
	switch name {
	case "exec", "browser_observe":
		return []string{"desktop", "project"}
	case "web_fetch":
		return []string{"project"}
	default:
		return nil
	}
}

func (t *botRecoveryTools) Bridge(_ context.Context, _, _, path string, _ []byte) (int, http.Header, []byte, error) {
	if path == "/workspace/init" {
		return http.StatusOK, http.Header{}, []byte(`{"path":"/data/files"}`), nil
	}
	return http.StatusOK, http.Header{}, []byte(`{"ok":true}`), nil
}

func (t *botRecoveryTools) ActiveJobs(context.Context, string) ([]workspace.Job, error) {
	return nil, nil
}

func (t *botRecoveryTools) FinishRun(_ context.Context, scope agent.RunScope, services bool) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.closedRuns[scope.RunID] = true
	t.finished = append(t.finished, scope)
	t.cancelSvc = append(t.cancelSvc, services)
	return nil
}

func (t *botRecoveryTools) CancelSessionJobs(context.Context, string, string) error { return nil }

func (t *botRecoveryTools) LookupJobByOccurrence(ctx context.Context, scope agent.RunScope, occurrence string) (agent.ToolResult, bool, error) {
	if t.onLookup != nil {
		return t.onLookup(ctx, scope, occurrence)
	}
	return agent.ToolResult{}, false, nil
}

func (t *botRecoveryTools) Call(ctx context.Context, _ string, name string, args json.RawMessage) (agent.ToolResult, error) {
	scope, _ := agent.ScopeFromContext(ctx)
	if t.onCall != nil {
		return t.onCall(ctx, scope, name, args)
	}
	t.mu.Lock()
	closed := t.closedRuns[scope.RunID]
	t.mu.Unlock()
	if name == "exec" && closed {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("job scope has already finished"))
	}
	if err := agent.MarkToolDispatched(ctx); err != nil {
		return agent.ToolResult{}, err
	}
	t.mu.Lock()
	if name == "exec" {
		t.execCalls++
	}
	t.mu.Unlock()
	return agent.ToolResult{Output: `{"status":"completed","exit_code":0,"stdout":"ok"}`}, nil
}

type fixtureToolCall struct {
	ID   string
	Name string
	Args map[string]any
}

func newScriptedProvider(t *testing.T, decide func(messages []map[string]any, tools map[string]json.RawMessage) (reply string, call *fixtureToolCall), onImage func(w http.ResponseWriter, r *http.Request)) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/images/generations" {
			if onImage != nil {
				onImage(w, r)
				return
			}
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Path != "/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req struct {
			Messages []map[string]any `json:"messages"`
			Tools    []struct {
				Function struct {
					Name       string          `json:"name"`
					Parameters json.RawMessage `json:"parameters"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		toolSchemas := map[string]json.RawMessage{}
		for _, item := range req.Tools {
			toolSchemas[item.Function.Name] = item.Function.Parameters
		}
		reply, call := decide(req.Messages, toolSchemas)
		w.Header().Set("Content-Type", "text/event-stream")
		delta := map[string]any{"role": "assistant"}
		finish := "stop"
		if call != nil {
			rawArgs, _ := json.Marshal(call.Args)
			delta["tool_calls"] = []map[string]any{{
				"index":    0,
				"id":       call.ID,
				"type":     "function",
				"function": map[string]any{"name": call.Name, "arguments": string(rawArgs)},
			}}
			finish = "tool_calls"
		} else {
			delta["content"] = reply
		}
		c1, _ := json.Marshal(map[string]any{"id": "1", "choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": nil}}})
		c2, _ := json.Marshal(map[string]any{"id": "1", "choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": finish}}})
		_, _ = fmt.Fprintf(w, "data: %s\n\ndata: %s\n\ndata: [DONE]\n\n", c1, c2)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func openBotRecoveryStore(t *testing.T) (*storage.Store, *pgxpool.Pool) {
	t.Helper()
	dsn := os.Getenv("OCHI_PROCESS_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set OCHI_PROCESS_TEST_DATABASE_URL to the disposable ochi_process_qa database")
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil || config.ConnConfig.Database != "ochi_process_qa" || config.ConnConfig.RuntimeParams["options"] != "" {
		t.Fatalf("refusing test outside explicit ochi_process_qa database: %v", err)
	}
	address, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	config.ConnConfig.RuntimeParams["search_path"] = "public"
	config.MaxConns = 2
	admin, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	for _, ext := range []string{"pgcrypto", "vector", "pg_trgm"} {
		if _, err := admin.Exec(ctx, "CREATE EXTENSION IF NOT EXISTS "+ext+" WITH SCHEMA public"); err != nil && !strings.Contains(err.Error(), "23505") {
			admin.Close()
			t.Fatal(err)
		}
	}
	var suffix [8]byte
	_, _ = rand.Read(suffix[:])
	schema := "bot_recovery_qa_" + hex.EncodeToString(suffix[:])
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		admin.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanupCancel()
		_, _ = admin.Exec(cleanupCtx, "DROP SCHEMA "+quoted+" CASCADE")
		admin.Close()
	})
	query := address.Query()
	query.Set("search_path", schema+",public")
	address.RawQuery = query.Encode()
	scopedDSN := address.String()
	store, err := storage.Open(ctx, scopedDSN)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Close)
	pool, err := pgxpool.New(ctx, scopedDSN)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return store, pool
}

func setupBotTestEnv(t *testing.T, providerURL string, tools *botRecoveryTools, withImageModel bool) (coreHTTPFixture, storage.Assistant, *pgxpool.Pool) {
	t.Helper()
	store, pool := openBotRecoveryStore(t)
	ctx := context.Background()
	for _, user := range []storage.User{
		{ID: "core-http-owner", Username: "core-http-owner", DisplayName: "Fixture", Role: "user"},
		{ID: "core-http-admin", Username: "core-http-admin", DisplayName: "Other", Role: "admin"},
	} {
		if err := store.BootstrapUser(ctx, user); err != nil {
			t.Fatal(err)
		}
	}
	s, err := NewServer(store, nil, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Shutdown(context.Background()) })
	f := coreHTTPFixture{server: s, owner: "core-http-owner", token: "fixture-owner-token", foreign: "fixture-admin-token"}
	for token, user := range map[string]string{f.token: f.owner, f.foreign: "core-http-admin"} {
		if err := store.CreateLogin(ctx, tokenHash(token), user, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	f.session, err = store.CreateSession(ctx, f.owner)
	if err != nil {
		t.Fatal(err)
	}
	f.server.SetTools(tools)
	gen, err := agent.NewOpenAI(agent.Config{BaseURL: providerURL, APIKey: "fixture", Model: "fixture-bot"})
	if err != nil {
		t.Fatal(err)
	}
	f.server.agent = gen
	provider, err := f.server.store.SaveProvider(ctx, storage.Provider{
		Name: "Recovery QA Provider", BaseURL: providerURL, APIKey: "fixture", Enabled: true, TimeoutSeconds: 5,
	})
	if err != nil {
		t.Fatal(err)
	}
	chat, err := f.server.store.SaveModel(ctx, storage.Model{
		ProviderID: provider.ID, Name: "Recovery Bot Chat", Model: "fixture-bot", Kind: "chat",
		Available: true, Enabled: true, SupportsTools: true, ContextWindow: 64000,
	})
	if err != nil {
		t.Fatal(err)
	}
	settings := storage.Settings{BotModelID: chat.ID, MaxToolRounds: 20}
	if withImageModel {
		img, err := f.server.store.SaveModel(ctx, storage.Model{
			ProviderID: provider.ID, Name: "Recovery Bot Image", Model: "fixture-image", Kind: "image",
			Available: true, Enabled: true, SupportsImageGeneration: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		settings.ImageModelID = img.ID
	}
	if err := f.server.store.SaveSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	bot, err := f.server.store.SaveBot(ctx, f.owner, storage.Assistant{Name: "Recovery Bot", Description: "Tests Bot recovery"}, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	return f, bot, pool
}

func waitFinishCalls(t *testing.T, tools *botRecoveryTools, want int) ([]agent.RunScope, []bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tools.mu.Lock()
		n := len(tools.finished)
		if n >= want {
			finished := append([]agent.RunScope(nil), tools.finished...)
			cancelSvc := append([]bool(nil), tools.cancelSvc...)
			tools.mu.Unlock()
			return finished, cancelSvc
		}
		tools.mu.Unlock()
		time.Sleep(15 * time.Millisecond)
	}
	tools.mu.Lock()
	finished := append([]agent.RunScope(nil), tools.finished...)
	cancelSvc := append([]bool(nil), tools.cancelSvc...)
	tools.mu.Unlock()
	t.Fatalf("FinishRun calls = %d, want >= %d (finished=%+v cancelSvc=%+v)", len(finished), want, finished, cancelSvc)
	return nil, nil
}

func waitRunSettle(t *testing.T, f coreHTTPFixture, runID string) runtime.Snapshot {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		var snap runtime.Snapshot
		body := f.request(t, f.token, http.MethodGet, "/api/runs/"+runID, "", http.StatusOK)
		if err := json.Unmarshal(body, &snap); err != nil {
			t.Fatal(err)
		}
		if runtime.IsTerminal(snap.Status) || snap.Status == runtime.StatusWaitingUser {
			return snap
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("run %s did not settle in time", runID)
	return runtime.Snapshot{}
}

func startBotTurn(t *testing.T, f coreHTTPFixture, sessionID, message string) runtime.Snapshot {
	t.Helper()
	var queued runtime.Snapshot
	body := f.request(t, f.token, http.MethodPost, "/api/sessions/"+sessionID+"/runs",
		fmt.Sprintf(`{"message":%q}`, message), http.StatusAccepted)
	if err := json.Unmarshal(body, &queued); err != nil || queued.RunID == "" {
		t.Fatalf("failed to start turn: %s", body)
	}
	return waitRunSettle(t, f, queued.RunID)
}

func toolOutputsMap(messages []map[string]any) map[string]string {
	start := 0
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i]["role"] == "user" {
			start = i + 1
			break
		}
	}
	out := map[string]string{}
	for _, m := range messages[start:] {
		if m["role"] == "tool" {
			id, _ := m["tool_call_id"].(string)
			content, _ := m["content"].(string)
			out[id] = content
		}
	}
	return out
}

func assertCanonicalToolPairing(t *testing.T, pool *pgxpool.Pool, sessionID string) {
	t.Helper()
	var unpaired int
	err := pool.QueryRow(context.Background(), `
		SELECT count(*) FROM canonical_messages c CROSS JOIN LATERAL
		  jsonb_array_elements(COALESCE(c.payload->'tool_calls','[]'::jsonb)) AS call
		WHERE c.session_id=$1 AND NOT c.staged AND NOT c.archived
		  AND NOT EXISTS(SELECT 1 FROM canonical_messages t WHERE t.run_id=c.run_id AND NOT t.staged AND NOT t.archived
		    AND t.round_id=c.round_id AND t.payload->>'tool_call_id'=call->>'id')`, sessionID).Scan(&unpaired)
	if err != nil {
		t.Fatal(err)
	}
	if unpaired != 0 {
		t.Fatalf("found %d unpaired canonical tool_calls in session %s", unpaired, sessionID)
	}
}

func TestBotPreDispatchRefusalsTerminalErrorsAndReadOnlyRetry(t *testing.T) {
	tools := newBotRecoveryTools()
	tools.onCall = func(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (agent.ToolResult, error) {
		switch name {
		case "exec":
			var input struct {
				Command string `json:"command"`
			}
			_ = json.Unmarshal(args, &input)
			if err := agent.MarkToolDispatched(ctx); err != nil {
				return agent.ToolResult{}, err
			}
			tools.mu.Lock()
			tools.execCalls++
			tools.mu.Unlock()
			if input.Command == "not-executed-bridge" {
				return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("command is required"))
			}
			if input.Command == "terminal-error" {
				return agent.ToolResult{}, agent.MarkToolFailed(errors.New("bridge terminal failure"))
			}
			return agent.ToolResult{Output: `{"status":"completed","exit_code":0,"stdout":"GOOD_EXEC"}`}, nil
		case "web_fetch":
			var input struct {
				Path string `json:"path"`
			}
			_ = json.Unmarshal(args, &input)
			if err := agent.MarkToolDispatched(ctx); err != nil {
				return agent.ToolResult{}, err
			}
			tools.mu.Lock()
			tools.fetchCalls++
			n := tools.fetchCalls
			tools.mu.Unlock()
			if input.Path == "" {
				if n == 1 {
					return agent.ToolResult{}, io.ErrUnexpectedEOF
				}
				return agent.ToolResult{Output: `{"status":200,"text":"RETRY_FETCH_OK"}`}, nil
			}
			return agent.ToolResult{}, agent.MarkToolFailed(errors.New("HTTP Error 404: Not Found"))
		case "job":
			tools.mu.Lock()
			tools.jobCalls++
			n := tools.jobCalls
			tools.mu.Unlock()
			if n == 1 {
				return agent.ToolResult{}, io.EOF
			}
			return agent.ToolResult{Output: `{"status":"completed","exit_code":0}`}, nil
		case "browser_observe":
			tools.mu.Lock()
			tools.observeCalls++
			tools.mu.Unlock()
			return agent.ToolResult{}, errors.New("browser tab not open")
		}
		return agent.ToolResult{Output: `{}`}, nil
	}

	var observedBotTools map[string]json.RawMessage
	provider := newScriptedProvider(t, func(messages []map[string]any, schemas map[string]json.RawMessage) (string, *fixtureToolCall) {
		if len(schemas) > 0 && observedBotTools == nil {
			observedBotTools = schemas
		}
		outputs := toolOutputsMap(messages)
		plan := []fixtureToolCall{
			{ID: "c-compute", Name: "exec", Args: map[string]any{"command": "echo bad", "environment": "compute"}},
			{ID: "c-bridge-ne", Name: "exec", Args: map[string]any{"command": "not-executed-bridge"}},
			{ID: "c-term", Name: "exec", Args: map[string]any{"command": "terminal-error"}},
			{ID: "c-fetch-staging", Name: "web_fetch", Args: map[string]any{"url": "https://example.invalid/ok"}},
			{ID: "c-fetch-404", Name: "web_fetch", Args: map[string]any{"url": "https://example.invalid/404", "path": "doc.txt"}},
			{ID: "c-job-status", Name: "job", Args: map[string]any{"action": "status", "job_id": "0123456789abcdef0123456789abcdef"}},
			{ID: "c-obs", Name: "browser_observe", Args: map[string]any{}},
			{ID: "c-ok", Name: "exec", Args: map[string]any{"command": "echo good"}},
		}
		for i := range plan {
			if _, ok := outputs[plan[i].ID]; !ok {
				return "", &plan[i]
			}
		}
		if !strings.Contains(outputs["c-ok"], "GOOD_EXEC") || !strings.Contains(outputs["c-fetch-staging"], "RETRY_FETCH_OK") || !strings.Contains(outputs["c-fetch-404"], "404") {
			return "UNEXPECTED_OUTPUTS", nil
		}
		return "SELF_RECOVERED_OK", nil
	}, nil)

	f, bot, pool := setupBotTestEnv(t, provider.URL, tools, false)
	snap := startBotTurn(t, f, bot.SessionID, "run recovery battery")
	if snap.Status != runtime.StatusCompleted {
		t.Fatalf("status=%s waiting=%+v error=%s", snap.Status, snap.WaitingInput, snap.Error)
	}
	if len(snap.Decisions) != 0 {
		t.Fatalf("pre-dispatch/terminal/read-only errors must not park decisions: %+v", snap.Decisions)
	}
	if _, hasCopy := observedBotTools["files_copy"]; hasCopy {
		t.Fatal("Bot advertised files_copy")
	}
	if _, hasPerm := observedBotTools["request_computer_permission"]; hasPerm {
		t.Fatal("Bot advertised request_computer_permission")
	}
	for _, name := range []string{"exec", "web_fetch", "read_artifact", "publish_file"} {
		if strings.Contains(string(observedBotTools[name]), `"compute"`) {
			t.Fatalf("Bot %s schema advertised compute: %s", name, observedBotTools[name])
		}
	}
	if tools.fetchCalls != 3 { // 2 attempts for staging retry + 1 attempt for explicit-path 404
		t.Fatalf("fetchCalls = %d, want 3 (bounded retry on staging + no retry on terminal 404)", tools.fetchCalls)
	}
	if tools.jobCalls != 2 { // 1 transient failure + 1 retry success
		t.Fatalf("jobCalls = %d, want 2", tools.jobCalls)
	}
	if tools.execCalls != 3 { // c-compute never reached tool; c-bridge-ne, c-term, c-ok reached tool
		t.Fatalf("execCalls = %d, want 3", tools.execCalls)
	}
	// Verify run_effects has NO row for c-compute, c-bridge-ne (deleted), c-fetch-staging, c-job-status, or c-obs.
	var effectTools []string
	rows, err := pool.Query(context.Background(), `SELECT occurrence,state FROM run_effects WHERE run_id=$1 ORDER BY occurrence`, snap.RunID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var occ, state string
		_ = rows.Scan(&occ, &state)
		if state != "confirmed" {
			t.Fatalf("unexpected non-confirmed effect %s=%s", occ, state)
		}
		effectTools = append(effectTools, occ)
	}
	if len(effectTools) != 3 { // only c-term, c-fetch-404, c-ok
		t.Fatalf("run_effects = %v, want exactly 3 confirmed rows (c-term, c-fetch-404, c-ok)", effectTools)
	}
	routine := agent.RunScope{Bot: true, RunOrigin: agent.RunOrigin{Origin: "routine"}}
	network := &agent.ToolExecution{ExternalSend: true}
	if botActionRequiresConsent(routine, "web_fetch", json.RawMessage(`{"url":"https://example.invalid/"}`), network) ||
		!botActionRequiresConsent(routine, "web_fetch", json.RawMessage(`{"url":"https://example.invalid/","path":"existing.txt"}`), network) {
		t.Fatal("routine fetch must distinguish staging from an explicit destination")
	}
	assertCanonicalToolPairing(t, pool, bot.SessionID)
}

func TestBotDurableParkReleasesLeasesAndResumesWithoutClosingWorkspace(t *testing.T) {
	tools := newBotRecoveryTools()
	provider := newScriptedProvider(t, func(messages []map[string]any, _ map[string]json.RawMessage) (string, *fixtureToolCall) {
		outputs := toolOutputsMap(messages)
		lastUser := ""
		for i := len(messages) - 1; i >= 0; i-- {
			if messages[i]["role"] == "user" {
				lastUser, _ = messages[i]["content"].(string)
				break
			}
		}
		if lastUser == "later turn" {
			if _, ok := outputs["later-exec"]; !ok {
				return "", &fixtureToolCall{ID: "later-exec", Name: "exec", Args: map[string]any{"command": "echo later"}}
			}
			return "LATER_TURN_OK", nil
		}
		if _, ok := outputs["before-park"]; !ok {
			return "", &fixtureToolCall{ID: "before-park", Name: "exec", Args: map[string]any{"command": "echo before"}}
		}
		if _, ok := outputs["ask-user"]; !ok {
			return "", &fixtureToolCall{ID: "ask-user", Name: "request_user_input", Args: map[string]any{"question": "Proceed?", "options": []string{"yes"}}}
		}
		if _, ok := outputs["after-park"]; !ok {
			return "", &fixtureToolCall{ID: "after-park", Name: "exec", Args: map[string]any{"command": "echo after"}}
		}
		return "PARK_RESUME_OK", nil
	}, nil)

	f, bot, pool := setupBotTestEnv(t, provider.URL, tools, false)
	parked := startBotTurn(t, f, bot.SessionID, "park then resume")
	if parked.Status != runtime.StatusWaitingUser || parked.WaitingInput == nil || parked.WaitingInput.Kind != "question" {
		t.Fatalf("expected waiting question, got %+v", parked)
	}
	// Durable park MUST NOT call FinishRun (must not poison closed_runs).
	tools.mu.Lock()
	finishedAtPark := len(tools.finished)
	tools.mu.Unlock()
	if finishedAtPark != 0 {
		t.Fatalf("FinishRun called %d times on durable park, want 0", finishedAtPark)
	}
	// Desktop lease MUST be released while parked so manual takeover or another run can acquire it.
	leaseScope := agent.RunScope{UserID: f.owner, SessionID: bot.SessionID, Bot: true, WorkspaceID: bot.ComputerID}
	acquireCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	if err := f.server.acquireDesktopControl(acquireCtx, leaseScope); err != nil {
		t.Fatalf("desktop lease remained held while Bot was parked: %v", err)
	}
	f.server.resources.ReleaseDesktopControl(leaseScope.ComputerID(), bot.SessionID)

	// Resume SAME run_id and execute a different exec without closed_runs error.
	f.request(t, f.token, http.MethodPost, "/api/runs/"+parked.RunID+"/resume",
		fmt.Sprintf(`{"checkpoint_id":%q,"answer":"yes"}`, parked.WaitingInput.ID), http.StatusAccepted)
	resumed := waitRunSettle(t, f, parked.RunID)
	if resumed.Status != runtime.StatusCompleted {
		t.Fatalf("resumed run failed: status=%s waiting=%+v error=%s", resumed.Status, resumed.WaitingInput, resumed.Error)
	}
	finished, cancelSvc := waitFinishCalls(t, tools, 1)
	if len(finished) != 1 || finished[0].WorkspaceID != bot.ComputerID || cancelSvc[0] != false {
		t.Fatalf("expected one completed FinishRun for %s with cancelSvc=false, got finished=%+v cancelSvc=%+v", bot.ComputerID, finished, cancelSvc)
	}

	// Subsequent turn on the same Bot works cleanly.
	later := startBotTurn(t, f, bot.SessionID, "later turn")
	if later.Status != runtime.StatusCompleted {
		t.Fatalf("later turn failed: %+v", later)
	}
	assertCanonicalToolPairing(t, pool, bot.SessionID)
}

func TestBotTerminalCleanupOnParkedCancelQueuedCancelAndExpiry(t *testing.T) {
	tools := newBotRecoveryTools()
	provider := newScriptedProvider(t, func(messages []map[string]any, _ map[string]json.RawMessage) (string, *fixtureToolCall) {
		outputs := toolOutputsMap(messages)
		if _, ok := outputs["ask-park"]; !ok {
			return "", &fixtureToolCall{ID: "ask-park", Name: "request_user_input", Args: map[string]any{"question": "Wait?"}}
		}
		return "DONE", nil
	}, nil)
	f, bot, pool := setupBotTestEnv(t, provider.URL, tools, false)

	// 1. Cancel parked Bot run -> FinishRun with Bot ComputerID and cancelServices=true.
	parked := startBotTurn(t, f, bot.SessionID, "park for stop")
	if parked.Status != runtime.StatusWaitingUser {
		t.Fatalf("expected waiting_user, got %s", parked.Status)
	}
	f.request(t, f.token, http.MethodPost, "/api/runs/"+parked.RunID+"/cancel", `{}`, http.StatusAccepted)
	finished, cancelSvc := waitFinishCalls(t, tools, 1)
	if len(finished) != 1 || finished[0].RunID != parked.RunID || finished[0].WorkspaceID != bot.ComputerID || !cancelSvc[0] {
		t.Fatalf("parked cancel FinishRun mismatch: finished=%+v cancelSvc=%+v", finished, cancelSvc)
	}

	// 2. Expire parked Bot run -> ExpireCheckpointsDetailed + finishTerminalRunSnapshot.
	expiring := startBotTurn(t, f, bot.SessionID, "park for expire")
	if expiring.Status != runtime.StatusWaitingUser {
		t.Fatalf("expected waiting_user, got %s", expiring.Status)
	}
	if _, err := pool.Exec(context.Background(),
		`UPDATE runs SET checkpoint=jsonb_set(checkpoint,'{ExpiresAt}',to_jsonb(now()-interval '1 second')) WHERE id=$1`, expiring.RunID); err != nil {
		t.Fatal(err)
	}
	expired, err := f.server.store.ExpireCheckpoints(context.Background())
	if err != nil || len(expired) != 1 || expired[0].Snapshot.RunID != expiring.RunID {
		t.Fatalf("ExpireCheckpoints = %+v, %v", expired, err)
	}
	f.server.finishTerminalRunSnapshot(context.Background(), expired[0].UserID, expired[0].Snapshot)
	finished, cancelSvc = waitFinishCalls(t, tools, 2)
	if len(finished) != 2 || finished[1].RunID != expiring.RunID || finished[1].WorkspaceID != bot.ComputerID || !cancelSvc[1] {
		t.Fatalf("expired cancel FinishRun mismatch: finished=%+v cancelSvc=%+v", finished, cancelSvc)
	}

	// 3. Cancel queued durable Bot run -> FinishRun with Bot ComputerID and cancelServices=true.
	queuedRun := startBotTurn(t, f, bot.SessionID, "park for queued cancel")
	if queuedRun.Status != runtime.StatusWaitingUser {
		t.Fatalf("expected waiting_user, got %s", queuedRun.Status)
	}
	// Answer in DB only (status -> queued, Durable=true) without launching worker, then cancel via queue DELETE.
	if _, err := f.server.store.AnswerCheckpoint(context.Background(), f.owner, queuedRun.RunID, queuedRun.WaitingInput.ID, "go"); err != nil {
		t.Fatal(err)
	}
	f.request(t, f.token, http.MethodDelete, "/api/sessions/"+bot.SessionID+"/queue/"+queuedRun.RunID, "", http.StatusNoContent)
	finished, cancelSvc = waitFinishCalls(t, tools, 3)
	if len(finished) != 3 || finished[2].RunID != queuedRun.RunID || finished[2].WorkspaceID != bot.ComputerID || !cancelSvc[2] {
		t.Fatalf("queued durable cancel FinishRun mismatch: finished=%+v cancelSvc=%+v", finished, cancelSvc)
	}
}

func TestBotUncertainPreservedBlocksIdenticalReproposalAndAllowsLaterTurn(t *testing.T) {
	tools := newBotRecoveryTools()
	var imageMu sync.Mutex
	imageRequests := 0

	provider := newScriptedProvider(t, func(messages []map[string]any, _ map[string]json.RawMessage) (string, *fixtureToolCall) {
		outputs := toolOutputsMap(messages)
		lastUser := ""
		for i := len(messages) - 1; i >= 0; i-- {
			if messages[i]["role"] == "user" {
				lastUser, _ = messages[i]["content"].(string)
				break
			}
		}
		if lastUser == "later intentional turn" {
			if _, ok := outputs["later-img"]; !ok {
				return "", &fixtureToolCall{ID: "later-img", Name: "generate_image", Args: map[string]any{"prompt": "draw a cat", "size": "1024x1024"}}
			}
			return "LATER_DONE", nil
		}
		if lastUser == "explicit path lost fetch" {
			if _, ok := outputs["lost-path-fetch"]; !ok {
				return "", &fixtureToolCall{ID: "lost-path-fetch", Name: "web_fetch", Args: map[string]any{"url": "https://example.invalid/a", "path": "saved.txt"}}
			}
			return "FETCH_RECOVERED", nil
		}
		// Repro of FIXTURE_LOST_REPEAT: first call loses response; after verified, model reproposes exact same args under a NEW tool_call_id!
		if _, ok := outputs["img-1"]; !ok {
			return "", &fixtureToolCall{ID: "img-1", Name: "generate_image", Args: map[string]any{"prompt": "draw a cat", "size": "1024x1024"}}
		}
		if _, ok := outputs["img-2-reproposal"]; !ok {
			// Different map key order exercises PostgreSQL semantic JSONB equality.
			return "", &fixtureToolCall{ID: "img-2-reproposal", Name: "generate_image", Args: map[string]any{"size": "1024x1024", "prompt": "draw a cat"}}
		}
		if _, ok := outputs["after-refusal"]; !ok {
			return "", &fixtureToolCall{ID: "after-refusal", Name: "exec", Args: map[string]any{"command": "echo proceeded"}}
		}
		if _, ok := outputs["followup-question"]; !ok {
			return "", &fixtureToolCall{ID: "followup-question", Name: "request_user_input", Args: map[string]any{"question": "Continue with the independent work?"}}
		}
		return "UNCERTAIN_REPEAT_BLOCKED_OK", nil
	}, func(w http.ResponseWriter, r *http.Request) {
		imageMu.Lock()
		imageRequests++
		imageMu.Unlock()
		// Abruptly close socket without HTTP response to simulate lost receipt after remote mutation.
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
				return
			}
		}
		w.WriteHeader(http.StatusInternalServerError)
	})

	tools.onCall = func(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (agent.ToolResult, error) {
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		if name == "web_fetch" {
			return agent.ToolResult{}, errors.New("connection reset after dispatch")
		}
		return agent.ToolResult{Output: `{"status":"completed","exit_code":0,"stdout":"proceeded"}`}, nil
	}

	f, bot, pool := setupBotTestEnv(t, provider.URL, tools, true)
	run1 := startBotTurn(t, f, bot.SessionID, "repeat probe")
	if run1.Status != runtime.StatusWaitingUser || run1.WaitingInput == nil || run1.WaitingInput.Kind != "uncertain" {
		t.Fatalf("expected uncertain wait, got %+v", run1)
	}
	if run1.WaitingInput.Question != "generate_image\n{\"size\":\"1024x1024\"}" {
		t.Fatalf("uncertain question has unexpected display details: %q", run1.WaitingInput.Question)
	}
	imageMu.Lock()
	gotImageReqs := imageRequests
	imageMu.Unlock()
	if gotImageReqs != 1 {
		t.Fatalf("imageRequests = %d, want 1", gotImageReqs)
	}

	// Click verified: run resumes, model reproposes identical generate_image under new ID -> REFUSED, proceeds to exec, completes!
	f.request(t, f.token, http.MethodPost, "/api/runs/"+run1.RunID+"/resume",
		fmt.Sprintf(`{"checkpoint_id":%q,"answer":"verified"}`, run1.WaitingInput.ID), http.StatusAccepted)
	nextWait := waitRunSettle(t, f, run1.RunID)
	if nextWait.WaitingInput == nil || nextWait.WaitingInput.Kind != "question" || nextWait.WaitingInput.ID == run1.WaitingInput.ID {
		t.Fatalf("expected a new checkpoint, got %+v", nextWait.WaitingInput)
	}
	stale := httptest.NewRequest(http.MethodPost, "/api/runs/"+run1.RunID+"/resume", nil)
	stale.SetPathValue("id", run1.RunID)
	stale = stale.WithContext(context.WithValue(stale.Context(), userContextKey{}, User{ID: f.owner}))
	rejected := httptest.NewRecorder()
	f.server.answerBotRun(rejected, stale, run1, run1.WaitingInput.ID, "stop")
	if rejected.Code != http.StatusConflict {
		t.Fatalf("stop from an already answered checkpoint returned %d, want conflict", rejected.Code)
	}
	f.request(t, f.token, http.MethodPost, "/api/runs/"+run1.RunID+"/resume",
		fmt.Sprintf(`{"checkpoint_id":%q,"answer":"continue"}`, nextWait.WaitingInput.ID), http.StatusAccepted)
	finished1 := waitRunSettle(t, f, run1.RunID)
	if finished1.Status != runtime.StatusCompleted {
		t.Fatalf("run1 did not complete after verified: status=%s waiting=%+v err=%s", finished1.Status, finished1.WaitingInput, finished1.Error)
	}
	imageMu.Lock()
	gotImageReqs = imageRequests
	imageMu.Unlock()
	if gotImageReqs != 1 {
		t.Fatalf("identical reproposal mutated remote provider twice: imageRequests = %d, want 1", gotImageReqs)
	}

	// Verify run_effects preserved state='uncertain' with uncertain_ack=true (outcome remains unknown!).
	var state string
	var ack bool
	if err := pool.QueryRow(context.Background(),
		`SELECT state, COALESCE((result->>'uncertain_ack')::boolean, false) FROM run_effects WHERE run_id=$1 AND tool='generate_image'`, run1.RunID).
		Scan(&state, &ack); err != nil {
		t.Fatal(err)
	}
	if state != "uncertain" || !ack {
		t.Fatalf("expected state='uncertain' and uncertain_ack=true, got state=%q ack=%v", state, ack)
	}

	// Intentional new request in a LATER human turn (new run_id) MUST still be allowed!
	run2 := startBotTurn(t, f, bot.SessionID, "later intentional turn")
	if run2.Status != runtime.StatusWaitingUser || run2.WaitingInput.Kind != "uncertain" {
		t.Fatalf("later turn should dispatch fresh generate_image: %+v", run2)
	}
	imageMu.Lock()
	gotImageReqs = imageRequests
	imageMu.Unlock()
	if gotImageReqs != 2 {
		t.Fatalf("later turn imageRequests = %d, want 2", gotImageReqs)
	}
	// Answering "stop" on uncertain cancels the run and cleans up workspace.
	f.request(t, f.token, http.MethodPost, "/api/runs/"+run2.RunID+"/resume",
		fmt.Sprintf(`{"checkpoint_id":%q,"answer":"stop"}`, run2.WaitingInput.ID), http.StatusAccepted)

	// Explicit-path web_fetch losing transport AFTER dispatch MUST still park uncertain (preserve file overwrite safety).
	run3 := startBotTurn(t, f, bot.SessionID, "explicit path lost fetch")
	if run3.Status != runtime.StatusWaitingUser || run3.WaitingInput == nil || run3.WaitingInput.Kind != "uncertain" {
		t.Fatalf("explicit-path web_fetch lost transport must park uncertain, got %+v", run3)
	}
	f.request(t, f.token, http.MethodPost, "/api/runs/"+run3.RunID+"/cancel", `{}`, http.StatusAccepted)

	// Crash after approval ("approve") with a dispatched row MUST NOT auto-verify as "verified"!
	_, _ = pool.Exec(context.Background(),
		`INSERT INTO run_effects(run_id,occurrence,tool,arguments,state) VALUES($1,'round-9/call-9','exec','{"command":"echo x"}'::jsonb,'dispatched')`,
		run1.RunID)
	approvalResume := &agent.ResumeState{RoundID: "round-9", CallID: "call-9", Answer: "approve"}
	fakeRun := f.server.runtime.Restore(runtime.Snapshot{RunID: run1.RunID, SessionID: bot.SessionID, Status: runtime.StatusRunning, Durable: true, Attempt: finished1.Attempt})
	approveScope := agent.RunScope{UserID: f.owner, SessionID: bot.SessionID, RunID: run1.RunID, RoundID: "round-9", OperationID: "call-9", Bot: true, AssistantID: bot.ID, Attempt: finished1.Attempt}
	_, err := f.server.dispatchBotEffect(agent.WithRunScope(context.Background(), approveScope), fakeRun, approvalResume, "exec", json.RawMessage(`{"command":"echo x"}`), &agent.ToolExecution{Irreversible: true}, func(context.Context) (agent.ToolResult, error) {
		t.Fatal("must not re-execute dispatched effect")
		return agent.ToolResult{}, nil
	})
	if err == nil {
		t.Fatal("resume.Answer == 'approve' must NOT auto-verify a dispatched effect")
	}
	assertCanonicalToolPairing(t, pool, bot.SessionID)
}

func TestUncertainQuestionKeepsOnlyBoundedDisplayFields(t *testing.T) {
	fetch := uncertainQuestion("web_fetch", json.RawMessage(`{"url":"https://user:secret@example.invalid/private?key=secret#secret","path":"report.txt"}`))
	if fetch != "web_fetch\n{\"path\":\"report.txt\",\"url\":\"https://example.invalid\"}" {
		t.Fatalf("unexpected fetch details: %q", fetch)
	}
	exec := uncertainQuestion("exec", json.RawMessage(`{"command":"private script","cwd":"/data/files","env":{"TOKEN":"secret"}}`))
	if exec != "exec\n{\"cwd\":\"/data/files\"}" {
		t.Fatalf("unexpected exec details: %q", exec)
	}
	mcp := uncertainQuestion("mcp_fixture_write", json.RawMessage(`{"action":"private payload","credential":"secret"}`))
	if mcp != "mcp_fixture_write" {
		t.Fatalf("arbitrary connector arguments reached the card: %q", mcp)
	}
}

func TestBotExecReceiptRecoveryNeverRespawnsAndDistinguishesFromAck(t *testing.T) {
	tools := newBotRecoveryTools()
	receiptAvailable := true
	tools.onCall = func(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (agent.ToolResult, error) {
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		tools.mu.Lock()
		tools.execCalls++
		n := tools.execCalls
		tools.mu.Unlock()
		if n == 1 || !receiptAvailable {
			// Simulate job started in workspace, then HTTP reply dropped before Go received it.
			return agent.ToolResult{}, errors.New("unexpected EOF reading bridge reply")
		}
		return agent.ToolResult{Output: `{"job_id":"second-job","status":"completed","exit_code":0,"stdout":"SECOND_OK"}`}, nil
	}
	tools.onLookup = func(ctx context.Context, scope agent.RunScope, occurrence string) (agent.ToolResult, bool, error) {
		if !receiptAvailable {
			return agent.ToolResult{}, false, nil
		}
		return agent.ToolResult{Output: `{"job_id":"recovered-job-1","status":"completed","exit_code":0,"stdout":"RECOVERED_FROM_RECEIPT"}`}, true, nil
	}

	provider := newScriptedProvider(t, func(messages []map[string]any, _ map[string]json.RawMessage) (string, *fixtureToolCall) {
		outputs := toolOutputsMap(messages)
		lastUser := ""
		for i := len(messages) - 1; i >= 0; i-- {
			if messages[i]["role"] == "user" {
				lastUser, _ = messages[i]["content"].(string)
				break
			}
		}
		if lastUser == "missing receipt" {
			if _, ok := outputs["lost-no-receipt"]; !ok {
				return "", &fixtureToolCall{ID: "lost-no-receipt", Name: "exec", Args: map[string]any{"command": "echo mystery"}}
			}
			return "DONE", nil
		}
		if _, ok := outputs["exec-1"]; !ok {
			return "", &fixtureToolCall{ID: "exec-1", Name: "exec", Args: map[string]any{"command": "echo same"}}
		}
		// Because exec-1 was confirmed via REAL receipt (state='confirmed'), a deliberate second exec with same command in the same run IS allowed!
		if _, ok := outputs["exec-2"]; !ok {
			return "", &fixtureToolCall{ID: "exec-2", Name: "exec", Args: map[string]any{"command": "echo same"}}
		}
		if strings.Contains(outputs["exec-1"], "RECOVERED_FROM_RECEIPT") && strings.Contains(outputs["exec-2"], "SECOND_OK") {
			return "RECEIPT_RECOVERY_OK", nil
		}
		return "UNEXPECTED", nil
	}, nil)

	f, bot, pool := setupBotTestEnv(t, provider.URL, tools, false)
	// Case A: receipt recovered -> never respawns exec-1, state='confirmed', exec-2 allowed.
	snap := startBotTurn(t, f, bot.SessionID, "recover exec receipt")
	if snap.Status != runtime.StatusCompleted {
		t.Fatalf("expected completed via receipt recovery, got status=%s waiting=%+v err=%s", snap.Status, snap.WaitingInput, snap.Error)
	}
	if tools.execCalls != 2 { // 1 for exec-1 (recovered, not respawned) + 1 for exec-2
		t.Fatalf("execCalls = %d, want 2", tools.execCalls)
	}
	var state string
	if err := pool.QueryRow(context.Background(),
		`SELECT state FROM run_effects WHERE run_id=$1 AND occurrence='round-1/exec-1'`, snap.RunID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "confirmed" {
		t.Fatalf("recovered exec receipt state = %q, want confirmed", state)
	}

	// Case B: receipt NOT found -> fail closed to uncertain without respawning!
	receiptAvailable = false
	beforeCalls := tools.execCalls
	lost := startBotTurn(t, f, bot.SessionID, "missing receipt")
	if lost.Status != runtime.StatusWaitingUser || lost.WaitingInput == nil || lost.WaitingInput.Kind != "uncertain" {
		t.Fatalf("missing receipt must fail closed to uncertain, got %+v", lost)
	}
	if tools.execCalls != beforeCalls+1 {
		t.Fatalf("missing receipt respawned command: calls=%d want %d", tools.execCalls, beforeCalls+1)
	}
	f.request(t, f.token, http.MethodPost, "/api/runs/"+lost.RunID+"/cancel", `{}`, http.StatusAccepted)
	assertCanonicalToolPairing(t, pool, bot.SessionID)
}

func TestBotRetryCancellationMismatchGuardAndPeerDelivery(t *testing.T) {
	// 1. callWithBoundedRetry respects cancellation immediately and skips deterministic errors.
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	attempts := 0
	_, err := callWithBoundedRetry(cancelled, func(ctx context.Context) (agent.ToolResult, error) {
		attempts++
		return agent.ToolResult{}, errors.New("transient")
	})
	if err == nil || attempts != 1 {
		t.Fatalf("cancelled retry ran %d attempts, want 1", attempts)
	}
	for _, deterministic := range []error{
		errors.New("permanent tool error"),
		agent.MarkToolNotExecuted(errors.New("bad args")),
		agent.MarkToolFailed(errors.New("404")),
		agent.MarkDispatchFatal(errors.New("db down")),
	} {
		attempts = 0
		_, _ = callWithBoundedRetry(context.Background(), func(ctx context.Context) (agent.ToolResult, error) {
			attempts++
			return agent.ToolResult{}, deterministic
		})
		if attempts != 1 {
			t.Fatalf("deterministic error %v retried (%d attempts)", deterministic, attempts)
		}
	}

	// 2. Mismatched stored occurrence in run_effects refuses replay fail-closed.
	tools := newBotRecoveryTools()
	peerDone := make(chan string, 1)
	provider := newScriptedProvider(t, func(messages []map[string]any, _ map[string]json.RawMessage) (string, *fixtureToolCall) {
		outputs := toolOutputsMap(messages)
		sys := ""
		for _, m := range messages {
			if m["role"] == "system" {
				sys, _ = m["content"].(string)
				break
			}
		}
		if strings.Contains(sys, "Peer Receiver") {
			peerDone <- "replied"
			return "PEER_ACK", nil
		}
		if _, ok := outputs["send-peer"]; !ok {
			var botID string
			for _, m := range messages {
				if m["role"] == "user" {
					if text, _ := m["content"].(string); strings.HasPrefix(text, "send to ") {
						botID = strings.TrimPrefix(text, "send to ")
					}
				}
			}
			return "", &fixtureToolCall{ID: "send-peer", Name: "bot_message_send", Args: map[string]any{"bot_id": botID, "message": "hello peer"}}
		}
		return "SENT_TO_PEER", nil
	}, nil)

	f, sender, pool := setupBotTestEnv(t, provider.URL, tools, false)
	receiver, err := f.server.store.SaveBot(context.Background(), f.owner, storage.Assistant{Name: "Peer Receiver", Description: "Receives peer messages"}, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	// Peer delivery still succeeds cleanly without false uncertain parks.
	snap := startBotTurn(t, f, sender.SessionID, "send to "+receiver.ID)
	if snap.Status != runtime.StatusCompleted {
		t.Fatalf("peer sender run failed: %+v", snap)
	}
	select {
	case <-peerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("peer receiver did not execute")
	}

	// Verify !previous.Matches in run_effects refuses replay fail-closed.
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO run_effects(run_id,occurrence,tool,arguments,state) VALUES($1,'round-7/call-7','exec','{"command":"echo original"}'::jsonb,'confirmed')`,
		snap.RunID); err != nil {
		t.Fatal(err)
	}
	mismatchScope := agent.RunScope{UserID: f.owner, SessionID: sender.SessionID, RunID: snap.RunID, RoundID: "round-7", OperationID: "call-7", Bot: true, AssistantID: sender.ID}
	_, err = f.server.dispatchBotEffect(agent.WithRunScope(context.Background(), mismatchScope), nil, nil, "exec", json.RawMessage(`{"command":"echo different"}`), &agent.ToolExecution{Irreversible: true}, func(context.Context) (agent.ToolResult, error) {
		t.Fatal("mismatched occurrence must not execute")
		return agent.ToolResult{}, nil
	})
	if !errors.Is(err, agent.ErrToolNotExecuted) {
		t.Fatalf("expected ErrToolNotExecuted on mismatch, got %v", err)
	}

	// Verify Bot builtinDefinitions exclude files_copy and advertise desktop-only on read_artifact/publish_file while ordinary Session keeps compute.
	pt := f.server.tools.(*personalTools)
	botDefs := pt.builtinDefinitions(agent.WithRunScope(context.Background(), agent.RunScope{UserID: f.owner, SessionID: sender.SessionID, Bot: true}))
	for _, def := range botDefs {
		if def.Name == "files_copy" {
			t.Fatal("Bot builtinDefinitions included files_copy")
		}
		if (def.Name == "read_artifact" || def.Name == "publish_file") && strings.Contains(string(def.Parameters), `"compute"`) {
			t.Fatalf("Bot %s advertised compute: %s", def.Name, def.Parameters)
		}
	}
	sessionDefs := pt.builtinDefinitions(agent.WithRunScope(context.Background(), agent.RunScope{UserID: f.owner, SessionID: f.session.ID, Bot: false}))
	var names []string
	for _, def := range sessionDefs {
		names = append(names, def.Name)
	}
	if !slices.Contains(names, "files_copy") {
		t.Fatal("ordinary Session builtinDefinitions lost files_copy")
	}
}
