package api

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/storage"
)

type botToolSpec struct {
	Name        string
	Description string
	Properties  string
	Required    string
	ReadOnly    bool
}

var botDirectoryTool = botToolSpec{"bot_list", "List available Bots and their stated responsibilities. Use their stable IDs when addressing them.", `{}`, `[]`, true}
var botHistoryTool = botToolSpec{"bot_chat_read", "Read visible chat messages from a Bot. Use these as historical evidence. Access requires an eligible person-initiated turn.", `{"bot_id":{"type":"string"},"query":{"type":"string"},"before":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":30}}`, `["bot_id"]`, true}
var botRecommendationTool = botToolSpec{"bot_suggest", "In a regular Session, offer the user an editable draft in an existing Bot chat only when this entire request exactly matches that Bot's duties and the user has not already chosen this Session. Offer to do the work here as well. This does not send, delegate or share context. Use sparingly.", `{"bot_id":{"type":"string"}}`, `["bot_id"]`, false}
var botMessageTool = botToolSpec{"bot_message_send", "Send a request to a peer Bot in your account. Returns a durable delivery ID. The correlated result arrives asynchronously. Attach only selected deliverables you are allowed to share.", `{"bot_id":{"type":"string"},"message":{"type":"string","minLength":1,"maxLength":20000},"attachment_ids":{"type":"array","maxItems":12,"items":{"type":"string"}}}`, `["bot_id","message"]`, false}
var botGrantTool = botToolSpec{"bot_project_files", "List the exact immutable Project file versions granted to this Bot. Read a file through read_artifact using its artifact_id.", `{}`, `[]`, true}
var botMemorySearchTool = botToolSpec{"bot_memory_search", "Read private durable memory saved in this Bot. An empty query lists recent notes.", `{"query":{"type":"string","maxLength":1000}}`, `[]`, true}
var botMemorySaveTool = botToolSpec{"bot_memory_save", "Save a lasting preference explicitly stated by the person in their current direct message to this Bot. Quote the exact text. Peer, Project, routine, group and imported statements cannot become personal memory.", `{"content":{"type":"string","maxLength":6000},"excerpt":{"type":"string","maxLength":3000}}`, `["content","excerpt"]`, false}
var botRoutineListTool = botToolSpec{"bot_routines", "Read the Bot's routines and recent results. In a Bot chat the ID defaults to this Bot.", `{"bot_id":{"type":"string"}}`, `[]`, true}
var botManageRoutineTool = botToolSpec{"bot_manage_routine", "Create, edit, pause or resume a routine when the person asks. For an existing routine include its ID and version from bot_routines. This opens an exact confirmation. Times are HH:MM in the selected IANA timezone. Background routines are the default.", `{"bot_id":{"type":"string"},"id":{"type":"string"},"version":{"type":"integer"},"name":{"type":"string"},"prompt":{"type":"string"},"recurrence":{"type":"string","enum":["daily","weekly","interval","once"]},"timezone":{"type":"string"},"time_of_day":{"type":"string"},"weekdays":{"type":"array","items":{"type":"integer","minimum":1,"maximum":7}},"once_at":{"type":"string"},"interval_minutes":{"type":"integer","minimum":1,"maximum":525600},"in_chat":{"type":"boolean"},"enabled":{"type":"boolean"}}`, `[]`, false}
var botManageProfileTool = botToolSpec{"bot_manage_profile", "With confirmation, create a Bot or update its role, instructions or archived state. For an existing Bot include its ID and version from bot_list.", `{"bot_id":{"type":"string"},"name":{"type":"string"},"description":{"type":"string"},"instructions":{"type":"string"},"archived":{"type":"boolean"},"version":{"type":"integer"}}`, `[]`, false}

