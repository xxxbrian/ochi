package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strings"
	"time"
)

const demoRound = "demo"

type demoRun struct {
	DemoGenerator
	ctx    context.Context
	emit   func(Update) error
	stepID int
}

func demoScenario(prompt string) (string, bool) {
	fields := strings.Fields(prompt)
	if len(fields) < 2 || fields[0] != "/demo" {
		return "", false
	}
	switch fields[1] {
	case "tools", "permission", "ask", "fail", "long", "slow", "images":
		return fields[1], true
	}
	return "", false
}

func (d demoRun) wait(delay time.Duration) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	if d.pause != nil {
		return d.pause(d.ctx, delay)
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-d.ctx.Done():
		return d.ctx.Err()
	case <-timer.C:
		return d.ctx.Err()
	}
}

func (d demoRun) stream(id, kind, text string, delay time.Duration) error {
	return d.streamChunks(id, kind, text, 1, delay)
}

func (d demoRun) streamChunks(id, kind, text string, chunkRunes int, delay time.Duration) error {
	if chunkRunes < 1 {
		chunkRunes = 1
	}
	runes := []rune(text)
	for offset := 0; offset < len(runes); offset += chunkRunes {
		end := min(offset+chunkRunes, len(runes))
		if err := d.wait(delay); err != nil {
			return err
		}
		if err := d.emit(Update{RoundID: demoRound, TextID: id, TextKind: kind, Text: string(runes[offset:end])}); err != nil {
			return err
		}
	}
	return nil
}

func (d demoRun) end() error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	return d.emit(Update{RoundEnd: &RoundEnd{ID: demoRound, Final: true}})
}

func (d demoRun) reply(text string, delay time.Duration) error {
	if err := d.stream("demo-text", "pending", text, delay); err != nil {
		return err
	}
	return d.end()
}

func (d *demoRun) tool(name, arguments string, finish func() (string, error)) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	d.stepID++
	start := time.Now()
	running := Step{ID: fmt.Sprintf("demo-step-%d", d.stepID), Name: name, Status: "running", Arguments: json.RawMessage(arguments)}
	if err := d.emit(Update{RoundID: demoRound, Step: &running}); err != nil {
		return err
	}
	if err := d.wait(140 * time.Millisecond); err != nil {
		return err
	}
	completed := running
	output, err := finish()
	if ctxErr := d.ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	completed.Status, completed.Outcome, completed.Output = "completed", "success", output
	if err != nil {
		completed.Status, completed.Outcome, completed.Output = "failed", "failure", err.Error()
	}
	completed.DurationMS = time.Since(start).Milliseconds()
	if emitErr := d.emit(Update{RoundID: demoRound, Step: &completed}); emitErr != nil {
		return emitErr
	}
	return err
}

type demoTool struct{ name, arguments, output string }

var demoReadingTools = []demoTool{
	{"exec", `{"command":"pnpm test"}`, `{"exit_code":0,"stdout":"✓ sample fixture A\n✓ sample fixture B\n2 passed\n","stderr":""}`},
	{"files_read", `{"path":"sample.csv"}`, `{"path":"sample.csv","content":"name,value\ncedar,4\nmaple,8\n"}`},
}

func (d *demoRun) tools(tools []demoTool) error {
	for _, tool := range tools {
		if err := d.tool(tool.name, tool.arguments, func() (string, error) { return tool.output, nil }); err != nil {
			return err
		}
	}
	return nil
}

const demoReport = "## Sample report · 示例\n\nThe synthetic sample has two rows.\n\n" +
	"- Cedar and maple are fixture labels.\n- Both fixture checks passed.\n\n" +
	"| Label | Value |\n| --- | ---: |\n| Cedar | 4 |\n| Maple | 8 |\n\n" +
	"The mean is $\\bar{x} = (4 + 8) / 2 = 6$.\n\n```js\nconst values = [4, 8];\n```\n"

func (d *demoRun) scenario(name string, req Request) error {
	switch name {
	case "tools":
		if err := d.emit(Update{RoundID: demoRound, Reasoning: &ReasoningPart{ID: "demo-reasoning", Kind: "reasoning", Text: "先检查示例数据。 "}}); err != nil {
			return err
		}
		if err := d.wait(240 * time.Millisecond); err != nil {
			return err
		}
		if err := d.emit(Update{RoundID: demoRound, Reasoning: &ReasoningPart{ID: "demo-reasoning", Kind: "reasoning", Text: "Then I’ll assemble the sample report.", Done: true}}); err != nil {
			return err
		}
		if err := d.tools(demoReadingTools); err != nil {
			return err
		}
		if err := d.tools([]demoTool{
			{"web_search", `{"query":"synthetic sample measurements"}`, `{"query":"synthetic sample measurements","results":[{"title":"Fixture data notes","url":"https://example.com/sample-notes","description":"Synthetic source for the demo."},{"title":"Measurement glossary","url":"https://example.org/sample-glossary","description":"Example definitions."}]}`},
			{"web_fetch", `{"url":"https://example.com/sample-notes"}`, `{"url":"https://example.com/sample-notes","status":200,"title":"Fixture data notes","text":"The two fixture values are 4 and 8."}`},
		}); err != nil {
			return err
		}
		if err := d.stream("demo-progress", "progress", "The sample checks passed. 正在整理报告。", 20*time.Millisecond); err != nil {
			return err
		}
		if err := d.tools([]demoTool{{"files_write", `{"path":"sample-report.md","content":"# Sample report\n"}`, `{"path":"sample-report.md","bytes":16}`}}); err != nil {
			return err
		}
		pngBytes, err := demoPNG(image.Point{X: 32, Y: 20}, 0)
		if err != nil {
			return err
		}
		if err := d.artifact(req.Scope, "generate_image", "sample-generated.png", "image/png", pngBytes); err != nil {
			return err
		}
		if err := d.artifact(req.Scope, "publish_file", "sample-report.md", "text/markdown", []byte(demoReport)); err != nil {
			return err
		}
		return d.reply(demoReport, 20*time.Millisecond)
	case "permission", "ask":
		return d.prompt(req, name == "permission")
	case "fail":
		if err := d.tools(demoReadingTools); err != nil {
			return err
		}
		return &ModelError{Class: "unavailable", StatusCode: 503}
	case "long":
		var report strings.Builder
		for section := 1; report.Len() < 20*1024; section++ {
			fmt.Fprintf(&report, "\n### Sample section %d\n\n%s", section, demoReport)
		}
		if err := d.streamChunks("demo-text", "pending", report.String(), 24, 5*time.Millisecond); err != nil {
			return err
		}
		return d.end()
	case "slow":
		for line := 1; line <= 60; line++ {
			if err := d.wait(time.Second); err != nil {
				return err
			}
			text := fmt.Sprintf("- Sample update %02d of 60 · 演示\n", line)
			if err := d.emit(Update{RoundID: demoRound, TextID: "demo-text", TextKind: "pending", Text: text}); err != nil {
				return err
			}
		}
		return d.end()
	case "images":
		if err := d.images(req.Scope); err != nil {
			return err
		}
		return d.reply("Four sample images and three sample documents are ready. 示例文件已生成。", 20*time.Millisecond)
	}
	return nil
}

