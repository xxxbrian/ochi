package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	"ochi/server/internal/agent"
)

func TestBotDefinitionsAdvertiseOnlyDesktopEnvironment(t *testing.T) {
	d := &Docker{}
	defs, err := d.Definitions(context.Background(), "user-1")
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]agent.ToolDefinition{}
	for _, def := range defs {
		byName[def.Name] = def
	}
	for _, name := range []string{"exec", "job", "files_list", "files_read", "files_write", "web_fetch"} {
		def, ok := byName[name]
		if !ok {
			t.Fatalf("session missing %s", name)
		}
		envProp := schemaEnvironment(t, def.Parameters)
		if !slices.Contains(envProp.Enum, "compute") || !slices.Contains(envProp.Enum, "desktop") || envProp.Default != "compute" {
			t.Fatalf("ordinary session %s environment = %+v", name, envProp)
		}
	}

	botCtx := agent.WithRunScope(context.Background(), agent.RunScope{
		UserID: "user-1", SessionID: "sess-1", Bot: true, WorkspaceID: "bot:b1",
	})
	botDefs, err := d.Definitions(botCtx, "user-1")
	if err != nil {
		t.Fatal(err)
	}
	botByName := map[string]agent.ToolDefinition{}
	for _, def := range botDefs {
		botByName[def.Name] = def
	}
	for _, name := range []string{"exec", "job", "files_list", "files_read", "files_write", "web_fetch"} {
		def, ok := botByName[name]
		if !ok {
			t.Fatalf("bot missing %s", name)
		}
		envProp := schemaEnvironment(t, def.Parameters)
		if slices.Contains(envProp.Enum, "compute") || !slices.Equal(envProp.Enum, []string{"desktop"}) || envProp.Default != "desktop" {
			t.Fatalf("bot %s environment = %+v, want desktop-only", name, envProp)
		}
	}
}

func schemaEnvironment(t *testing.T, raw json.RawMessage) struct {
	Enum        []string `json:"enum"`
	Default     string   `json:"default"`
	Description string   `json:"description"`
} {
	t.Helper()
	var schema struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	var envProp struct {
		Enum        []string `json:"enum"`
		Default     string   `json:"default"`
		Description string   `json:"description"`
	}
	if err := json.Unmarshal(schema.Properties["environment"], &envProp); err != nil {
		t.Fatal(err)
	}
	return envProp
}

func TestExecutionContextBotRejectsComputeBeforeDispatch(t *testing.T) {
	botScope := agent.RunScope{UserID: "u1", SessionID: "s1", RunID: "r1", Bot: true, WorkspaceID: "bot:b1"}
	ctx := agent.WithRunScope(context.Background(), botScope)
	_, err := executionContext(ctx, "exec", json.RawMessage(`{"command":"echo hi","environment":"compute"}`))
	if !errors.Is(err, agent.ErrToolNotExecuted) {
		t.Fatalf("expected ErrToolNotExecuted, got %v", err)
	}
	if !strings.Contains(err.Error(), "desktop") {
		t.Fatalf("expected actionable desktop guidance, got %v", err)
	}
	resolved, err := executionContext(ctx, "exec", json.RawMessage(`{"command":"echo hi"}`))
	if err != nil {
		t.Fatalf("bot omitted env should default to desktop: %v", err)
	}
	scope, _ := agent.ScopeFromContext(resolved)
	if scope.ExecutionEnvironment != "desktop" || scope.ComputeOnly {
		t.Fatalf("resolved bot scope = %+v", scope)
	}
}