func botToolSpecs(scope agent.RunScope) []botToolSpec {
	if scope.SessionID == "" || scope.Origin == "legacy_schedule" {
		return nil
	}
	human := scope.Origin == "human" || scope.Origin == "handoff"
	if !scope.Bot {
		if !human {
			return nil
		}
		return []botToolSpec{botDirectoryTool, botHistoryTool, botRecommendationTool, botRoutineListTool, botManageRoutineTool, botManageProfileTool}
	}
	items := []botToolSpec{botDirectoryTool, botMessageTool, botGrantTool, botMemorySearchTool, botRoutineListTool}
	if human {
		items = append(items, botHistoryTool, botManageRoutineTool)
	}
	if scope.Origin == "human" {
		items = append(items, botMemorySaveTool)
	}
	return items
}

func botDefinitions(scope agent.RunScope) []agent.ToolDefinition {
	var items []agent.ToolDefinition
	for _, tool := range botToolSpecs(scope) {
		def := agent.ToolDefinition{Name: tool.Name, Description: tool.Description,
			Parameters: json.RawMessage(`{"type":"object","properties":` + tool.Properties + `,"required":` + tool.Required + `,"additionalProperties":false}`),
			Execution:  &agent.ToolExecution{ReadOnly: tool.ReadOnly, RetrySafe: tool.ReadOnly, ParallelSafe: tool.ReadOnly}}
		items = append(items, def)
	}
	return items
}

func botToolValue(value any, err error) (agent.ToolResult, error) {
	if err != nil {
		return agent.ToolResult{}, err
	}
	data, err := json.Marshal(value)
	return agent.ToolResult{Output: string(data)}, err
}