func (d *demoRun) prompt(req Request, permission bool) error {
	if req.AskUser == nil {
		return errors.New("demo user input is unavailable")
	}
	input := WaitingInput{Kind: "question", Question: "Which synthetic report format would you like?", Options: []string{"Summary", "Detailed"}}
	name := "request_user_input"
	arguments, _ := json.Marshal(map[string]any{"question": input.Question, "options": input.Options})
	if permission {
		name = "request_computer_permission"
		input = WaitingInput{Kind: "computer_permission", Question: "May I use Computer for this demo permission flow?", Options: []string{"allow_once", "allow_session", "deny"}}
		arguments, _ = json.Marshal(map[string]string{"reason": input.Question})
	}
	var answer string
	if err := d.tool(name, string(arguments), func() (string, error) {
		var err error
		answer, err = req.AskUser(d.ctx, input)
		if err == nil && permission {
			return permissionResult(answer), nil
		}
		return answer, err
	}); err != nil {
		return err
	}
	if permission {
		if answer == "deny" {
			return d.reply("Permission denied. The demo is complete.", 20*time.Millisecond)
		}
		return d.reply("Permission received. The demo is complete.", 20*time.Millisecond)
	}
	return d.reply("收到回复。The sample report format is recorded.", 20*time.Millisecond)
}

func demoPNG(size image.Point, index int) ([]byte, error) {
	sample := image.NewRGBA(image.Rectangle{Max: size})
	background := image.NewUniform(color.RGBA{R: 42, G: uint8(75 + index*30), B: 126, A: 255})
	band := image.NewUniform(color.RGBA{R: 240, G: 220, B: 175, A: 255})
	draw.Draw(sample, sample.Bounds(), background, image.Point{}, draw.Src)
	draw.Draw(sample, image.Rect(size.X/4, size.Y/4, size.X*3/4, size.Y*3/4), band, image.Point{}, draw.Src)
	var data bytes.Buffer
	if err := png.Encode(&data, sample); err != nil {
		return nil, err
	}
	return data.Bytes(), nil
}

func (d *demoRun) artifact(scope RunScope, tool, name, mediaType string, data []byte) error {
	argument := map[string]string{"path": name}
	if tool == "generate_image" {
		argument = map[string]string{"prompt": "Synthetic geometric sample " + name}
	}
	args, _ := json.Marshal(argument)
	return d.tool(tool, string(args), func() (string, error) {
		if d.Publish == nil {
			return "", errors.New("demo artifact storage is unavailable")
		}
		file, err := d.Publish(d.ctx, scope, name, mediaType, data)
		if err != nil {
			return "", err
		}
		if tool == "publish_file" {
			output, err := json.Marshal(file)
			return string(output), err
		}
		output, err := json.Marshal(map[string]any{"delivered": true, "artifact": file, "url": file.URL})
		return string(output), err
	})
}

func (d *demoRun) images(scope RunScope) error {
	if d.Publish == nil {
		return errors.New("demo artifact storage is unavailable")
	}
	for index, size := range []image.Point{{X: 32, Y: 20}, {X: 18, Y: 32}, {X: 24, Y: 24}, {X: 40, Y: 12}} {
		data, err := demoPNG(size, index)
		if err != nil {
			return err
		}
		if err := d.artifact(scope, "generate_image", fmt.Sprintf("sample-%d.png", index+1), "image/png", data); err != nil {
			return err
		}
	}
	for _, file := range []struct{ name, mediaType, text string }{
		{"sample.csv", "text/csv", "name,value\ncedar,4\nmaple,8\n"},
		{"sample.md", "text/markdown", demoReport},
		{"sample.html", "text/html", "<!doctype html><meta charset=utf-8><title>Sample</title><h1>Sample report</h1><p>Two synthetic measurements.</p>"},
	} {
		if err := d.artifact(scope, "publish_file", file.name, file.mediaType, []byte(file.text)); err != nil {
			return err
		}
	}
	return nil
}
