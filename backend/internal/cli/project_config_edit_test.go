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

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"orchestrator", "routine", "add", "demo", "--name", "Morning brief", "--schedule", "0 9 * * *", "Summarize")
	if err != nil {
		t.Fatalf("routine add failed: %v\nstderr=%s", err, errOut)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(puts, ",") != "r1,r2" {
		t.Fatalf("PUT base revisions = %q, want a stale write then a retry on the fresh read", puts)
	}
	routines, _ := stored["routines"].([]any)
	if stored["paused"] != true || len(routines) != 2 {
		t.Fatalf("stored config = %+v, want the other edit kept and the routine added", stored)
	}
	other, _ := routines[0].(map[string]any)
	added, _ := routines[1].(map[string]any)
	if other["id"] != "rt_other" || other["schedule"] != "0 8 * * *" || other["instruction"] != "Other" {
		t.Fatalf("other routine = %+v, want it unchanged", other)
	}
	if id, _ := added["id"].(string); id == "" || !strings.Contains(out, "added routine "+id) {
		t.Fatalf("output = %q, want the saved routine's id %v", out, added["id"])
	}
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

// configRevisionServer stores one project's config with a revision and rejects
// a PUT whose baseRevision is set but stale, as the daemon does. afterFirstGet
// runs once, right after the first GET is answered, to simulate an edit that
// lands between a command's read and its write.
func configRevisionServer(t *testing.T, stored map[string]any, afterFirstGet func(stored map[string]any) map[string]any) (*httptest.Server, func() (map[string]any, []string, []string)) {
	t.Helper()
	var (
		mu       sync.Mutex
		revision = 1
		gets     int
		puts     []string
		requests []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			requests = append(requests, r.Method+" "+r.URL.Path)
		}
		rev := "r" + strconv.Itoa(revision)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			gets++
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "project": map[string]any{"id": "demo", "config": stored, "configRevision": rev}})
			if gets == 1 && afterFirstGet != nil {
				stored = afterFirstGet(stored)
				revision++
			}
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/projects/demo/config":
			var body struct {
				Config       map[string]any `json:"config"`
				BaseRevision *string        `json:"baseRevision"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			base := "<none>"
			if body.BaseRevision != nil {
				base = *body.BaseRevision
			}
			puts = append(puts, base)
			if body.BaseRevision != nil && *body.BaseRevision != rev {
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
	return srv, func() (map[string]any, []string, []string) {
		mu.Lock()
		defer mu.Unlock()
		return stored, puts, requests
	}
}

// #11642: a field-only set-config that overlaps a routine pause must not
// restore the routine's old state; it retries on the fresh read and reapplies
// only the field it names.
func TestSetConfigFieldFlagsKeepAConcurrentRoutinePause(t *testing.T) {
	for _, noun := range []string{"orchestrator", "project"} {
		t.Run(noun, func(t *testing.T) {
			cfg := setConfigEnv(t)
			routine := func(paused bool) map[string]any {
				return map[string]any{"id": "rt_a", "name": "Brief", "schedule": "0 9 * * *", "instruction": "Summarize", "paused": paused}
			}
			srv, state := configRevisionServer(t,
				map[string]any{"sessionPrefix": "old", "routines": []any{routine(false)}},
				func(stored map[string]any) map[string]any {
					// The routine pause route writes with the revision it read.
					next := map[string]any{}
					for k, v := range stored {
						next[k] = v
					}
					next["routines"] = []any{routine(true)}
					return next
				})
			writeRunFileFor(t, cfg, srv)

			if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				noun, "set-config", "demo", "--digest", "on"); err != nil {
				t.Fatalf("set-config failed: %v\nstderr=%s", err, errOut)
			}
			stored, puts, _ := state()
			if strings.Join(puts, ",") != "r1,r2" {
				t.Fatalf("PUT base revisions = %q, want a stale write then a retry on the fresh read", puts)
			}
			routines, _ := stored["routines"].([]any)
			if len(routines) != 1 {
				t.Fatalf("stored routines = %+v, want the one routine kept", stored["routines"])
			}
			if got, _ := routines[0].(map[string]any); got["paused"] != true {
				t.Fatalf("stored routine = %+v, want the concurrent pause kept", got)
			}
			digest, _ := stored["digest"].(map[string]any)
			if digest["enabled"] != true || stored["sessionPrefix"] != "old" {
				t.Fatalf("stored config = %+v, want digest on and the untouched fields kept", stored)
			}
		})
	}
}

// Whole-config replacement modes stay unconditional: they read nothing and
// send no base revision, so they are not refused after a concurrent edit.
func TestSetConfigReplacementModesSendNoRevision(t *testing.T) {
	for _, args := range [][]string{
		{"--config-json", `{"sessionPrefix":"new"}`},
		{"--clear"},
	} {
		t.Run(args[0], func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, state := configRevisionServer(t, map[string]any{"sessionPrefix": "old"}, nil)
			writeRunFileFor(t, cfg, srv)

			if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				append([]string{"orchestrator", "set-config", "demo"}, args...)...); err != nil {
				t.Fatalf("set-config failed: %v\nstderr=%s", err, errOut)
			}
			_, puts, requests := state()
			if want := "PUT /api/v1/projects/demo/config"; len(requests) != 1 || requests[0] != want {
				t.Fatalf("requests = %q, want only %q", requests, want)
			}
			if len(puts) != 1 || puts[0] != "<none>" {
				t.Fatalf("PUT base revisions = %q, want none", puts)
			}
		})
	}
}

// An invalid field flag is a usage error before any request, so a bad value
// never reads or writes the config.
func TestSetConfigInvalidFieldFlagMakesNoRequests(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, state := configRevisionServer(t, map[string]any{}, nil)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"orchestrator", "set-config", "demo", "--digest", "sometimes")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d (err %v), want 2", got, err)
	}
	if _, _, requests := state(); len(requests) != 0 {
		t.Fatalf("requests = %q, want none", requests)
	}
}
