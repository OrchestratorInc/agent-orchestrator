package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestConfigEditRetriesOnAFreshReadWhenAnotherEditWon(t *testing.T) {
	t.Run("routine add", func(t *testing.T) {
		stored, out := configAfterALostRace(t, "orchestrator", "routine", "add", "demo", "--name", "Morning brief", "--schedule", "0 9 * * *", "Summarize")
		routines, _ := stored["routines"].([]any)
		if len(routines) != 2 {
			t.Fatalf("routines = %+v, want the other one and the added one", routines)
		}
		added, _ := routines[1].(map[string]any)
		if id, _ := added["id"].(string); id == "" || !strings.Contains(out, "added routine "+id) {
			t.Fatalf("output = %q, want the saved routine's id %v", out, added["id"])
		}
	})
	t.Run("set-config", func(t *testing.T) {
		if stored, _ := configAfterALostRace(t, "orchestrator", "set-config", "demo", "--agent-rules", "Be brief."); stored["agentRules"] != "Be brief." {
			t.Fatalf("agentRules = %v", stored["agentRules"])
		}
	})
}

// configAfterALostRace runs an edit while another one pauses the project and adds a routine after its first read.
func configAfterALostRace(t *testing.T, args ...string) (map[string]any, string) {
	t.Helper()
	cfg := setConfigEnv(t)
	var (
		mu       sync.Mutex
		stored   = map[string]any{}
		revision = 1
		gets     int
		puts     []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		rev := func() string { return "r" + string(rune('0'+revision)) }
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			gets++
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "project": map[string]any{"id": "demo", "config": stored, "configRevision": rev()}})
			if gets == 1 {
				stored = map[string]any{"paused": true, "routines": []any{map[string]any{"id": "rt_other", "name": "Other", "schedule": "0 8 * * *", "instruction": "Other"}}}
				revision++
			}
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/projects/demo/config":
			var body struct {
				Config       map[string]any `json:"config"`
				BaseRevision string         `json:"baseRevision"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			puts = append(puts, body.BaseRevision)
			if body.BaseRevision != rev() {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": "PROJECT_CONFIG_CHANGED", "message": "changed"})
				return
			}
			stored = body.Config
			revision++
			_ = json.NewEncoder(w).Encode(map[string]any{"project": map[string]any{"id": "demo", "config": stored}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	if err != nil {
		t.Fatalf("edit failed: %v\nstderr=%s", err, errOut)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(puts, ",") != "r1,r2" {
		t.Fatalf("PUT base revisions = %q, want a stale write then a retry on the fresh read", puts)
	}
	routines, _ := stored["routines"].([]any)
	if stored["paused"] != true || len(routines) == 0 {
		t.Fatalf("stored config = %+v, want the other edit kept", stored)
	}
	other, _ := routines[0].(map[string]any)
	if other["id"] != "rt_other" || other["schedule"] != "0 8 * * *" || other["instruction"] != "Other" {
		t.Fatalf("other routine = %+v, want it unchanged", other)
	}
	return stored, out
}

func TestRoutinePauseFindsTheRoutineAndCallsThePauseRoute(t *testing.T) {
	cfg := setConfigEnv(t)
	var mu sync.Mutex
	var posts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects":
			_ = json.NewEncoder(w).Encode(map[string]any{"projects": []map[string]any{{"id": "demo"}}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "project": map[string]any{"id": "demo", "config": map[string]any{
				"routines": []map[string]any{{"id": "rt_a", "name": "Brief", "schedule": "0 9 * * *", "instruction": "Summarize"}},
			}}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/demo/routines/rt_a/pause":
			var body map[string]bool
			_ = json.NewDecoder(r.Body).Decode(&body)
			posts = append(posts, strconv.FormatBool(body["paused"]))
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rt_a", "paused": body["paused"]})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "orchestrator", "routine", "pause", "rt_a")
	if err != nil {
		t.Fatalf("pause failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "paused routine rt_a of orchestrator demo") {
		t.Fatalf("output = %q", out)
	}
	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "routine", "resume", "rt_a", "--orchestrator", "demo"); err != nil {
		t.Fatalf("resume failed: %v\nstderr=%s", err, errOut)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(posts, ",") != "true,false" {
		t.Fatalf("pause route bodies = %v, want pause then resume", posts)
	}
}
