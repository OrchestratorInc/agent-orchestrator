package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// moveDaemons is this machine's daemon and another account machine's, as
// `ao session move` reaches them.
type moveDaemons struct {
	mu      sync.Mutex
	started map[string]any
	polls   int
	// moving is how many status reads say the move still runs.
	moving   int
	failWith string
	there    string // projects on the other machine
}

func (d *moveDaemons) start(t *testing.T) {
	t.Helper()
	cfg := setConfigEnv(t)
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/identity":
			_, _ = io.WriteString(w, `{"hostId":"h_b","apiVersion":1}`)
		case "/api/v1/projects":
			_, _ = io.WriteString(w, d.there)
		case "/api/v1/sessions/web-b-7":
			_, _ = io.WriteString(w, `{"session":{"id":"web-b-7","url":"orchestrator://sessions/web-b-7"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(remote.Close)
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/sessions/web-1":
			_, _ = io.WriteString(w, `{"session":{"id":"web-1","projectId":"web"}}`)
		case "GET /api/v1/projects":
			_, _ = io.WriteString(w, `{"projects":[{"id":"web","repoKey":"github.com/acme/web"}]}`)
		case "POST /api/v1/sessions/web-1/move":
			_ = json.NewDecoder(r.Body).Decode(&d.started)
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"move":{"state":"moving","step":"prepare","destination":{"hostId":"h_b","label":"Build Box"}}}`)
		case "POST /api/v1/projects/web/move":
			_ = json.NewDecoder(r.Body).Decode(&d.started)
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"move":{"state":"moving","total":3}}`)
		case "GET /api/v1/projects/web":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"web"}}`)
		case "POST /api/v1/desktop/cloud-moves/projects/web":
			_ = json.NewDecoder(r.Body).Decode(&d.started)
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"move":{"state":"moving","total":3}}`)
		case "GET /api/v1/desktop/cloud-moves/projects/web":
			d.polls++
			_, _ = io.WriteString(w, `{"move":{"state":"failed","moved":1,"total":3,"error":"`+d.failWith+`"}}`)
		case "GET /api/v1/projects/web/move":
			d.polls++
			if d.polls <= d.moving {
				_, _ = io.WriteString(w, `{"move":{"state":"moving","moved":1,"total":3,"current":"web-1"}}`)
				return
			}
			_, _ = io.WriteString(w, `{"move":{"state":"done","moved":3,"total":3,"intake":"moved"}}`)
		case "GET /api/v1/sessions/web-1/move":
			d.polls++
			switch {
			case d.polls <= d.moving:
				_, _ = io.WriteString(w, `{"move":{"state":"moving","step":"copy","destination":{"hostId":"h_b","label":"Build Box"}}}`)
			case d.failWith != "":
				_, _ = io.WriteString(w, `{"move":{"state":"failed","error":"`+d.failWith+`","sourceRunning":true,"destination":{"hostId":"h_b","label":"Build Box"}}}`)
			default:
				_, _ = io.WriteString(w, `{"move":{"state":"done","destination":{"hostId":"h_b","label":"Build Box","projectId":"web-b","sessionId":"web-b-7"}}}`)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(local.Close)
	writeRunFileFor(t, cfg, local)
	if err := writeCLILogin(&cliLogin{RefreshToken: "refresh-1", Hosts: []accountHost{{HostID: "h_b", Label: "Build Box", URL: remote.URL, Token: "tok-b"}}}); err != nil {
		t.Fatal(err)
	}
	old := movePoll
	movePoll = 0
	t.Cleanup(func() { movePoll = old })
}

func (d *moveDaemons) exec(t *testing.T, args ...string) (string, error) {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "")
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return true }
	out, _, err := executeCLI(t, deps, args...)
	return out, err
}

func TestSessionMoveHandsThisDaemonTheMachineAndWaits(t *testing.T) {
	d := &moveDaemons{moving: 2, there: `{"projects":[{"id":"other","repoKey":"github.com/acme/api"},{"id":"web-b","repoKey":"github.com/acme/web"}]}`}
	d.start(t)

	out, err := d.exec(t, "session", "move", "web-1", "--to", "build box")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "moved web-1 to Build Box as web-b-7", "orchestrator://sessions/web-b-7")
	dest, _ := d.started["destination"].(map[string]any)
	if d.started["projectId"] != "web-b" || dest["hostId"] != "h_b" || dest["token"] != "tok-b" || !strings.HasPrefix(dest["url"].(string), "http://") {
		t.Fatalf("started = %v", d.started)
	}
	if d.polls != 3 {
		t.Fatalf("read the move %d times, want 3", d.polls)
	}
}

func TestSessionMoveFindsTheProjectThereUnderTheRepositorysOldName(t *testing.T) {
	d := &moveDaemons{there: `{"projects":[{"id":"web-b","repoKey":"github.com/acme/site","currentRepoKey":"github.com/acme/web"}]}`}
	d.start(t)

	if _, err := d.exec(t, "session", "move", "web-1", "--to", "build box"); err != nil {
		t.Fatal(err)
	}
	if d.started["projectId"] != "web-b" {
		t.Fatalf("started = %v", d.started)
	}
}

func TestSessionMoveNamesWhatStopsIt(t *testing.T) {
	for name, tc := range map[string]struct {
		d    *moveDaemons
		args []string
		want string
	}{
		"no project there":        {&moveDaemons{there: `{"projects":[]}`}, []string{"--to", "build box"}, "no project on Build Box has github.com/acme/web; add it there first"},
		"two projects there":      {&moveDaemons{there: `{"projects":[{"id":"a","repoKey":"github.com/acme/web"},{"id":"b","repoKey":"github.com/acme/web"}]}`}, []string{"--to", "build box"}, "several projects on Build Box have github.com/acme/web (a, b); pick one with --project"},
		"refused there":           {&moveDaemons{failWith: "Claude Code isn't signed in on Build Box."}, []string{"--to", "build box", "--project", "web-b"}, "web-1 did not move: Claude Code isn't signed in on Build Box.; it keeps running here"},
		"runs on its own machine": {&moveDaemons{}, []string{"--to", "build box", "--host", "build box"}, "drop --host"},
	} {
		t.Run(name, func(t *testing.T) {
			tc.d.start(t)
			_, err := tc.d.exec(t, append([]string{"session", "move", "web-1"}, tc.args...)...)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
}

func TestSessionMoveOfTheCallersOwnSessionWaitsForItsTurnAndReturns(t *testing.T) {
	d := &moveDaemons{there: `{"projects":[{"id":"web-b","repoKey":"github.com/acme/web"}]}`}
	d.start(t)
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return true }
	t.Setenv("AO_SESSION_ID", "web-1")
	out, _, err := executeCLI(t, deps, "session", "move", "web-1", "--to", "build box")
	if err != nil {
		t.Fatal(err)
	}
	if d.started["afterTurn"] != true || d.polls != 0 {
		t.Fatalf("started = %v after %d reads, want afterTurn and no waiting", d.started, d.polls)
	}
	wantOutput(t, out, "moving web-1 to Build Box")
}

func TestProjectMoveWaitsForEverySessionAndTheIntake(t *testing.T) {
	d := &moveDaemons{moving: 2, there: `{"projects":[{"id":"web-b","repoKey":"github.com/acme/web"}]}`}
	d.start(t)

	out, err := d.exec(t, "project", "move", "web", "--to", "build box")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "web: done, 3 of 3 sessions moved; issue intake now runs there")
	if d.started["projectId"] != "web-b" || d.started["callerSessionId"] != nil || d.polls != 3 {
		t.Fatalf("started = %v after %d reads", d.started, d.polls)
	}
}

func TestProjectMoveFromOneOfItsSessionsReturnsAtOnce(t *testing.T) {
	d := &moveDaemons{there: `{"projects":[{"id":"web-b","repoKey":"github.com/acme/web"}]}`}
	d.start(t)
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return true }
	t.Setenv("AO_SESSION_ID", "web-1")
	out, _, err := executeCLI(t, deps, "project", "move", "web", "--to", "build box")
	if err != nil {
		t.Fatal(err)
	}
	if d.started["callerSessionId"] != "web-1" || d.polls != 0 {
		t.Fatalf("started = %v after %d reads, want the caller named and no waiting", d.started, d.polls)
	}
	wantOutput(t, out, "moving web to Build Box")
}

func TestProjectMoveToCloudGoesThroughTheApp(t *testing.T) {
	d := &moveDaemons{failWith: "Your Cloud plan has no free sandbox"}
	d.start(t)

	_, err := d.exec(t, "project", "move", "web", "--to", "cloud")
	if err == nil || !strings.Contains(err.Error(), "1 of 3") || !strings.Contains(err.Error(), d.failWith) {
		t.Fatalf("err = %v, want how far it got and why it stopped", err)
	}
	if d.started == nil || d.started["cloudOrgId"] != nil || d.polls != 1 {
		t.Fatalf("started = %v after %d reads", d.started, d.polls)
	}
}
