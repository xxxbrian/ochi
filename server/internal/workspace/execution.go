package workspace

import (
	"context"
	"encoding/json"
	"errors"

	"ochi/server/internal/agent"
)

func ordinaryTool(name string) bool {
	switch name {
	case "exec", "job", "files_list", "files_read", "files_write", "web_fetch":
		return true
	}
	return false
}

var botToolDescriptions = map[string]string{
	"exec":        "Start an owned shell/Python/Node task on this Bot's dedicated persistent Computer (environment=desktop). Returns completed output or a running job_id after a short wait; use job with the returned log offsets to follow or cancel it. Task jobs end when the run finishes terminally, and background child processes are cleaned up. Choose kind=service explicitly for a foreground server that should survive successful run completion (finite deadline still applies). Working files are not published automatically.",
	"job":         "Observe, wait briefly for, or cancel a previously started job on this Bot's dedicated persistent Computer. Jobs remain addressable in later turns. Send returned stdout_offset/stderr_offset to read only new log bytes. This tool never starts a process.",
	"files_list":  "List files on this Bot's dedicated persistent Computer, including MIME type, sizes and modification times. Relative paths use the working directory.",
	"files_read":  "Read a bounded preview of UTF-8 text, images, textual PDFs or basic Office document text on this Bot's dedicated persistent Computer. Text defaults to 24,000 characters and is capped at 64,000 characters; plain text samples at most 256 KiB. Images return a preview up to 1280 pixels and 8 MiB. For larger documents, precise tables/layout or scientific analysis use Python via exec. Relative paths use the working directory; use explicit absolute paths for staged uploads or read_artifact outputs.",
	"files_write": "Write UTF-8 text or source code on this Bot's dedicated persistent Computer, creating parent directories. Paths can be relative or absolute inside the working directory. Use exec for binary/generated outputs. Writing a file does not publish it; use publish_file separately only for requested final files.",
	"web_fetch":   "Fetch a public HTTP(S) URL without a browser, streaming the complete response to a file on this Bot's dedicated persistent Computer subject to the configured single-file transfer limit. Returns the saved file and a bounded HTML/plain text/JSON preview: at most 256 KiB of source is sampled, with 24,000 characters by default and a maximum of 64,000, plus bounded links. Include path to choose the saved file location. For search use web_search when available; for signed-in or interactive pages use browser tools.",
}

func botDefinitions(definitions []agent.ToolDefinition) []agent.ToolDefinition {
	out := make([]agent.ToolDefinition, len(definitions))
	for i, d := range definitions {
		if !ordinaryTool(d.Name) {
			out[i] = d
			continue
		}
		if desc, ok := botToolDescriptions[d.Name]; ok {
			d.Description = desc
		}
		var schema map[string]any
		if json.Unmarshal(d.Parameters, &schema) == nil && schema != nil {
			if props, ok := schema["properties"].(map[string]any); ok {
				if _, hasEnv := props["environment"]; hasEnv {
					props["environment"] = map[string]any{
						"type":        "string",
						"enum":        []string{"desktop"},
						"default":     "desktop",
						"description": "Execution and filesystem environment on this Bot's dedicated persistent Computer (desktop).",
					}
					if encoded, err := json.Marshal(schema); err == nil {
						d.Parameters = encoded
					}
				}
			}
		}
		out[i] = d
	}
	return out
}

// The API resolves permissions and prepares files before dispatch. The bridge
// repeats the target check so a caller cannot silently run in the other volume.
func executionContext(ctx context.Context, name string, args json.RawMessage) (context.Context, error) {
	if !ordinaryTool(name) {
		return ctx, nil
	}
	var input struct {
		Environment string `json:"environment"`
	}
	if err := json.Unmarshal(args, &input); err != nil {
		return ctx, agent.MarkToolNotExecuted(err)
	}
	scope, ok := agent.ScopeFromContext(ctx)
	if !ok || scope.SessionID == "" {
		return ctx, agent.MarkToolNotExecuted(errors.New("execution requires a conversation scope"))
	}
	environment := input.Environment
	if environment == "" {
		environment = "compute"
		if scope.Bot {
			environment = "desktop"
		}
	}
	if scope.Bot && environment != "desktop" {
		return ctx, agent.MarkToolNotExecuted(errors.New(`this Bot uses its dedicated Computer (environment=desktop) and has no separate compute environment; omit environment or pass environment="desktop"`))
	}
	if environment != "compute" && environment != "desktop" {
		return ctx, agent.MarkToolNotExecuted(errors.New("execution environment must be compute or desktop"))
	}
	if scope.ExecutionEnvironment != "" && scope.ExecutionEnvironment != environment {
		return ctx, agent.MarkToolNotExecuted(errors.New("execution environment does not match the prepared scope"))
	}
	if environment == "desktop" && scope.ComputeOnly {
		return ctx, agent.MarkToolNotExecuted(errors.New("desktop execution requires computer permission"))
	}
	scope.ExecutionEnvironment = environment
	scope.ComputeOnly = environment == "compute"
	return agent.WithRunScope(ctx, scope), nil
}