func (s *Server) callBotTool(ctx context.Context, scope agent.RunScope, name string, args json.RawMessage) (agent.ToolResult, error) {
	var input struct {
		BotID           string     `json:"bot_id"`
		ID              string     `json:"id"`
		Before          time.Time  `json:"before"`
		Query           string     `json:"query"`
		Limit           int        `json:"limit"`
		Content         string     `json:"content"`
		Excerpt         string     `json:"excerpt"`
		Message         string     `json:"message"`
		AttachmentIDs   []string   `json:"attachment_ids"`
		Name            *string    `json:"name"`
		Description     *string    `json:"description"`
		Instructions    *string    `json:"instructions"`
		Prompt          *string    `json:"prompt"`
		Recurrence      *string    `json:"recurrence"`
		Timezone        *string    `json:"timezone"`
		TimeOfDay       *string    `json:"time_of_day"`
		Weekdays        []int      `json:"weekdays"`
		OnceAt          *time.Time `json:"once_at"`
		IntervalMinutes int        `json:"interval_minutes"`
		InChat          *bool      `json:"in_chat"`
		Enabled         *bool      `json:"enabled"`
		Archived        *bool      `json:"archived"`
		Version         int64      `json:"version"`
	}
	if err := json.Unmarshal(args, &input); err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	if strings.HasPrefix(name, "bot_manage_") && !scope.Bot {
		req, ok := agent.ToolRunRequest(ctx)
		if !ok || req.AskUser == nil {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("Bot changes require human confirmation"))
		}
		answer, err := req.AskUser(ctx, agent.WaitingInput{Kind: "approval", Question: name + "\n" + string(args), Options: []string{"approve", "deny"}})
		if err != nil {
			return agent.ToolResult{}, err
		}
		if answer != "approve" {
			return agent.ToolResult{Output: "The user declined the change.", NotExecuted: true}, nil
		}
	}
	switch name {
	case "bot_list":
		items, err := s.store.Bots(ctx, scope.UserID, false)
		for index := range items {
			items[index].Instructions = ""
		}
		return botToolValue(items, err)
	case "bot_chat_read":
		if input.Limit == 0 {
			input.Limit = 8
		}
		items, err := s.store.BotHistory(ctx, scope, input.BotID, input.Query, input.Before, input.Limit)
		return botToolValue(items, err)
	case "bot_suggest":
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		err := s.store.SetBotSuggestion(ctx, scope, input.BotID)
		return botMutatingToolValue(map[string]string{"bot_id": input.BotID, "result": "Draft offered. The user decides whether to open it and send."}, err)
	case "bot_message_send":
		result, err := s.store.SendBotMessage(ctx, scope, input.BotID, input.Message, clientTimezone(ctx), input.AttachmentIDs)
		if err == nil {
			s.launchQueued(result.SessionID)
		}
		return botToolValue(result, err)
	case "bot_project_files":
		access, err := s.store.BotAccess(ctx, scope.UserID, scope.AssistantID)
		return botToolValue(access.Files, err)
	case "bot_memory_search":
		return botToolValue(s.store.BotMemories(ctx, scope.UserID, scope.AssistantID, input.Query))
	case "bot_memory_save":
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		v, err := s.store.SaveBotMemory(ctx, scope.UserID, scope.AssistantID, scope.RunID, input.Content, input.Excerpt)
		return botMutatingToolValue(v, err)
	case "bot_routines":
		if input.BotID == "" {
			input.BotID = scope.AssistantID
		}
		if scope.Bot && input.BotID != scope.AssistantID {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(i18n.New("forbidden"))
		}
		return botToolValue(s.store.BotRoutines(ctx, scope.UserID, input.BotID))
	case "bot_manage_routine":
		if input.BotID == "" {
			input.BotID = scope.AssistantID
		}
		if scope.Bot && input.BotID != scope.AssistantID {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(i18n.New("forbidden"))
		}
		item := storage.BotRoutine{BotID: input.BotID, Schedule: storage.Schedule{Enabled: true, Timezone: clientTimezone(ctx)}}
		if input.ID != "" {
			var err error
			item, err = s.store.BotRoutine(ctx, scope.UserID, input.BotID, input.ID)
			if err != nil {
				return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
			}
			if item.Version != input.Version {
				return agent.ToolResult{}, agent.MarkToolNotExecuted(i18n.New("bot_changed"))
			}
		}
		if input.Name != nil {
			item.Schedule.Name = *input.Name
		}
		if input.Prompt != nil {
			item.Schedule.Prompt = *input.Prompt
		}
		if input.Recurrence != nil {
			item.Schedule.Recurrence = *input.Recurrence
		}
		if input.Timezone != nil {
			item.Schedule.Timezone = *input.Timezone
		}
		if input.TimeOfDay != nil {
			item.Schedule.TimeOfDay = *input.TimeOfDay
		}
		if input.Weekdays != nil {
			item.Schedule.Weekdays = input.Weekdays
		}
		if input.OnceAt != nil {
			item.Schedule.OnceAt = input.OnceAt
		}
		if input.IntervalMinutes > 0 {
			item.Schedule.IntervalMinutes = input.IntervalMinutes
		}
		if input.InChat != nil {
			item.InChat = *input.InChat
		}
		if input.Enabled != nil {
			item.Schedule.Enabled = *input.Enabled
		}
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		v, err := s.store.SaveBotRoutine(ctx, scope.UserID, item, time.Now())
		return botMutatingToolValue(v, err)
	case "bot_manage_profile":
		item := storage.Assistant{ID: input.BotID}
		if item.ID != "" {
			var err error
			item, err = s.store.Bot(ctx, scope.UserID, item.ID)
			if err != nil {
				return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
			}
		}
		archived := item.ArchivedAt != nil
		if input.Name != nil {
			item.Name = *input.Name
		}
		if input.Description != nil {
			item.Description = *input.Description
		}
		if input.Instructions != nil {
			item.Instructions = *input.Instructions
		}
		if input.Archived != nil {
			archived = *input.Archived
		}
		if err := agent.MarkToolDispatched(ctx); err != nil {
			return agent.ToolResult{}, err
		}
		v, err := s.store.SaveBot(ctx, scope.UserID, item, input.Version, archived)
		return botMutatingToolValue(v, err)
	default:
		return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("Bot tool is unavailable"))
	}
}

func botMutatingToolValue(value any, err error) (agent.ToolResult, error) {
	if err != nil {
		if _, _, public := i18n.Details(err); public {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
		}
		return agent.ToolResult{}, err
	}
	return botToolValue(value, nil)
}
