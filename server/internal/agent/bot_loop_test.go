package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBotPromptAndAvailableToolsExcludeComputeAndPermissionTool(t *testing.T) {
	runner := &OpenAI{config: Config{Model: "fixture-bot", SupportsTools: true, Tools: staticTools([]ToolDefinition{
		{Name: "exec", Description: "run", Parameters: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`)},
	})}}

	ask := func(context.Context, WaitingInput) (string, error) { return "", nil }
	botReq := Request{
		UserID:  "u1",
		Scope:   RunScope{UserID: "u1", SessionID: "s1", RunID: "r1", Bot: true, WorkspaceID: "bot:b1"},
		AskUser: ask,
	}
	botTools, err := runner.availableTools(context.Background(), botReq)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range botTools {
		if tool.Function.Name == "request_computer_permission" {
			t.Fatal("Bot must not advertise request_computer_permission")
		}
	}
	botMsgs, err := runner.runMessages(context.Background(), botReq, []wireMessage{{Role: "system", Content: runner.stablePrompt(botReq)}})
	if err != nil {
		t.Fatal(err)
	}
	botAll := joinMessageText(botMsgs)
	if strings.Contains(botAll, "environment=compute") || strings.Contains(botAll, "files_copy") {
		t.Fatalf("Bot prompt must not instruct environment=compute or files_copy: %s", botAll)
	}
	if !strings.Contains(botAll, "Bot 专属持久电脑") || !strings.Contains(botAll, "environment=desktop") {
		t.Fatalf("Bot prompt missing dedicated persistent Computer policy: %s", botAll)
	}

	sessionReq := Request{
		UserID:  "u1",
		Scope:   RunScope{UserID: "u1", SessionID: "s1", RunID: "r1", Bot: false, ComputeOnly: false},
		AskUser: ask,
	}
	sessionMsgs, err := runner.runMessages(context.Background(), sessionReq, []wireMessage{{Role: "system", Content: runner.stablePrompt(sessionReq)}})
	if err != nil {
		t.Fatal(err)
	}
	sessionAll := joinMessageText(sessionMsgs)
	if !strings.Contains(sessionAll, "environment=compute") || !strings.Contains(sessionAll, "files_copy") {
		t.Fatalf("ordinary Session prompt lost compute/files_copy policy: %s", sessionAll)
	}
	computeOnlyReq := sessionReq
	computeOnlyReq.Scope.ComputeOnly = true
	computeOnlyTools, err := runner.availableTools(context.Background(), computeOnlyReq)
	if err != nil {
		t.Fatal(err)
	}
	foundPerm := false
	for _, tool := range computeOnlyTools {
		if tool.Function.Name == "request_computer_permission" {
			foundPerm = true
		}
	}
	if !foundPerm {
		t.Fatal("ordinary Session without computer permission must retain request_computer_permission")
	}
}

func joinMessageText(msgs []wireMessage) string {
	var b strings.Builder
	for _, m := range msgs {
		if s, ok := m.Content.(string); ok {
			b.WriteString(s)
			b.WriteByte('\n')
		}
	}
	return b.String()
}

func TestLoopDetectorStopsRepeatedNotExecutedFailuresAndDispatchFatalAborts(t *testing.T) {
	calls := 0
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Tools []any `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		calls++
		w.Header().Set("Content-Type", "text/event-stream")
		if len(payload.Tools) > 0 && calls <= 4 {
			_, _ = w.Write([]byte(`data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"c` + string(rune('0'+calls)) + `","type":"function","function":{"name":"exec","arguments":"{\"command\":\"echo hi\"}"}}]},"finish_reason":null}]}` + "\n\n"))
			_, _ = w.Write([]byte(`data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}` + "\n\ndata: [DONE]\n\n"))
			return
		}
		_, _ = w.Write([]byte(`data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"stopped after loop cutoff"},"finish_reason":null}]}` + "\n\n"))
		_, _ = w.Write([]byte(`data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}` + "\n\ndata: [DONE]\n\n"))
	}))
	defer model.Close()

	tools := staticTools([]ToolDefinition{{
		Name:       "exec",
		Parameters: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"],"additionalProperties":false}`),
		Execution:  &ToolExecution{},
	}})
	runner := &OpenAI{config: Config{BaseURL: model.URL, APIKey: "k", Model: "m", SupportsTools: true, Tools: tools, MaxToolRounds: 10}, client: model.Client()}

	// Repeated failed NotExecuted refusals must hit loopDetector (3 repeats) and force finish.
	dispatches := 0
	var finalText strings.Builder
	err := runner.Generate(context.Background(), Request{
		UserID: "u1", SessionID: "s1", RunID: "r1",
		Scope:    RunScope{UserID: "u1", SessionID: "s1", RunID: "r1", Bot: true},
		Messages: []Message{{Role: "user", Content: "try"}},
		Dispatch: func(ctx context.Context, name string, args json.RawMessage, exec *ToolExecution, call func(context.Context) (ToolResult, error)) (ToolResult, error) {
			dispatches++
			return ToolResult{NotExecuted: true}, MarkToolNotExecuted(errors.New("refused before dispatch"))
		},
	}, func(u Update) error {
		finalText.WriteString(u.Text)
		return nil
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if dispatches != 3 {
		t.Fatalf("dispatches = %d, want loop cutoff at 3", dispatches)
	}

	// ErrDispatchFatal must abort Generate immediately without continuing rounds.
	calls = 0
	fatalErr := MarkDispatchFatal(errors.New("effect persistence failed"))
	err = runner.Generate(context.Background(), Request{
		UserID: "u1", SessionID: "s1", RunID: "r2",
		Scope:    RunScope{UserID: "u1", SessionID: "s1", RunID: "r2", Bot: true},
		Messages: []Message{{Role: "user", Content: "try"}},
		Dispatch: func(ctx context.Context, name string, args json.RawMessage, exec *ToolExecution, call func(context.Context) (ToolResult, error)) (ToolResult, error) {
			return ToolResult{}, fatalErr
		},
	}, func(Update) error { return nil })
	if !errors.Is(err, ErrDispatchFatal) {
		t.Fatalf("expected ErrDispatchFatal, got %v", err)
	}
	if calls != 1 {
		t.Fatalf("expected immediate abort after 1 model round, got %d", calls)
	}
}

type staticTools []ToolDefinition

func (s staticTools) Definitions(context.Context, string) ([]ToolDefinition, error) { return s, nil }
func (s staticTools) Call(context.Context, string, string, json.RawMessage) (ToolResult, error) {
	return ToolResult{Output: `{"ok":true}`}, nil
}
