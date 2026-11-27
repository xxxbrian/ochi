package api

import (
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
	"time"

	"ochi/server/internal/agent"
	"ochi/server/internal/runtime"
	"ochi/server/internal/storage"
)

func TestSessionPinningAndListOrder(t *testing.T) {
	f := newCoreHTTPFixture(t)
	decode := func(path string, into any) {
		t.Helper()
		if err := json.Unmarshal(f.request(t, f.token, http.MethodGet, path, "", http.StatusOK), into); err != nil {
			t.Fatal(err)
		}
	}
	decode("/api/sessions/"+f.session.ID, &f.session)
	create := func() storage.Session {
		t.Helper()
		var session storage.Session
		if err := json.Unmarshal(f.request(t, f.token, http.MethodPost, "/api/sessions", "{}", http.StatusCreated), &session); err != nil {
			t.Fatal(err)
		}
		return session
	}
	second, newest := create(), create()
	patch := func(session storage.Session, body string) storage.Session {
		t.Helper()
		var result storage.Session
		if err := json.Unmarshal(f.request(t, f.token, http.MethodPatch, "/api/sessions/"+session.ID, body, http.StatusOK), &result); err != nil {
			t.Fatal(err)
		}
		if result.ID != session.ID || !result.UpdatedAt.Equal(session.UpdatedAt) {
			t.Fatalf("pin changed identity or activity timestamp: %+v", result)
		}
		return result
	}
	f.request(t, f.foreign, http.MethodPatch, "/api/sessions/"+f.session.ID, `{"pinned":true}`, http.StatusNotFound)
	firstPin := patch(second, `{"pinned":true}`)
	secondPin := patch(f.session, `{"pinned":true}`)
	if firstPin.PinnedAt == nil || secondPin.PinnedAt == nil || !secondPin.PinnedAt.After(*firstPin.PinnedAt) {
		t.Fatalf("pins lack ordered timestamps: %v, %v", firstPin.PinnedAt, secondPin.PinnedAt)
	}
	if repeated := patch(second, `{"pinned":true}`); repeated.PinnedAt == nil || !repeated.PinnedAt.Equal(*firstPin.PinnedAt) {
		t.Fatalf("repeated pin changed ordering: %v", repeated.PinnedAt)
	}
	var list []storage.Session
	decode("/api/sessions", &list)
	if len(list) != 3 || list[0].ID != f.session.ID || list[0].PinnedAt == nil ||
		list[1].ID != second.ID || list[1].PinnedAt == nil || list[2].ID != newest.ID || list[2].PinnedAt != nil {
		t.Fatalf("unexpected list: %+v", list)
	}
	path := "/api/sessions/page?limit=1"
	for _, expected := range list {
		var page storage.SessionPage
		decode(path, &page)
		if len(page.Items) != 1 || page.Items[0].ID != expected.ID || (page.Items[0].PinnedAt == nil) != (expected.PinnedAt == nil) {
			t.Fatalf("unexpected page for %s: %+v", expected.ID, page)
		}
		if (page.NextCursor == "") != (expected.ID == newest.ID) {
			t.Fatalf("unexpected cursor for %s", expected.ID)
		}
		path = "/api/sessions/page?limit=1&cursor=" + url.QueryEscape(page.NextCursor)
	}
	if result := patch(f.session, `{"pinned":false}`); result.PinnedAt != nil {
		t.Fatalf("unpin left timestamp %v", result.PinnedAt)
	}
	decode("/api/sessions", &list)
	if len(list) != 3 || list[0].ID != second.ID || list[1].ID != newest.ID || list[2].ID != f.session.ID || list[2].PinnedAt != nil {
		t.Fatalf("unexpected list after unpin: %+v", list)
	}
}

func TestDemoPermissionWaitAndResume(t *testing.T) {
	f := newCoreHTTPFixture(t)
	f.server.agent = agent.DemoGenerator{}
	var session storage.Session
	if err := json.Unmarshal(f.request(t, f.token, http.MethodPost, "/api/sessions", "{}", http.StatusCreated), &session); err != nil {
		t.Fatal(err)
	}
	var started runtime.Snapshot
	if err := json.Unmarshal(f.request(t, f.token, http.MethodPost, "/api/sessions/"+session.ID+"/runs", `{"message":"/demo permission"}`, http.StatusAccepted), &started); err != nil {
		t.Fatal(err)
	}
	poll := func(want string) runtime.Snapshot {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var snap runtime.Snapshot
			if err := json.Unmarshal(f.request(t, f.token, http.MethodGet, "/api/runs/"+started.RunID, "", http.StatusOK), &snap); err != nil {
				t.Fatal(err)
			}
			if snap.Status == want {
				return snap
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("run %s did not reach %q", started.RunID, want)
		return runtime.Snapshot{}
	}
	waiting := poll(runtime.StatusWaitingUser)
	if waiting.WaitingInput == nil || waiting.WaitingInput.Kind != "computer_permission" {
		t.Fatalf("unexpected waiting input: %+v", waiting.WaitingInput)
	}
	f.request(t, f.token, http.MethodPost, "/api/runs/"+started.RunID+"/resume", `{"answer":"allow_once"}`, http.StatusAccepted)
	done := poll(runtime.StatusCompleted)
	if runtime.PublicReply(done) == "" {
		t.Fatalf("demo permission resume completed without reply: %+v", done)
	}
}
