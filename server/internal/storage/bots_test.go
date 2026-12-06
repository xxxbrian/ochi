package storage

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"ochi/server/internal/agent"
	"ochi/server/internal/i18n"
	"ochi/server/internal/runtime"
)

const botTestUser = "bot-qa"

func botTestStore(t *testing.T) (*Store, Assistant, Assistant) {
	t.Helper()
	store := processTestStore(t)
	ctx := context.Background()
	if _, err := store.db.Exec(ctx, `INSERT INTO users(id,username,display_name,password_hash) VALUES
		($1,$1,'Bot QA','fixture'),('another-user','another-user','Other','fixture')`, botTestUser); err != nil {
		t.Fatal(err)
	}
	mailroom, err := store.SaveBot(ctx, botTestUser, Assistant{Name: "Mailroom", Instructions: "Reply in the sender's language."}, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	research, err := store.SaveBot(ctx, botTestUser, Assistant{Name: "Research"}, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	return store, mailroom, research
}

func queueBotTestTurn(t *testing.T, store *Store, thread, prompt string, origin agent.RunOrigin) string {
	t.Helper()
	ctx := context.Background()
	var id string
	if err := store.db.QueryRow(ctx, `SELECT gen_random_uuid()::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := store.EnqueueRun(ctx, PendingRun{RunID: id, SessionID: thread, UserID: botTestUser, Message: prompt, RunOrigin: origin}, false); err != nil {
		t.Fatal(err)
	}
	return id
}

func startBotTestTurn(t *testing.T, store *Store, thread, id string) (runtime.Snapshot, []agent.CanonicalMessage) {
	t.Helper()
	ctx := context.Background()
	input, err := store.ClaimQueuedRun(ctx, thread)
	if err != nil || input.RunID != id {
		t.Fatalf("claiming %s: got %+v, %v", id, input, err)
	}
	run, history, err := store.CreateConfiguredRun(ctx, botTestUser, thread, input.Message, id, Model{}, "", "", nil)
	if err != nil || !run.Durable {
		t.Fatalf("preparing durable run: %v, %+v", err, run)
	}
	return run, history
}

func appendBotTestMessage(t *testing.T, store *Store, run runtime.Snapshot, payload string) {
	t.Helper()
	message := agent.CanonicalMessage{RoundID: "round-1", Payload: json.RawMessage(payload)}
	if err := store.AppendCanonical(context.Background(), run.SessionID, run.RunID, &message, run.Attempt); err != nil {
		t.Fatal(err)
	}
}

func completeBotTestTurn(t *testing.T, store *Store, run runtime.Snapshot, reply string) {
	t.Helper()
	ctx := context.Background()
	message, err := json.Marshal(map[string]string{"role": "assistant", "content": reply})
	if err != nil {
		t.Fatal(err)
	}
	appendBotTestMessage(t, store, run, string(message))
	run.Status, run.UpdatedAt, run.Seq = runtime.StatusCompleted, time.Now().UTC(), run.Seq+1
	run.Items = []runtime.Item{{ID: "reply", Kind: "text", Phase: "final", State: "completed", Text: reply}}
	if err := store.CompleteRun(ctx, run); err != nil {
		t.Fatal(err)
	}
}

func parkBotTestTurn(t *testing.T, store *Store, run runtime.Snapshot, kind string) RunCheckpoint {
	t.Helper()
	checkpoint := RunCheckpoint{AssistantVersion: 1, ExpiresAt: time.Now().Add(time.Hour),
		ResumeState: agent.ResumeState{CheckpointID: run.RunID, RoundID: "round-1", CallID: "call"}}
	run.WaitingInput = &agent.WaitingInput{ID: run.RunID, Kind: kind, Question: "Proceed?"}
	run.Status, run.UpdatedAt, run.Seq = runtime.StatusWaitingUser, time.Now().UTC(), run.Seq+1
	if err := store.ParkRun(context.Background(), run, checkpoint); err != nil {
		t.Fatal(err)
	}
	return checkpoint
}

func TestBotApprovalAcrossTurnsAndRestart(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	firstID := queueBotTestTurn(t, store, bot.SessionID, "First request", agent.RunOrigin{})
	first, _ := startBotTestTurn(t, store, bot.SessionID, firstID)
	appendBotTestMessage(t, store, first, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
	checkpoint := parkBotTestTurn(t, store, first, "approval")
	secondID := queueBotTestTurn(t, store, bot.SessionID, "Another request while that waits", agent.RunOrigin{})
	second, history := startBotTestTurn(t, store, bot.SessionID, secondID)
	if len(history) != 1 || history[0].RunID != secondID {
		t.Fatalf("uncommitted work entered another turn: %+v", history)
	}
	completeBotTestTurn(t, store, second, "Second reply")
	if err := store.recoverStartup(ctx); err != nil {
		t.Fatal(err)
	}
	waiting, err := store.GetRun(ctx, botTestUser, firstID)
	if err != nil || waiting.Status != runtime.StatusWaitingUser || waiting.WaitingInput == nil {
		t.Fatalf("restart lost approval: %+v %v", waiting, err)
	}
	if _, err = store.AnswerCheckpoint(ctx, botTestUser, firstID, checkpoint.CheckpointID, "approve"); err != nil {
		t.Fatal(err)
	}
	if _, err = store.AnswerCheckpoint(ctx, botTestUser, firstID, checkpoint.CheckpointID, "approve"); err == nil {
		t.Fatal("duplicate approval admitted")
	}
	resumed, history := startBotTestTurn(t, store, bot.SessionID, firstID)
	if resumed.Attempt <= first.Attempt || len(history) != 2 || history[1].RunID != firstID {
		t.Fatalf("resume must read original base and private segment: %+v %+v", resumed, history)
	}
	scope := agent.RunScope{RunID: firstID, SessionID: bot.SessionID, Attempt: resumed.Attempt}
	if approved, err := store.RunApprovalCurrent(ctx, scope, checkpoint.CheckpointID); err != nil || approved {
		t.Fatalf("approval should be refreshed after a newer turn: %v %v", approved, err)
	}
	if err := store.AppendCanonical(ctx, bot.SessionID, firstID, &agent.CanonicalMessage{Payload: json.RawMessage(`{"role":"assistant"}`)}, first.Attempt); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("superseded attempt wrote history: %v", err)
	}
	appendBotTestMessage(t, store, resumed, `{"role":"tool","tool_call_id":"call","content":"exact result"}`)
	completeBotTestTurn(t, store, resumed, "First reply")
	thirdID := queueBotTestTurn(t, store, bot.SessionID, "Next request", agent.RunOrigin{})
	_, history = startBotTestTurn(t, store, bot.SessionID, thirdID)
	if len(history) != 7 || history[0].RunID != secondID || history[2].RunID != firstID ||
		!strings.Contains(string(history[3].Payload), `"tool_calls"`) || !strings.Contains(string(history[4].Payload), `"tool_call_id"`) {
		t.Fatalf("published history split a tool block: %+v", history)
	}
}

func TestBotUnknownEffectAndDecisionRace(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	id := queueBotTestTurn(t, store, bot.SessionID, "Perform an external action", agent.RunOrigin{})
	run, _ := startBotTestTurn(t, store, bot.SessionID, id)
	appendBotTestMessage(t, store, run, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
	scope := agent.RunScope{RunID: id, RoundID: "round-1", OperationID: "call", Attempt: run.Attempt}
	args := json.RawMessage(`{}`)
	if err := store.BeginEffect(ctx, scope, "action", args); err != nil {
		t.Fatal(err)
	}
	if err := store.recoverStartup(ctx); err != nil {
		t.Fatal(err)
	}
	resumed, _ := startBotTestTurn(t, store, bot.SessionID, id)
	scope.Attempt = resumed.Attempt
	effect, err := store.RunEffect(ctx, scope, "action", args)
	if err != nil || effect.State != "dispatched" {
		t.Fatalf("lost dispatch guard: %+v, %v", effect, err)
	}
	if err := store.BeginEffect(ctx, scope, "action", args); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("duplicated effect admitted: %v", err)
	}
	checkpoint := parkBotTestTurn(t, store, resumed, "uncertain")
	start, finished := make(chan struct{}), make(chan error, 2)
	go func() {
		<-start
		_, err := store.AnswerCheckpoint(ctx, botTestUser, id, checkpoint.CheckpointID, "verified")
		finished <- err
	}()
	go func() {
		<-start
		_, err := store.CancelParkedRun(ctx, botTestUser, id, checkpoint.CheckpointID, false)
		finished <- err
	}()
	close(start)
	first, second := <-finished, <-finished
	if (first == nil) == (second == nil) {
		t.Fatalf("expected exactly one decision to win, got %v and %v", first, second)
	}
	run, err = store.GetRun(ctx, botTestUser, id)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status == runtime.StatusQueued {
		if err := store.CancelPendingRun(ctx, botTestUser, bot.SessionID, id); err != nil {
			t.Fatal(err)
		}
	}
	next := queueBotTestTurn(t, store, bot.SessionID, "Next request", agent.RunOrigin{})
	_, history := startBotTestTurn(t, store, bot.SessionID, next)
	if len(history) != 5 || !strings.Contains(string(history[2].Payload), "outcome is unknown") {
		t.Fatalf("terminal replay lost the uncertain outcome: %+v", history)
	}
}

func TestBotPeerDeliverySurvivesBeforeWake(t *testing.T) {
	store, sender, recipient := botTestStore(t)
	ctx := context.Background()
	id := queueBotTestTurn(t, store, sender.SessionID, "Ask Research a question", agent.RunOrigin{})
	run, _ := startBotTestTurn(t, store, sender.SessionID, id)
	scope := agent.RunScope{Bot: true, AssistantID: sender.ID, UserID: botTestUser, SessionID: sender.SessionID, RunID: id,
		Attempt: run.Attempt, WorkspaceID: sender.ComputerID, RoundID: "round-1", OperationID: "call"}
	first, err := store.SendBotMessage(ctx, scope, recipient.ID, "Find the answer", "UTC", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.recoverStartup(ctx); err != nil {
		t.Fatal(err)
	}
	ready, err := store.ReadyQueuedSessions(ctx)
	if err != nil || !slices.Contains(ready, recipient.SessionID) {
		t.Fatalf("committed delivery did not survive lost wake: %v %v", ready, err)
	}
	run, _ = startBotTestTurn(t, store, sender.SessionID, id)
	scope.Attempt = run.Attempt
	replayed, err := store.SendBotMessage(ctx, scope, recipient.ID, "Find the answer", "UTC", nil)
	if err != nil || replayed != first {
		t.Fatalf("expected the original receipt: %+v %+v %v", first, replayed, err)
	}
	completeBotTestTurn(t, store, run, "Request sent")
	task, _ := startBotTestTurn(t, store, recipient.SessionID, first.RunID)
	if task.Origin != "peer" || task.Hops != 1 || task.SenderID != sender.ID {
		t.Fatalf("missing peer provenance: %+v", task.RunOrigin)
	}
	completeBotTestTurn(t, store, task, "The answer")
	results, err := store.PendingBotReplies(ctx)
	if err != nil || !slices.Equal(results, []string{first.ID}) {
		t.Fatalf("missing correlated reply: %v %v", results, err)
	}
	if thread, err := store.QueueBotReply(ctx, first.ID); err != nil || thread != sender.SessionID {
		t.Fatalf("queue reply: %s %v", thread, err)
	}
	if _, err := store.QueueBotReply(ctx, first.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("duplicate response created: %v", err)
	}
	queued, err := store.PendingRuns(ctx, botTestUser, sender.SessionID)
	if err != nil || len(queued) != 1 || queued[0].Origin != "peer_reply" || queued[0].OriginID != first.ID ||
		!strings.Contains(queued[0].Message, "The answer") {
		t.Fatalf("incorrect reply queue: %+v %v", queued, err)
	}
}

func TestBotRoutineAndGroupKeepTheirOwnHistory(t *testing.T) {
	store, mailroom, research := botTestStore(t)
	ctx := context.Background()
	group, err := store.SaveBotGroup(ctx, botTestUser, BotGroup{Name: "Inbox", Members: []string{mailroom.ID, research.ID}})
	if err != nil {
		t.Fatal(err)
	}
	runs, err := store.QueueGroupMessage(ctx, botTestUser, group.ID, "@Mailroom Is this urgent?", "", "UTC")
	if err != nil || len(runs) != 1 || runs[0].SessionID != mailroom.SessionID {
		t.Fatalf("incorrect mention routing: %+v %v", runs, err)
	}
	groupRun, _ := startBotTestTurn(t, store, mailroom.SessionID, runs[0].RunID)
	appendBotTestMessage(t, store, groupRun, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"request_user_input","arguments":"{}"}}]}`)
	parkBotTestTurn(t, store, groupRun, "question")
	runs, err = store.QueueGroupMessage(ctx, botTestUser, group.ID, "It arrived this morning.", "", "UTC")
	if err != nil || len(runs) != 1 || runs[0].RunID != groupRun.RunID {
		t.Fatalf("reply did not wake the waiting Bot: %+v %v", runs, err)
	}
	groupRun, _ = startBotTestTurn(t, store, mailroom.SessionID, groupRun.RunID)
	state, _, err := store.RunContinuation(ctx, groupRun.RunID)
	if err != nil || state.Answer != "It arrived this morning." {
		t.Fatalf("reply was not stored: %+v %v", state, err)
	}
	appendBotTestMessage(t, store, groupRun, `{"role":"tool","tool_call_id":"call","content":"It arrived this morning."}`)
	completeBotTestTurn(t, store, groupRun, "Group-only result")

	chatID := queueBotTestTurn(t, store, mailroom.SessionID, "Current conversation", agent.RunOrigin{})
	chat, _ := startBotTestTurn(t, store, mailroom.SessionID, chatID)
	routine, err := store.SaveBotRoutine(ctx, botTestUser, BotRoutine{BotID: mailroom.ID, Schedule: Schedule{
		Name: "Daily brief", Recurrence: "daily", Timezone: "Asia/Singapore", Prompt: "Brief the inbox.", Enabled: true,
	}}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	routineRun, err := store.QueueBotRoutine(ctx, botTestUser, mailroom.ID, routine.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	routineRun, history := startBotTestTurn(t, store, mailroom.SessionID, routineRun.RunID)
	if !routineRun.Background || len(history) != 1 || strings.Contains(string(history[0].Payload), "Group-only result") {
		t.Fatalf("background routine leaked another thread: %+v %+v", routineRun, history)
	}
	completeBotTestTurn(t, store, routineRun, "Routine-only result")
	completeBotTestTurn(t, store, chat, "Chat reply")
	visible, err := store.Messages(ctx, botTestUser, mailroom.SessionID)
	if err != nil || !slices.ContainsFunc(visible, func(message Message) bool {
		return message.Origin == "routine" && message.Content == "Routine-only result"
	}) {
		t.Fatalf("routine result is missing from the Bot's chat: %+v %v", visible, err)
	}
	next := queueBotTestTurn(t, store, mailroom.SessionID, "Next", agent.RunOrigin{})
	_, history = startBotTestTurn(t, store, mailroom.SessionID, next)
	if len(history) != 3 || history[0].RunID != chatID {
		t.Fatalf("group or routine transcript entered the private chat: %+v", history)
	}
}

func TestBotAccessIsScopedAndRevocable(t *testing.T) {
	store, bot, peer := botTestStore(t)
	ctx := context.Background()
	project, err := store.SaveProject(ctx, botTestUser, Project{Name: "Project", Instructions: "Project-only instruction"})
	if err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, botTestUser, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.CreateSessionWithMemory(ctx, botTestUser, "", false)
	if err != nil || session.AssistantID == "" || session.AssistantID != second.AssistantID || second.MemoryEnabled {
		t.Fatalf("ordinary Sessions have incorrect ownership: %+v %+v %v", session, second, err)
	}
	if bot.ComputerID == peer.ComputerID || bot.ComputerID == botTestUser || peer.ComputerID == botTestUser {
		t.Fatal("Computers were shared")
	}
	if allowed, err := store.SessionMemoryEnabled(ctx, botTestUser, bot.SessionID); err != nil || allowed {
		t.Fatalf("main memory entered the Bot thread: %t %v", allowed, err)
	}
	artifact, err := store.SaveArtifact(ctx, Artifact{UserID: botTestUser, SessionID: session.ID, Name: "one.txt", Path: "/data/published/one.txt"})
	if err != nil {
		t.Fatal(err)
	}
	scope := agent.RunScope{Bot: true, AssistantID: bot.ID, UserID: botTestUser, SessionID: bot.SessionID, WorkspaceID: bot.ComputerID}
	if _, err := store.AgentArtifact(ctx, scope, artifact.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("unshared Project file accessible: %v", err)
	}
	if err := store.SetBotProjectFile(ctx, botTestUser, bot.ID, project.ID, artifact.ID, true); err != nil {
		t.Fatal(err)
	}
	if file, err := store.AgentArtifact(ctx, scope, artifact.ID); err != nil || file.ID != artifact.ID {
		t.Fatalf("granted version inaccessible: %+v %v", file, err)
	}
	if err := store.SetBotProjectFile(ctx, botTestUser, bot.ID, project.ID, artifact.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AgentArtifact(ctx, scope, artifact.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("revoked Project file accessible: %v", err)
	}
	if _, err := store.Bot(ctx, "another-user", bot.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bot identity leaked to another user: %v", err)
	}
	peerID := queueBotTestTurn(t, store, peer.SessionID, "A real peer conversation", agent.RunOrigin{})
	peerRun, _ := startBotTestTurn(t, store, peer.SessionID, peerID)
	completeBotTestTurn(t, store, peerRun, "Peer reply")
	id := queueBotTestTurn(t, store, bot.SessionID, "Read from a peer", agent.RunOrigin{Origin: "routine"})
	run, _ := startBotTestTurn(t, store, bot.SessionID, id)
	scope.RunID, scope.Attempt = id, run.Attempt
	if _, err := store.SaveBotMemory(ctx, botTestUser, bot.ID, id, "Store this", "Read from a peer"); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("routine prompt became a permanent preference: %v", err)
	}
	if history, err := store.BotHistory(ctx, scope, peer.ID, "", time.Time{}, 8); err != nil || len(history) != 0 {
		t.Fatalf("routine read peer chats: %+v %v", history, err)
	}
	completeBotTestTurn(t, store, run, "Routine finished")
	human := queueBotTestTurn(t, store, bot.SessionID, "Remember to triage morning mail.", agent.RunOrigin{})
	run, _ = startBotTestTurn(t, store, bot.SessionID, human)
	scope.RunID, scope.Attempt = run.RunID, run.Attempt
	if history, err := store.BotHistory(ctx, scope, peer.ID, "", time.Time{}, 8); err != nil || len(history) != 2 {
		t.Fatalf("direct question could not see peer chats: %+v %v", history, err)
	}
	if _, err := store.SaveBotMemory(ctx, botTestUser, bot.ID, human, "Triage morning mail", "triage morning mail"); err != nil {
		t.Fatal(err)
	}
	if items, err := store.BotMemories(ctx, botTestUser, peer.ID, ""); err != nil || len(items) != 0 {
		t.Fatalf("another Bot's memory was exposed: %+v %v", items, err)
	}
	if _, err := store.db.Exec(ctx, `INSERT INTO plugins(id,name,enabled,default_enabled) VALUES('fixture','Fixture',true,true);
		INSERT INTO plugin_components(plugin_id,kind,component_id) VALUES('fixture','mcp','private-fixture')`); err != nil {
		t.Fatal(err)
	}
	if _, mcp, err := store.EffectivePluginComponents(ctx, botTestUser, bot.ID); err != nil || len(mcp) != 0 {
		t.Fatalf("Bot inherited the account's MCP: %v %v", mcp, err)
	}
	if err := store.SetBotPlugin(ctx, botTestUser, bot.ID, "fixture", true); err != nil {
		t.Fatal(err)
	}
	if _, mcp, err := store.EffectivePluginComponents(ctx, botTestUser, bot.ID); err != nil || !slices.Equal(mcp, []string{"private-fixture"}) {
		t.Fatalf("assigned MCP missing: %v %v", mcp, err)
	}
}

func TestBotAvatarRoundTrip(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	if bot.Avatar != "" {
		t.Fatalf("unexpected default avatar: %q", bot.Avatar)
	}
	created, err := store.SaveBot(ctx, botTestUser, Assistant{Name: "Painter", Avatar: "puff:violet"}, 0, false)
	if err != nil || created.Avatar != "puff:violet" {
		t.Fatalf("create with avatar: %+v %v", created, err)
	}
	for _, value := range []string{"orb-2:" + strings.Repeat("a", 24), ""} {
		created.Avatar = value
		created, err = store.SaveBot(ctx, botTestUser, created, created.Version, false)
		if err != nil || created.Avatar != value {
			t.Fatalf("update avatar to %q: %+v %v", value, created, err)
		}
		read, err := store.Bot(ctx, botTestUser, created.ID)
		summary, summaryErr := store.BotSummary(ctx, botTestUser, created.ID)
		if err != nil || summaryErr != nil || read.Avatar != value || summary.Avatar != value {
			t.Fatalf("read avatar %q: %+v %+v %v %v", value, read, summary, err, summaryErr)
		}
	}
	for _, value := range []string{"puff", "puff:", ":violet", "Puff:violet", " puff:violet", "puff:violet\n", "puff:violet:x",
		"puff:#fff", "puff:" + strings.Repeat("a", 25)} {
		_, err := store.SaveBot(ctx, botTestUser, Assistant{Name: "Rejected", Avatar: value}, 0, false)
		if code, _, public := i18n.Details(err); !public || code != "bad_request" {
			t.Fatalf("avatar %q was not rejected: %v", value, err)
		}
	}
}

func TestBotListActivity(t *testing.T) {
	store, bot, peer := botTestStore(t)
	ctx := context.Background()
	summary := func(id string) BotSummary {
		t.Helper()
		item, err := store.BotSummary(ctx, botTestUser, id)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	idle := summary(bot.ID)
	if idle.LastActivityAt.IsZero() || idle.Excerpt != "" || idle.RunActivity != (RunActivity{}) || idle.SessionID != bot.SessionID {
		t.Fatalf("new Bot activity: %+v", idle)
	}

	firstID := queueBotTestTurn(t, store, bot.SessionID, "Check  the\n\n inbox, password=hunter2", agent.RunOrigin{})
	if queued := summary(bot.ID); queued.RunStatus != "queued" || queued.Excerpt != "" || !queued.LastActivityAt.After(idle.LastActivityAt) {
		t.Fatalf("queued activity: %+v", queued)
	}
	first, _ := startBotTestTurn(t, store, bot.SessionID, firstID)
	if running := summary(bot.ID); running.RunStatus != "running" || running.Excerpt != "Check the inbox, password=[redacted]" || running.Waiting {
		t.Fatalf("running activity: %+v", running)
	}
	appendBotTestMessage(t, store, first, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
	parkBotTestTurn(t, store, first, "approval")
	secondID := queueBotTestTurn(t, store, bot.SessionID, "Meanwhile", agent.RunOrigin{})
	if parked := summary(bot.ID); parked.RunActivity != (RunActivity{RunStatus: "waiting_user", Waiting: true, WaitingKind: "approval"}) {
		t.Fatalf("a waiting run must outrank a queued one: %+v", parked)
	}
	second, _ := startBotTestTurn(t, store, bot.SessionID, secondID)
	if both := summary(bot.ID); both.RunActivity != (RunActivity{RunStatus: "running", Waiting: true, WaitingKind: "approval"}) {
		t.Fatalf("running work hid the pending decision: %+v", both)
	}
	completeBotTestTurn(t, store, second, strings.Repeat("信", 200))
	replied := summary(bot.ID)
	if replied.Excerpt != strings.Repeat("信", 139)+"…" || replied.RunStatus != "waiting_user" {
		t.Fatalf("reply preview: %+v", replied)
	}

	source, err := store.CreateSession(ctx, botTestUser, "")
	if err != nil {
		t.Fatal(err)
	}
	var messageID string
	if err := store.db.QueryRow(ctx, `INSERT INTO messages(session_id,role,content) VALUES($1,'user','Private source text') RETURNING id::text`, source.ID).Scan(&messageID); err != nil {
		t.Fatal(err)
	}
	excerpts, err := store.HandoffContext(ctx, botTestUser, source.ID, []string{messageID})
	if err != nil {
		t.Fatal(err)
	}
	handoffID := queueBotTestTurn(t, store, peer.SessionID, "Continue this"+excerpts, agent.RunOrigin{Origin: "handoff", OriginID: source.ID})
	handoff, _ := startBotTestTurn(t, store, peer.SessionID, handoffID)
	if item := summary(peer.ID); item.Excerpt != "Continue this" {
		t.Fatalf("handoff context entered the preview: %q", item.Excerpt)
	}

	scope := agent.RunScope{Bot: true, AssistantID: peer.ID, UserID: botTestUser, SessionID: peer.SessionID, RunID: handoffID,
		Attempt: handoff.Attempt, WorkspaceID: peer.ComputerID, RoundID: "round-1", OperationID: "call"}
	delivery, err := store.SendBotMessage(ctx, scope, bot.ID, "Find the answer", "UTC", nil)
	if err != nil {
		t.Fatal(err)
	}
	completeBotTestTurn(t, store, handoff, "Request sent")
	task, _ := startBotTestTurn(t, store, bot.SessionID, delivery.RunID)
	completeBotTestTurn(t, store, task, "The answer")
	if _, err := store.QueueBotReply(ctx, delivery.ID); err != nil {
		t.Fatal(err)
	}
	queued, err := store.PendingRuns(ctx, botTestUser, peer.SessionID)
	if err != nil || len(queued) != 1 {
		t.Fatalf("peer reply queue: %+v %v", queued, err)
	}
	startBotTestTurn(t, store, peer.SessionID, queued[0].RunID)
	if item := summary(peer.ID); item.Excerpt != "The answer" {
		t.Fatalf("peer result header entered the preview: %q", item.Excerpt)
	}

	items, err := store.BotSummaries(ctx, botTestUser, false)
	if err != nil || len(items) != 2 || items[0].ID != bot.ID || items[1].ID != peer.ID || items[1].Excerpt != "The answer" {
		t.Fatalf("list differs from the Bot reads: %+v %v", items, err)
	}
	if others, err := store.BotSummaries(ctx, "another-user", true); err != nil || len(others) != 0 {
		t.Fatalf("activity leaked to another user: %+v %v", others, err)
	}
	if _, err := store.BotSummary(ctx, "another-user", bot.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("activity leaked to another user: %v", err)
	}
}

func TestBotGroupListActivity(t *testing.T) {
	store, mailroom, research := botTestStore(t)
	ctx := context.Background()
	group, err := store.SaveBotGroup(ctx, botTestUser, BotGroup{Name: "Inbox", Members: []string{mailroom.ID, research.ID}})
	if err != nil {
		t.Fatal(err)
	}
	listed := func() BotGroupSummary {
		t.Helper()
		items, err := store.BotGroups(ctx, botTestUser)
		if err != nil || len(items) != 1 || items[0].ID != group.ID || len(items[0].Members) != 2 {
			t.Fatalf("group list: %+v %v", items, err)
		}
		return items[0]
	}
	empty := listed()
	if empty.LastActivityAt.IsZero() || empty.Excerpt != "" || empty.ExcerptBotName != "" {
		t.Fatalf("new group activity: %+v", empty)
	}
	before, err := store.BotSummary(ctx, botTestUser, mailroom.ID)
	if err != nil {
		t.Fatal(err)
	}
	runs, err := store.QueueGroupMessage(ctx, botTestUser, group.ID, "Morning,\n  everyone", "", "UTC")
	if err != nil || len(runs) != 2 {
		t.Fatalf("group message: %+v %v", runs, err)
	}
	asked := listed()
	if asked.Excerpt != "Morning, everyone" || asked.ExcerptBotName != "" || !asked.LastActivityAt.After(empty.LastActivityAt) {
		t.Fatalf("user message activity: %+v", asked)
	}
	if asked.RunActivity != (RunActivity{RunStatus: "queued"}) {
		t.Fatalf("queued group work: %+v", asked)
	}
	ownRow := func(want RunActivity) {
		t.Helper()
		item, err := store.BotSummary(ctx, botTestUser, mailroom.ID)
		if err != nil || item.RunActivity != want {
			t.Fatalf("direct chat row: %+v %v", item, err)
		}
	}
	for _, queued := range runs {
		run, _ := startBotTestTurn(t, store, queued.SessionID, queued.RunID)
		if queued.SessionID != mailroom.SessionID {
			completeBotTestTurn(t, store, run, "[NO_REPLY]")
			continue
		}
		ownRow(RunActivity{})
		if busy := listed(); busy.RunStatus != "running" || busy.Waiting {
			t.Fatalf("running group work: %+v", busy)
		}
		appendBotTestMessage(t, store, run, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"request_user_input","arguments":"{}"}}]}`)
		parkBotTestTurn(t, store, run, "question")
		ownRow(RunActivity{})
		chatID := queueBotTestTurn(t, store, mailroom.SessionID, "Direct request", agent.RunOrigin{})
		chat, _ := startBotTestTurn(t, store, mailroom.SessionID, chatID)
		ownRow(RunActivity{RunStatus: "running"})
		appendBotTestMessage(t, store, chat, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
		chatWait := parkBotTestTurn(t, store, chat, "computer_permission")
		ownRow(RunActivity{RunStatus: "waiting_user", Waiting: true, WaitingKind: "computer_permission"})
		if waiting := listed(); waiting.RunActivity != (RunActivity{RunStatus: "waiting_user", Waiting: true, WaitingKind: "question"}) {
			t.Fatalf("group decision: %+v", waiting)
		}
		if _, err := store.CancelParkedRun(ctx, botTestUser, chatID, chatWait.CheckpointID, false); err != nil {
			t.Fatal(err)
		}
		if _, err := store.QueueGroupMessage(ctx, botTestUser, group.ID, "@Mailroom Go ahead", "", "UTC"); err != nil {
			t.Fatal(err)
		}
		run, _ = startBotTestTurn(t, store, mailroom.SessionID, run.RunID)
		appendBotTestMessage(t, store, run, `{"role":"tool","tool_call_id":"call","content":"Go ahead"}`)
		completeBotTestTurn(t, store, run, "Mail is sorted")
	}
	// The cancelled direct request is part of the direct chat from here on.
	before, err = store.BotSummary(ctx, botTestUser, mailroom.ID)
	if err != nil {
		t.Fatal(err)
	}
	answered := listed()
	if answered.Excerpt != "Mail is sorted" || answered.ExcerptBotName != "Mailroom" || !answered.LastActivityAt.After(asked.LastActivityAt) ||
		answered.RunActivity != (RunActivity{}) {
		t.Fatalf("Bot reply activity: %+v", answered)
	}
	after, err := store.BotSummary(ctx, botTestUser, mailroom.ID)
	if err != nil || after.Excerpt != before.Excerpt || after.Excerpt == "Mail is sorted" || after.RunActivity != (RunActivity{}) {
		t.Fatalf("group transcript entered the direct chat row: %+v %+v %v", before, after, err)
	}
}

func TestBotAvatarEditKeepsPendingApproval(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	id := queueBotTestTurn(t, store, bot.SessionID, "Send the report", agent.RunOrigin{})
	run, _ := startBotTestTurn(t, store, bot.SessionID, id)
	appendBotTestMessage(t, store, run, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
	checkpoint := parkBotTestTurn(t, store, run, "approval")
	original := bot
	bot.Avatar = "puff:violet"
	bot, err := store.SaveBot(ctx, botTestUser, bot, bot.Version, false)
	if err != nil || bot.Version != original.Version || bot.Avatar != "puff:violet" {
		t.Fatalf("avatar-only edit: %+v %v", bot, err)
	}
	if _, err := store.AnswerCheckpoint(ctx, botTestUser, id, checkpoint.CheckpointID, "approve"); err != nil {
		t.Fatal(err)
	}
	resumed, _ := startBotTestTurn(t, store, bot.SessionID, id)
	scope := agent.RunScope{RunID: id, SessionID: bot.SessionID, Attempt: resumed.Attempt}
	if current, err := store.RunApprovalCurrent(ctx, scope, checkpoint.CheckpointID); err != nil || !current {
		t.Fatalf("avatar edit renewed the approval: %v %v", current, err)
	}
	// A real edit still advances the version, even when the avatar changes with it.
	bot.Instructions, bot.Avatar = "Ask before sending.", "orb:green"
	edited, err := store.SaveBot(ctx, botTestUser, bot, bot.Version, false)
	if err != nil || edited.Version != bot.Version+1 {
		t.Fatalf("real edit: %+v %v", edited, err)
	}
	if current, err := store.RunApprovalCurrent(ctx, scope, checkpoint.CheckpointID); err != nil || current {
		t.Fatalf("approval survived changed instructions: %v %v", current, err)
	}
	for _, avatar := range []string{edited.Avatar, "puff:violet"} {
		stale := bot
		stale.Avatar = avatar
		_, err := store.SaveBot(ctx, botTestUser, stale, bot.Version, false)
		if code, _, public := i18n.Details(err); !public || code != "bot_changed" {
			t.Fatalf("stale save accepted: %v", err)
		}
	}
	unchanged, err := store.SaveBot(ctx, botTestUser, edited, edited.Version, false)
	if err != nil || unchanged.Version != edited.Version+1 {
		t.Fatalf("other saves keep advancing the version: %+v %v", unchanged, err)
	}
}

func TestBotDecisionsPersistWithTheirOutcome(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	settle := func(prompt, kind string, decide func(id string, checkpoint RunCheckpoint)) string {
		t.Helper()
		id := queueBotTestTurn(t, store, bot.SessionID, prompt, agent.RunOrigin{})
		run, _ := startBotTestTurn(t, store, bot.SessionID, id)
		appendBotTestMessage(t, store, run, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"action","arguments":"{}"}}]}`)
		decide(id, parkBotTestTurn(t, store, run, kind))
		if current, err := store.GetRun(ctx, botTestUser, id); err == nil && current.Status == runtime.StatusQueued {
			resumed, _ := startBotTestTurn(t, store, bot.SessionID, id)
			appendBotTestMessage(t, store, resumed, `{"role":"tool","tool_call_id":"call","content":"done"}`)
			completeBotTestTurn(t, store, resumed, prompt+" reply")
		}
		return id
	}
	answer := func(value string) func(string, RunCheckpoint) {
		return func(id string, checkpoint RunCheckpoint) {
			if _, err := store.AnswerCheckpoint(ctx, botTestUser, id, checkpoint.CheckpointID, value); err != nil {
				t.Fatal(err)
			}
		}
	}
	want := map[string]string{
		settle("approve", "approval", answer("approve")):                "approved",
		settle("deny", "approval", answer("deny")):                      "denied",
		settle("verify", "uncertain", answer("verified")):               "continued",
		settle("question", "question", answer("Ready")):                 "answered",
		settle("allow", "computer_permission", answer("allow_session")): "allowed_chat",
		settle("stop", "uncertain", func(id string, checkpoint RunCheckpoint) {
			if _, err := store.CancelParkedRun(ctx, botTestUser, id, checkpoint.CheckpointID, false); err != nil {
				t.Fatal(err)
			}
		}): "stopped",
		settle("expire", "approval", func(id string, _ RunCheckpoint) {
			if _, err := store.db.Exec(ctx, `UPDATE runs SET checkpoint=jsonb_set(checkpoint,'{ExpiresAt}',to_jsonb(now()-interval '1 second')) WHERE id=$1`, id); err != nil {
				t.Fatal(err)
			}
			if _, err := store.ExpireCheckpoints(ctx); err != nil {
				t.Fatal(err)
			}
		}): "expired",
	}
	messages, err := store.Messages(ctx, botTestUser, bot.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, message := range messages {
		outcome, ok := want[derefString(message.RunID)]
		if !ok || message.Role != "assistant" {
			if len(message.Decisions) != 0 {
				t.Fatalf("decision on a %s row: %+v", message.Role, message)
			}
			continue
		}
		seen++
		if len(message.Decisions) != 1 || message.Decisions[0].Outcome != outcome || message.Decisions[0].Question != "Proceed?" || message.Decisions[0].At.IsZero() {
			t.Fatalf("run %s: want %s, got %+v", *message.RunID, outcome, message.Decisions)
		}
	}
	if seen != len(want) {
		t.Fatalf("expected an assistant row for every settled run, saw %d of %d", seen, len(want))
	}
	for id, outcome := range want {
		run, err := store.GetRun(ctx, botTestUser, id)
		if err != nil || len(run.Decisions) != 1 || run.Decisions[0].Outcome != outcome {
			t.Fatalf("snapshot %s: %+v %v", id, run.Decisions, err)
		}
	}
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func TestImageReferencesFollowTheRunArtifactPolicy(t *testing.T) {
	store, bot, peer := botTestStore(t)
	ctx := context.Background()
	project, err := store.SaveProject(ctx, botTestUser, Project{Name: "Project"})
	if err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, botTestUser, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	image := func(name, sessionID, computer string) string {
		t.Helper()
		file, err := store.SaveArtifact(ctx, Artifact{UserID: botTestUser, SessionID: sessionID, ComputerID: computer, Name: name, Path: "/data/published/" + name, MIMEType: "image/png"})
		if err != nil {
			t.Fatal(err)
		}
		return file.ID
	}
	own := image("own.png", bot.SessionID, bot.ComputerID)
	peers := image("peer.png", peer.SessionID, peer.ComputerID)
	projectFile := image("project.png", session.ID, "")
	ordinary := image("ordinary.png", session.ID, "")
	botScope := agent.RunScope{Bot: true, AssistantID: bot.ID, UserID: botTestUser, SessionID: bot.SessionID, WorkspaceID: bot.ComputerID}
	sessionScope := agent.RunScope{AssistantID: session.AssistantID, UserID: botTestUser, SessionID: session.ID, WorkspaceID: botTestUser}
	allowed := func(scope agent.RunScope, ids ...string) bool {
		t.Helper()
		items, err := store.AgentArtifacts(ctx, scope, ids)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			t.Fatal(err)
		}
		return err == nil && len(items) == len(slices.Compact(slices.Clone(ids)))
	}
	if !allowed(botScope, own, own) {
		t.Fatal("a Bot could not reference its own image")
	}
	for name, id := range map[string]string{"peer Bot": peers, "ungranted Project": projectFile, "ordinary Session": ordinary} {
		if allowed(botScope, own, id) {
			t.Fatalf("a Bot referenced a %s image", name)
		}
	}
	if err := store.SetBotProjectFile(ctx, botTestUser, bot.ID, project.ID, projectFile, true); err != nil {
		t.Fatal(err)
	}
	if !allowed(botScope, own, projectFile) {
		t.Fatal("a granted Project version was not referable")
	}
	if err := store.SetBotProjectFile(ctx, botTestUser, bot.ID, project.ID, projectFile, false); err != nil {
		t.Fatal(err)
	}
	if allowed(botScope, projectFile) {
		t.Fatal("a revoked Project version remained referable")
	}
	if !allowed(sessionScope, ordinary, projectFile) {
		t.Fatal("an ordinary Session lost its own images")
	}
	if allowed(sessionScope, own) || allowed(sessionScope, peers) {
		t.Fatal("an ordinary Session referenced a Bot Computer image")
	}
	other := agent.RunScope{UserID: "another-user", SessionID: session.ID}
	if allowed(other, ordinary) {
		t.Fatal("another account referenced the image")
	}
}

func TestRoutineRunsKeepTheNameTheyRanUnder(t *testing.T) {
	store, bot, _ := botTestStore(t)
	ctx := context.Background()
	// The chat stays open on a human question while routines run alongside it.
	chatID := queueBotTestTurn(t, store, bot.SessionID, "Which inbox?", agent.RunOrigin{})
	chat, _ := startBotTestTurn(t, store, bot.SessionID, chatID)
	appendBotTestMessage(t, store, chat, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"request_user_input","arguments":"{}"}}]}`)
	parkBotTestTurn(t, store, chat, "question")
	runRoutine := func(name, reply string) (BotRoutine, string) {
		t.Helper()
		routine, err := store.SaveBotRoutine(ctx, botTestUser, BotRoutine{BotID: bot.ID, Schedule: Schedule{
			Name: name, Recurrence: "daily", Timezone: "UTC", Prompt: "Private prompt for " + name,
		}}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		queued, err := store.QueueBotRoutine(ctx, botTestUser, bot.ID, routine.ID, true)
		if err != nil || queued.OriginName != name {
			t.Fatalf("queued routine run lacks its name: %+v %v", queued.RunOrigin, err)
		}
		head, err := store.SessionHead(ctx, botTestUser, bot.SessionID)
		if err != nil || !slices.ContainsFunc(head.BotRuns, func(run BotRunHead) bool { return run.RunID == queued.RunID && run.OriginName == name }) {
			t.Fatalf("bot_runs head lacks the routine name: %+v %v", head.BotRuns, err)
		}
		run, _ := startBotTestTurn(t, store, bot.SessionID, queued.RunID)
		if run.OriginName != name || !run.Background {
			t.Fatalf("claimed routine run lost its provenance: %+v", run.RunOrigin)
		}
		completeBotTestTurn(t, store, run, reply)
		return routine, run.RunID
	}
	first, firstRun := runRoutine("QA Background delivery", "First result")
	// A routine created later, while the same chat is open, carries its own name on its first projection.
	second, secondRun := runRoutine("QA Live metadata 09:02:32", "Second result")
	if current, err := store.GetRun(ctx, botTestUser, chatID); err != nil || current.Status != runtime.StatusWaitingUser {
		t.Fatalf("alongside routines changed the waiting chat: %+v %v", current.Status, err)
	}
	renamed := second
	renamed.Schedule.Name = "Renamed later"
	if _, err := store.SaveBotRoutine(ctx, botTestUser, renamed, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteBotRoutine(ctx, botTestUser, bot.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	messages, err := store.Messages(ctx, botTestUser, bot.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{firstRun: "QA Background delivery", secondRun: "QA Live metadata 09:02:32"}
	for _, message := range messages {
		name, ok := want[derefString(message.RunID)]
		if !ok {
			if message.OriginName != "" {
				t.Fatalf("a non-routine row carries a routine name: %+v", message)
			}
			continue
		}
		if message.Role != "assistant" || message.Origin != "routine" || !message.Background || message.OriginName != name {
			t.Fatalf("routine result lost its recorded name after rename/removal: %+v", message)
		}
		if strings.Contains(message.Content, "Private prompt") {
			t.Fatalf("alongside result exposed the routine prompt: %+v", message)
		}
		delete(want, derefString(message.RunID))
	}
	if len(want) != 0 {
		t.Fatalf("missing routine results: %v", want)
	}
	if snapshot, err := store.GetRun(ctx, botTestUser, secondRun); err != nil || snapshot.OriginName != "QA Live metadata 09:02:32" {
		t.Fatalf("run snapshot after rename: %+v %v", snapshot.RunOrigin, err)
	}
}

func TestExpiredWaitsReadAsExpiredWhereTheRunEndIsShown(t *testing.T) {
	store, sender, recipient := botTestStore(t)
	ctx := context.Background()
	expire := func(id string) {
		t.Helper()
		if _, err := store.db.Exec(ctx, `UPDATE runs SET checkpoint=jsonb_set(checkpoint,'{ExpiresAt}',to_jsonb(now()-interval '1 second')) WHERE id=$1`, id); err != nil {
			t.Fatal(err)
		}
		if _, err := store.ExpireCheckpoints(ctx); err != nil {
			t.Fatal(err)
		}
	}
	stop := func(id string) {
		t.Helper()
		if _, err := store.CancelParkedRun(ctx, botTestUser, id, id, false); err != nil {
			t.Fatal(err)
		}
	}
	park := func(thread, id string) {
		t.Helper()
		run, _ := startBotTestTurn(t, store, thread, id)
		appendBotTestMessage(t, store, run, `{"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"bot_manage_routine","arguments":"{}"}}]}`)
		parkBotTestTurn(t, store, run, "approval")
	}

	// Routine › Runs: an expired run is marked; a person's Stop and a plain cancel are not.
	routine, err := store.SaveBotRoutine(ctx, botTestUser, BotRoutine{BotID: recipient.ID, Schedule: Schedule{
		Name: "Approvals", Recurrence: "daily", Timezone: "UTC", Prompt: "Change a routine.",
	}}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	ended := map[string]bool{}
	for _, end := range []string{"expire", "stop"} {
		run, err := store.QueueBotRoutine(ctx, botTestUser, recipient.ID, routine.ID, true)
		if err != nil {
			t.Fatal(err)
		}
		park(recipient.SessionID, run.RunID)
		if end == "expire" {
			expire(run.RunID)
		} else {
			stop(run.RunID)
		}
		ended[run.RunID] = end == "expire"
	}
	routines, err := store.BotRoutines(ctx, botTestUser, recipient.ID)
	if err != nil || len(routines) != 1 || len(routines[0].Results) != 2 {
		t.Fatalf("routine history: %+v %v", routines, err)
	}
	for _, result := range routines[0].Results {
		if result.Status != runtime.StatusCancelled || result.Expired != ended[result.RunID] {
			t.Fatalf("routine run %s: expired=%v want %v (status %s)", result.RunID, result.Expired, ended[result.RunID], result.Status)
		}
	}

	// Peer results: the sender's chat learns the recipient's wait expired, not that someone stopped it.
	for _, end := range []string{"expire", "stop"} {
		id := queueBotTestTurn(t, store, sender.SessionID, "Ask Research to "+end, agent.RunOrigin{})
		run, _ := startBotTestTurn(t, store, sender.SessionID, id)
		scope := agent.RunScope{Bot: true, AssistantID: sender.ID, UserID: botTestUser, SessionID: sender.SessionID, RunID: id,
			Attempt: run.Attempt, WorkspaceID: sender.ComputerID, RoundID: "round-1", OperationID: "call-" + end}
		delivery, err := store.SendBotMessage(ctx, scope, recipient.ID, "Change a routine ("+end+")", "UTC", nil)
		if err != nil {
			t.Fatal(err)
		}
		completeBotTestTurn(t, store, run, "Asked")
		park(recipient.SessionID, delivery.RunID)
		if end == "expire" {
			expire(delivery.RunID)
		} else {
			stop(delivery.RunID)
		}
		if _, err := store.QueueBotReply(ctx, delivery.ID); err != nil {
			t.Fatal(err)
		}
		queued, err := store.PendingRuns(ctx, botTestUser, sender.SessionID)
		if err != nil || len(queued) != 1 {
			t.Fatalf("reply queue: %+v %v", queued, err)
		}
		want := map[string]string{"expire": "(expired).", "stop": "(cancelled)."}[end]
		if !strings.HasPrefix(queued[0].Message, "Result for request "+id+" "+want) {
			t.Fatalf("%s: peer result reads %q", end, queued[0].Message)
		}
		reply, _ := startBotTestTurn(t, store, sender.SessionID, queued[0].RunID)
		completeBotTestTurn(t, store, reply, "Noted")
		// The recipient's lifecycle stays cancelled either way; only its decision records why.
		snapshot, err := store.GetRun(ctx, botTestUser, delivery.RunID)
		outcome := map[string]string{"expire": "expired", "stop": "stopped"}[end]
		if err != nil || snapshot.Status != runtime.StatusCancelled || len(snapshot.Decisions) != 1 || snapshot.Decisions[0].Outcome != outcome {
			t.Fatalf("%s: %+v %v", end, snapshot, err)
		}
	}
}
