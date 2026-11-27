package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/png"
	"reflect"
	"strings"
	"testing"
	"time"
)

func fastDemo() DemoGenerator {
	return DemoGenerator{pause: func(context.Context, time.Duration) error { return nil }}
}

func demoRequest(name string) Request {
	return Request{Messages: []Message{
		{Role: "user", Content: "/demo fail"},
		{Role: "user", Content: "/demo " + name},
		{Role: "assistant", Content: "/demo fail"},
	}}
}

func recordDemo(demo DemoGenerator, request Request) ([]Update, error) {
	var updates []Update
	err := demo.Generate(context.Background(), request, func(update Update) error {
		updates = append(updates, update)
		return nil
	})
	return updates, err
}

func demoTranscript(t *testing.T, updates []Update) ([]string, string) {
	t.Helper()
	var events []string
	var reply strings.Builder
	for _, update := range updates {
		switch {
		case update.Reasoning != nil:
			state := "reasoning:streaming"
			if update.Reasoning.Done {
				state = "reasoning:completed"
			}
			events = append(events, state)
		case update.Step != nil:
			step := update.Step
			events = append(events, step.Name+":"+step.Status)
			if step.ID == "" || !json.Valid(step.Arguments) {
				t.Fatalf("incomplete tool update: %+v", step)
			}
			if step.Status == "completed" && (step.Outcome != "success" || step.Output == "" || step.DurationMS < 0) {
				t.Fatalf("incomplete tool result: %+v", step)
			}
		case update.Text != "":
			label := update.TextID + ":" + update.TextKind
			if len(events) == 0 || events[len(events)-1] != label {
				events = append(events, label)
			}
			if update.TextKind == "pending" {
				reply.WriteString(update.Text)
			}
		case update.RoundEnd != nil:
			if update.RoundEnd.ID != demoRound || !update.RoundEnd.Final {
				t.Fatalf("wrong terminal round: %+v", update.RoundEnd)
			}
			events = append(events, "end")
		default:
			t.Fatalf("unexpected demo update: %+v", update)
		}
	}
	return events, reply.String()
}

func TestDemoToolsAndFailure(t *testing.T) {
	demo := fastDemo()
	now := time.Now().UTC()
	demo.Publish = func(_ context.Context, _ RunScope, name, mediaType string, data []byte) (Attachment, error) {
		return Attachment{ID: "sample-id", Name: name, Path: "/data/published/demo/" + name, MIMEType: mediaType, Size: int64(len(data)), URL: "/api/files/sample/content", CreatedAt: &now, Version: 1}, nil
	}
	updates, err := recordDemo(demo, demoRequest("tools"))
	if err != nil {
		t.Fatal(err)
	}
	shape, reply := demoTranscript(t, updates)
	want := []string{
		"reasoning:streaming", "reasoning:completed", "exec:running", "exec:completed",
		"files_read:running", "files_read:completed", "web_search:running", "web_search:completed",
		"web_fetch:running", "web_fetch:completed", "demo-progress:progress", "files_write:running",
		"files_write:completed", "generate_image:running", "generate_image:completed",
		"publish_file:running", "publish_file:completed", "demo-text:pending", "end",
	}
	if !reflect.DeepEqual(shape, want) || reply != demoReport || updates[0].Reasoning.ID != updates[1].Reasoning.ID {
		t.Fatalf("tool demo events = %v, reply bytes = %d", shape, len(reply))
	}
	for index := 2; index < 10; index += 2 {
		running, completed := updates[index].Step, updates[index+1].Step
		if running.ID != completed.ID || running.Output != "" {
			t.Fatalf("tool occurrence changed between updates: %+v → %+v", running, completed)
		}
	}
	var search struct{ Results []struct{ Title, URL string } }
	if err := json.Unmarshal([]byte(updates[7].Step.Output), &search); err != nil || len(search.Results) != 2 || search.Results[0].URL == "" {
		t.Fatalf("search output cannot render: %+v, %v", search, err)
	}
	// Verify generate_image and publish_file match ToolBodies.tsx wire contracts.
	var generatedStep, publishedStep *Step
	for _, update := range updates {
		if update.Step != nil && update.Step.Status == "completed" {
			if update.Step.Name == "generate_image" {
				generatedStep = update.Step
			}
			if update.Step.Name == "publish_file" {
				publishedStep = update.Step
			}
		}
	}
	var genPayload struct {
		Delivered bool       `json:"delivered"`
		URL       string     `json:"url"`
		Artifact  Attachment `json:"artifact"`
	}
	if generatedStep == nil || json.Unmarshal([]byte(generatedStep.Output), &genPayload) != nil || !genPayload.Delivered || genPayload.Artifact.MIMEType != "image/png" || genPayload.Artifact.URL == "" || genPayload.Artifact.CreatedAt == nil {
		t.Fatalf("generate_image output mismatches ToolBodies contract: %+v", generatedStep)
	}
	var pubPayload Attachment
	if publishedStep == nil || json.Unmarshal([]byte(publishedStep.Output), &pubPayload) != nil || pubPayload.MIMEType != "text/markdown" || pubPayload.URL == "" || pubPayload.CreatedAt == nil {
		t.Fatalf("publish_file output mismatches ToolBodies direct Artifact contract: %+v", publishedStep)
	}

	updates, err = recordDemo(demo, demoRequest("fail"))
	var modelErr *ModelError
	if !errors.As(err, &modelErr) || modelErr.Class != "unavailable" || modelErr.StatusCode != 503 {
		t.Fatalf("failure returned %v", err)
	}
	shape, _ = demoTranscript(t, updates)
	if !reflect.DeepEqual(shape, want[2:6]) {
		t.Fatalf("failure events = %v", shape)
	}
}