func TestDockerCallClassifiesBridgeErrorsAndMarksDispatchBoundary(t *testing.T) {
	mode := "not_executed"
	d := NewDocker(Config{})
	d.engine.Transport = catalogRoundTripper(func(r *http.Request) (*http.Response, error) {
		return workspaceResponse(http.StatusOK, fixtureContainer(`{"State":{"Running":true}}`)), nil
	})
	d.bridge.Transport = catalogRoundTripper(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/health":
			return workspaceResponse(http.StatusOK, fixtureHealth("workspace")), nil
		case "/jobs/by-occurrence":
			if mode == "lookup_404" {
				return workspaceResponse(http.StatusNotFound, `{"ok":false,"error":"not found"}`), nil
			}
			if mode == "lookup_wrong_env" {
				return workspaceResponse(http.StatusOK, `{"ok":true,"result":{"found":true,"job":{"job_id":"abc","environment":"compute","status":"completed"}}}`), nil
			}
			return workspaceResponse(http.StatusOK, `{"ok":true,"result":{"found":true,"job":{"job_id":"abc","environment":"desktop","status":"completed","stdout":"ok"}}}`), nil
		case "/tools/exec":
			switch mode {
			case "not_executed":
				return workspaceResponse(http.StatusOK, `{"ok":false,"not_executed":true,"error":"command is required"}`), nil
			case "terminal":
				return workspaceResponse(http.StatusOK, `{"ok":false,"terminal":true,"error":"terminal tool error"}`), nil
			case "uncertain":
				return workspaceResponse(http.StatusOK, `{"ok":false,"uncertain":true,"error":"post-spawn persist failed"}`), nil
			case "untagged":
				return workspaceResponse(http.StatusOK, `{"ok":false,"error":"missing outcome evidence"}`), nil
			}
		case "/tools/web_fetch":
			return workspaceResponse(http.StatusOK, `{"ok":false,"terminal":true,"error":"HTTP 404"}`), nil
		}
		return workspaceResponse(http.StatusNotFound, `{"ok":false,"error":"unexpected route"}`), nil
	})
	baseScope := agent.RunScope{
		UserID: "u1", SessionID: "s1", RunID: "r1", RoundID: "round-1", OperationID: "call-1",
		Occurrence: "round-1/call-1", Bot: true, WorkspaceID: "bot:b1", ExecutionEnvironment: "desktop",
	}

	// Pre-dispatch refusal (compute env on Bot) never triggers MarkToolDispatched.
	dispatched := false
	ctx, guard := agent.WithDispatchGuard(agent.WithRunScope(context.Background(), baseScope), func() error {
		dispatched = true
		return nil
	})
	_, err := d.Call(ctx, "u1", "exec", json.RawMessage(`{"command":"echo hi","environment":"compute"}`))
	if !errors.Is(err, agent.ErrToolNotExecuted) || dispatched || guard.Dispatched() {
		t.Fatalf("pre-dispatch refusal must not dispatch: err=%v dispatched=%v", err, dispatched)
	}

	cases := []struct {
		mode            string
		tool            string
		args            string
		wantNotExecuted bool
		wantFailed      bool
	}{
		{"not_executed", "exec", `{"command":"echo hi","environment":"desktop"}`, true, false},
		{"terminal", "exec", `{"command":"echo hi","environment":"desktop"}`, false, true},
		{"uncertain", "exec", `{"command":"echo hi","environment":"desktop"}`, false, false},
		{"untagged", "exec", `{"command":"echo hi","environment":"desktop"}`, false, false},
		{"terminal", "web_fetch", `{"url":"https://example.invalid","path":"out.txt","environment":"desktop"}`, false, true},
	}
	for _, tc := range cases {
		mode = tc.mode
		callDispatched := 0
		callCtx, callGuard := agent.WithDispatchGuard(agent.WithRunScope(context.Background(), baseScope), func() error {
			callDispatched++
			return nil
		})
		_, err := d.Call(callCtx, "u1", tc.tool, json.RawMessage(tc.args))
		if err == nil {
			t.Fatalf("%s/%s: expected error", tc.mode, tc.tool)
		}
		if callDispatched != 1 || !callGuard.Dispatched() {
			t.Fatalf("%s/%s: expected dispatch guard to fire once, got %d", tc.mode, tc.tool, callDispatched)
		}
		if errors.Is(err, agent.ErrToolNotExecuted) != tc.wantNotExecuted {
			t.Fatalf("%s/%s: ErrToolNotExecuted=%v want %v (err=%v)", tc.mode, tc.tool, errors.Is(err, agent.ErrToolNotExecuted), tc.wantNotExecuted, err)
		}
		if errors.Is(err, agent.ErrToolFailed) != tc.wantFailed {
			t.Fatalf("%s/%s: ErrToolFailed=%v want %v (err=%v)", tc.mode, tc.tool, errors.Is(err, agent.ErrToolFailed), tc.wantFailed, err)
		}
	}

	mode = "lookup_ok"
	res, found, err := d.LookupJobByOccurrence(context.Background(), baseScope, "round-1/call-1")
	if err != nil || !found || !strings.Contains(res.Output, `"job_id":"abc"`) {
		t.Fatalf("lookup ok failed: res=%+v found=%v err=%v", res, found, err)
	}
	mode = "lookup_wrong_env"
	_, found, err = d.LookupJobByOccurrence(context.Background(), baseScope, "round-1/call-1")
	if err != nil || found {
		t.Fatalf("lookup wrong env must not match: found=%v err=%v", found, err)
	}
	mode = "lookup_404"
	_, found, err = d.LookupJobByOccurrence(context.Background(), baseScope, "round-1/call-1")
	if err == nil || found {
		t.Fatalf("unexpected receipt endpoint response: found=%v err=%v", found, err)
	}
}