func TestDemoWaitingInputs(t *testing.T) {
	for _, test := range []struct {
		scenario, tool, kind, answer, output string
		options                              []string
	}{
		{"permission", "request_computer_permission", "computer_permission", "allow_once", permissionResult("allow_once"), []string{"allow_once", "allow_session", "deny"}},
		{"permission", "request_computer_permission", "computer_permission", "deny", permissionResult("deny"), []string{"allow_once", "allow_session", "deny"}},
		{"ask", "request_user_input", "question", "Free text 示例", "Free text 示例", []string{"Summary", "Detailed"}},
	} {
		t.Run(test.answer, func(t *testing.T) {
			var updates []Update
			request := demoRequest(test.scenario)
			request.AskUser = func(_ context.Context, input WaitingInput) (string, error) {
				if len(updates) != 1 || updates[0].Step == nil || updates[0].Step.Status != "running" {
					t.Fatalf("wait started outside the running tool: %+v", updates)
				}
				if input.Kind != test.kind || input.Question == "" || !reflect.DeepEqual(input.Options, test.options) {
					t.Fatalf("wrong waiting payload: %+v", input)
				}
				return test.answer, nil
			}
			if err := fastDemo().Generate(context.Background(), request, func(update Update) error {
				updates = append(updates, update)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			shape, _ := demoTranscript(t, updates)
			want := []string{test.tool + ":running", test.tool + ":completed", "demo-text:pending", "end"}
			if !reflect.DeepEqual(shape, want) || updates[1].Step.Output != test.output {
				t.Fatalf("resume events = %v, output = %q", shape, updates[1].Step.Output)
			}
		})
	}
}

func TestDemoTextScenariosAndCancellation(t *testing.T) {
	for _, name := range []string{"long", "slow", "unknown"} {
		t.Run(name, func(t *testing.T) {
			updates, err := recordDemo(fastDemo(), demoRequest(name))
			if err != nil {
				t.Fatal(err)
			}
			shape, reply := demoTranscript(t, updates)
			if !reflect.DeepEqual(shape, []string{"demo-text:pending", "end"}) {
				t.Fatalf("text demo events = %v", shape)
			}
			switch name {
			case "long":
				if len(reply) < 20*1024 || strings.Count(reply, "| Label | Value |") < 2 || strings.Count(reply, "```js") < 2 || strings.Count(reply, "$\\bar{x}") < 2 {
					t.Fatalf("long Markdown fixture has %d bytes or missing repeated structures", len(reply))
				}
			case "slow":
				if len(updates) != 61 || !strings.Contains(reply, "60 of 60") {
					t.Fatalf("slow demo produced %d updates", len(updates))
				}
			case "unknown":
				if !strings.Contains(reply, "你刚才说：/demo fail") {
					t.Fatalf("default demo changed: %q", reply)
				}
			}
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	updates := 0
	err := fastDemo().Generate(ctx, demoRequest("slow"), func(update Update) error {
		updates++
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) || updates != 1 {
		t.Fatalf("cancel returned %v after %d updates", err, updates)
	}
}

func TestDemoImageAndDocumentArtifacts(t *testing.T) {
	demo := fastDemo()
	var mediaTypes []string
	ratios := map[float64]bool{}
	now := time.Now().UTC()
	demo.Publish = func(_ context.Context, scope RunScope, name, mediaType string, data []byte) (Attachment, error) {
		if scope.RunID != "fixture-run" || len(data) == 0 {
			t.Fatalf("artifact lost scope or content: %s, %+v", name, scope)
		}
		mediaTypes = append(mediaTypes, mediaType)
		if mediaType == "image/png" {
			pngConfig, err := png.DecodeConfig(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			ratios[float64(pngConfig.Width)/float64(pngConfig.Height)] = true
		}
		return Attachment{ID: "art-" + name, Name: name, MIMEType: mediaType, URL: "/api/files/" + name + "/content", CreatedAt: &now, Version: 1}, nil
	}
	request := demoRequest("images")
	request.Scope.RunID = "fixture-run"
	updates, err := recordDemo(demo, request)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"image/png", "image/png", "image/png", "image/png", "text/csv", "text/markdown", "text/html"}
	if !reflect.DeepEqual(mediaTypes, want) || len(ratios) != 4 {
		t.Fatalf("artifact media types = %v, distinct aspect ratios = %d", mediaTypes, len(ratios))
	}
	shape, _ := demoTranscript(t, updates)
	for index := range want {
		name := "generate_image"
		if index >= 4 {
			name = "publish_file"
		}
		if shape[index*2] != name+":running" || shape[index*2+1] != name+":completed" {
			t.Fatalf("artifact events = %v", shape)
		}
	}
	if !reflect.DeepEqual(shape[14:], []string{"demo-text:pending", "end"}) {
		t.Fatalf("artifact final events = %v", shape)
	}
}
