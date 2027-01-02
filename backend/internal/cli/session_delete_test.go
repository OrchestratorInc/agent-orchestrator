package cli

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

// deleteCommandServer answers the routes `ao session delete` uses. A delete of
// demo-dirty is refused the way the daemon refuses an uncleaned worktree.
func deleteCommandServer(t *testing.T) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			mu.Lock()
			requests = append(requests, r.Method+" "+r.URL.RequestURI())
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-old":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-old", "demo", "worker", "terminated", true)+`}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/sessions/demo-old":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-old"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-old/share-links":
			_, _ = io.WriteString(w, `{"records":{},"generation":1}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-gone":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"Unknown session"}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/sessions/demo-dirty":
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"conflict","code":"WORKSPACE_NOT_RELEASED","message":"The session's worktree has not been cleaned up yet. Run `+"`ao session cleanup`"+` first."}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), requests...)
	}
}

func TestSessionDelete_ConfirmsThenDeletes(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader("yes\n"),
		ProcessAlive: func(int) bool { return true },
	}, "session", "delete", "demo-old", "--project", "demo")
	if err != nil {
		t.Fatalf("session delete failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "Permanently delete session demo-old") || !strings.Contains(out, "session demo-old deleted") {
		t.Fatalf("unexpected output:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-old", "DELETE /api/v1/sessions/demo-old?keepArtifacts=true"}
	if got := requests(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionDelete_DeclinedConfirmationDeletesNothing(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader("no\n"),
		ProcessAlive: func(int) bool { return true },
	}, "session", "delete", "demo-old")
	if err != nil {
		t.Fatalf("session delete failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "aborted") {
		t.Fatalf("unexpected output:\n%s", out)
	}
	if got := requests(); !reflect.DeepEqual(got, []string{"GET /api/v1/sessions/demo-old"}) {
		t.Fatalf("requests = %#v, want only the lookup", got)
	}
}

func TestSessionDelete_UnknownIDFailsBeforePrompt(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader("yes\n"),
		ProcessAlive: func(int) bool { return true },
	}, "session", "delete", "demo-gone")
	if err == nil {
		t.Fatal("delete of an unknown session must fail")
	}
	if !strings.Contains(err.Error()+errOut, "SESSION_NOT_FOUND") {
		t.Fatalf("error does not name the missing session: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, "Type yes to confirm") {
		t.Fatalf("prompted for an unknown session:\n%s", out)
	}
	if got := requests(); !reflect.DeepEqual(got, []string{"GET /api/v1/sessions/demo-gone"}) {
		t.Fatalf("requests = %#v, want only the lookup", got)
	}
}

func TestSessionDelete_YesSkipsPrompt(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "delete", "demo-old", "-y")
	if err != nil {
		t.Fatalf("session delete failed: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, "Type yes to confirm") {
		t.Fatalf("--yes should skip the prompt:\n%s", out)
	}
	if got := requests(); !reflect.DeepEqual(got, []string{"DELETE /api/v1/sessions/demo-old?keepArtifacts=true"}) {
		t.Fatalf("requests = %#v", got)
	}
}

func TestSessionDelete_CleanupAsksDaemonToCleanUpFirst(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "delete", "demo-old", "-y", "--cleanup"); err != nil {
		t.Fatalf("session delete failed: %v\nstderr=%s", err, errOut)
	}
	if got := requests(); !reflect.DeepEqual(got, []string{"DELETE /api/v1/sessions/demo-old?cleanup=true&keepArtifacts=true"}) {
		t.Fatalf("requests = %#v", got)
	}
}

// An agent deleting a session it spawned, like the orchestrator deleting a
// worker, must not throw away that worker's deliverables, so keeping is the
// default and the old --keep-artifacts opt-in changes nothing.
func TestSessionDelete_KeepsArtifactsByDefault(t *testing.T) {
	for _, args := range [][]string{
		{"session", "delete", "demo-old", "-y"},
		{"session", "delete", "demo-old", "-y", "--keep-artifacts"},
	} {
		cfg := setConfigEnv(t)
		srv, requests := deleteCommandServer(t)
		writeRunFileFor(t, cfg, srv)

		if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...); err != nil {
			t.Fatalf("%v failed: %v\nstderr=%s", args, err, errOut)
		}
		if got := requests(); !reflect.DeepEqual(got, []string{"DELETE /api/v1/sessions/demo-old?keepArtifacts=true"}) {
			t.Fatalf("%v: requests = %#v", args, got)
		}
	}
}

func TestSessionDelete_DeleteArtifactsOptsInToDeletingThem(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader("yes\n"),
		ProcessAlive: func(int) bool { return true },
	}, "session", "delete", "demo-old", "--delete-artifacts")
	if err != nil {
		t.Fatalf("session delete failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "Permanently delete session demo-old, its history and its artifact files?") {
		t.Fatalf("prompt does not warn the artifacts go too:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-old", "GET /api/v1/sessions/demo-old/share-links", "GET /api/v1/sessions/demo-old/share-links", "DELETE /api/v1/sessions/demo-old"}
	if got := requests(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionDelete_DeleteArtifactsClosesTheLinks(t *testing.T) {
	const deletePath, sharesPath = "sessions/w1", "/me/artifact-shares/"
	link := func(id string) map[string]any {
		return map[string]any{"id": id, "viewerUrl": "https://share.example/v/" + id, "access": "anyone"}
	}
	setup := func(t *testing.T) (*cloudFake, *shareCloud, *shareDaemonFake) {
		f := newCloudFake(t)
		cloud := serveShares(f)
		daemon := newShareDaemon(t)
		t.Setenv("AO_SESSION_ID", "")
		cloud.shares["s-page"], cloud.shares["s-other"] = link("s-page"), link("s-other")
		daemon.records[sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1")] = json.RawMessage(`{"shareId":"s-page","url":"https://share.example/v/s-page"}`)
		daemon.records[sessionartifacts.ArtifactRecordKey(f.url, "w2", "b1")] = json.RawMessage(`{"shareId":"s-other","url":"https://share.example/v/s-other"}`)
		return f, cloud, daemon
	}
	deleted := func(d *shareDaemonFake) bool { return len(d.find(http.MethodDelete, deletePath)) == 1 }

	t.Run("signed in", func(t *testing.T) {
		f, cloud, daemon := setup(t)
		out, err := runShare(t, "session", "delete", "w1", "-y", "--delete-artifacts", "--json")
		if err != nil {
			t.Fatal(err)
		}
		wantOutput(t, out, `"closedLinks"`, "https://share.example/v/s-page")
		if !deleted(daemon) || cloud.shares["s-page"]["revokedAt"] == nil || cloud.shares["s-other"]["revokedAt"] != nil || len(daemon.records) != 1 {
			t.Fatalf("shares = %v, records = %v", cloud.shares, daemon.records)
		}
		if len(f.find(http.MethodDelete, sharesPath+"s-other")) != 0 {
			t.Fatal("closed another session's link")
		}
	})

	t.Run("a dry run answers permission only", func(t *testing.T) {
		f, _, daemon := setup(t)
		path, err := cliLoginPath()
		if err == nil {
			err = os.Remove(path)
		}
		if err != nil {
			t.Fatal(err)
		}
		out, err := runShare(t, "session", "delete", "w1", "-y", "--delete-artifacts", "--dry-run", "--json")
		var dry dryRunResult
		if !errors.As(err, &dry) || !dry.allowed || !strings.Contains(out, `"allowed": true`) {
			t.Fatalf("signed out: out = %s, err = %v; want the permission verdict", out, err)
		}
		if deleted(daemon) || len(f.find(http.MethodDelete, sharesPath+"s-page")) != 0 {
			t.Fatal("a dry run changed something")
		}
	})

	t.Run("with an agent token", func(t *testing.T) {
		_, cloud, daemon := setup(t)
		t.Setenv(agentTokenEnv, access.TokenPrefix+"ff")
		_, _, err := executeCLI(t, (&fakeClock{}).deps(), "session", "delete", "w1", "--delete-artifacts", "-y", "--dry-run")
		var dry dryRunResult
		if !errors.As(err, &dry) || !dry.allowed || deleted(daemon) {
			t.Fatalf("dry run = %v, want its verdict", err)
		}
		_, errOut, err := executeCLI(t, (&fakeClock{}).deps(), "session", "delete", "w1", "--delete-artifacts", "-y")
		if err != nil || errOut != "" || !deleted(daemon) || cloud.shares["s-page"]["revokedAt"] == nil || len(daemon.records) != 2 {
			t.Fatalf("err = %v, stderr = %q, records = %v; want the link closed, its record left and no warning", err, errOut, daemon.records)
		}
	})

	t.Run("with an agent token and a link that will not close", func(t *testing.T) {
		f, _, _ := setup(t)
		t.Setenv(agentTokenEnv, access.TokenPrefix+"ff")
		inner := f.extra
		f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
			if r.Method == http.MethodDelete && path == sharesPath+"s-page" {
				w.WriteHeader(http.StatusBadGateway)
				return true
			}
			return inner(w, r, path, body)
		}
		if _, err := runShare(t, "artifact", "unshare", "w1", "s-page"); !refusedByGrant(err) {
			t.Fatalf("unshare with a token = %v, want it refused", err)
		}
		_, err := runShare(t, "session", "delete", "w1", "-y", "--delete-artifacts")
		if err == nil {
			t.Fatal("a link that still opens was not reported")
		}
		wantOutput(t, err.Error(), "Close them without AO_TOKEN with:", "ao artifact unshare w1 s-page")
	})

	for name, owned := range map[string]bool{"published while asking": true, "another account's link published while asking": false} {
		t.Run(name, func(t *testing.T) {
			f, cloud, daemon := setup(t)
			if owned {
				cloud.shares["s-new"] = link("s-new")
			}
			deps := (&fakeClock{}).deps()
			deps.In = readerFunc(func(p []byte) (int, error) {
				daemon.mu.Lock()
				defer daemon.mu.Unlock()
				daemon.records[sessionartifacts.ArtifactRecordKey(f.url, "w1", "a2")] = json.RawMessage(`{"shareId":"s-new","url":"https://share.example/v/s-new"}`)
				return copy(p, "yes\n"), nil
			})
			out, _, err := executeCLI(t, deps, "session", "delete", "w1", "--delete-artifacts")
			if (err == nil) != owned || deleted(daemon) != owned {
				t.Fatalf("err = %v, deleted = %v; want deleted = %v", err, deleted(daemon), owned)
			}
			if !owned {
				wantOutput(t, err.Error(), "session w1 was not deleted", "https://share.example/v/s-new")
				return
			}
			_, after, _ := strings.Cut(out, "Type yes to confirm: ")
			told, _, _ := strings.Cut(after, "session w1 deleted")
			if !strings.Contains(told, "s-new") || strings.Contains(told, "s-page") {
				t.Fatalf("before deleting it said %q, want only the new link", told)
			}
			if cloud.shares["s-page"]["revokedAt"] == nil || cloud.shares["s-new"]["revokedAt"] == nil {
				t.Fatalf("shares = %v, want both closed", cloud.shares)
			}
		})
	}

	t.Run("with an agent token and nothing published", func(t *testing.T) {
		f, _, daemon := setup(t)
		delete(daemon.records, sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1"))
		t.Setenv(agentTokenEnv, access.TokenPrefix+"ff")
		if _, err := runShare(t, "session", "delete", "w1", "--delete-artifacts", "-y"); err != nil || !deleted(daemon) {
			t.Fatalf("err = %v, want the session deleted", err)
		}
	})

	for name, failures := range map[string]int{"record removed on a retry": 1, "record cannot be removed": 10} {
		t.Run(name, func(t *testing.T) {
			_, cloud, daemon := setup(t)
			daemon.forgetFailures = failures
			out, errOut, err := executeCLI(t, (&fakeClock{}).deps(), "session", "delete", "w1", "-y", "--delete-artifacts", "--json")
			if err != nil || cloud.shares["s-page"]["revokedAt"] == nil || !strings.Contains(out, `"closedLinks"`) || strings.Contains(out, `"liveLinks"`) {
				t.Fatalf("out = %s, err = %v; want the link reported closed", out, err)
			}
			stale := failures >= closeLinkAttempts
			if strings.Contains(errOut, "record of its closed link") != stale || (len(daemon.records) == 2) != stale {
				t.Fatalf("stderr = %q, records = %v", errOut, daemon.records)
			}
		})
	}

	t.Run("keeping the files keeps the links", func(t *testing.T) {
		_, cloud, daemon := setup(t)
		if _, err := runShare(t, "session", "delete", "w1", "-y"); err != nil {
			t.Fatal(err)
		}
		if !deleted(daemon) || cloud.shares["s-page"]["revokedAt"] != nil {
			t.Fatalf("shares = %v", cloud.shares)
		}
	})

	for name, block := range map[string]func(*testing.T, *cloudFake, *shareCloud, *shareDaemonFake){
		"signed out": func(t *testing.T, _ *cloudFake, _ *shareCloud, _ *shareDaemonFake) {
			path, err := cliLoginPath()
			if err == nil {
				err = os.Remove(path)
			}
			if err != nil {
				t.Fatal(err)
			}
		},
		"another account's link": func(_ *testing.T, _ *cloudFake, cloud *shareCloud, _ *shareDaemonFake) {
			delete(cloud.shares, "s-page")
		},
		"another account's link with its address forgotten": func(_ *testing.T, f *cloudFake, cloud *shareCloud, d *shareDaemonFake) {
			delete(cloud.shares, "s-page")
			d.records[sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1")] = json.RawMessage(`"s-page"`)
		},
		"another control plane's link": func(_ *testing.T, _ *cloudFake, _ *shareCloud, d *shareDaemonFake) {
			d.records[sessionartifacts.ArtifactRecordKey("https://other.example", "w1", "a2")] = json.RawMessage(`{"shareId":"s-else","url":"https://share.example/v/s-else"}`)
		},
		"offline": func(_ *testing.T, f *cloudFake, _ *shareCloud, _ *shareDaemonFake) {
			f.extra = func(w http.ResponseWriter, _ *http.Request, path string, _ map[string]any) bool {
				if path != "/me/artifact-shares" {
					return false
				}
				w.WriteHeader(http.StatusBadGateway)
				return true
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, cloud, daemon := setup(t)
			block(t, f, cloud, daemon)
			_, err := runShare(t, "session", "delete", "w1", "-y", "--delete-artifacts")
			var refused exitError
			if !errors.As(err, &refused) || refused.code != exitRefused {
				t.Fatalf("err = %v, want a refusal", err)
			}
			wantOutput(t, err.Error()+"\n"+hintFor(err), "session w1 was not deleted", "proof/", "delete without `--delete-artifacts`, which keeps the files")
			if deleted(daemon) || len(f.find(http.MethodDelete, sharesPath+"s-page")) != 0 {
				t.Fatal("the session or its link went although a link could not be closed")
			}
			if _, err := runShare(t, "session", "delete", "w1", "-y"); err != nil || !deleted(daemon) {
				t.Fatalf("the way out the message names does not work: %v", err)
			}
		})
	}

	t.Run("a link that will not close is reported and can be closed later", func(t *testing.T) {
		f, cloud, daemon := setup(t)
		t.Setenv("AO_SESSION_ID", "w2")
		inner, broken := f.extra, true
		f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
			if broken && r.Method == http.MethodDelete && path == sharesPath+"s-page" {
				w.WriteHeader(http.StatusBadGateway)
				return true
			}
			return inner(w, r, path, body)
		}
		out, err := runShare(t, "session", "delete", "w1", "-y", "--delete-artifacts", "--json")
		if err == nil || !deleted(daemon) || strings.Contains(out, "closedLinks") {
			t.Fatalf("out = %s, err = %v; want the delete done and the live link reported", out, err)
		}
		wantOutput(t, out, `"liveLinks"`)
		wantOutput(t, err.Error(), "https://share.example/v/s-page", "outside this agent session", "ao artifact unshare w1 s-page")

		t.Setenv("AO_SESSION_ID", "")
		daemon.sessionGone, broken = true, false
		if _, err := runShare(t, "artifact", "unshare", "w1", "s-page"); err != nil || cloud.shares["s-page"]["revokedAt"] == nil {
			t.Fatalf("the named command did not close the link: %v", err)
		}
	})
}

func TestSessionDelete_DeleteArtifactsOnAnotherMachine(t *testing.T) {
	for name, tc := range map[string]struct {
		localRecord, localEmpty, localDown, remoteRefuses, want bool
	}{
		"published from this computer":           {localRecord: true, want: true},
		"nothing published":                      {},
		"no app or links on this computer":       {localDown: true},
		"no app, and every link here closed":     {localEmpty: true, localDown: true},
		"that machine cannot list its links":     {remoteRefuses: true, want: true},
		"this computer's links cannot be listed": {localRecord: true, localDown: true, want: true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newCloudFake(t)
			serveShares(f)
			daemon := newShareDaemon(t)
			t.Setenv("AO_SESSION_ID", "")
			deleted := false
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.Method + " " + r.URL.Path {
				case "GET /api/v1/identity":
					_, _ = io.WriteString(w, `{"hostId":"h_b","apiVersion":1}`)
				case "GET /api/v1/share-links":
					if tc.remoteRefuses {
						w.WriteHeader(http.StatusForbidden)
					}
					_, _ = io.WriteString(w, `{"records":{}}`)
				case "GET /api/v1/sessions/w1":
					_, _ = io.WriteString(w, `{"session":`+sessionJSON("w1", "demo", "worker", "terminated", true)+`}`)
				case "DELETE /api/v1/sessions/w1":
					deleted = true
					_, _ = io.WriteString(w, `{"ok":true,"sessionId":"w1"}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(remote.Close)
			login, err := readCLILogin()
			if err != nil {
				t.Fatal(err)
			}
			login.Hosts = []accountHost{{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok-b"}}
			if err := writeCLILogin(login); err != nil {
				t.Fatal(err)
			}
			if tc.localRecord {
				daemon.records[sessionartifacts.ShareRecordKey(f.url, "host:h_b/w1", "report.md")] = json.RawMessage(`{"shareId":"theirs","url":"https://share.example/v/theirs"}`)
				saved, err := json.Marshal(daemon.records)
				if err == nil {
					err = os.WriteFile(shareLinksPath(t), saved, 0o600)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			if tc.localEmpty {
				if err := os.WriteFile(shareLinksPath(t), []byte(`{}`), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.localDown {
				if err := os.Remove(os.Getenv("AO_RUN_FILE")); err != nil {
					t.Fatal(err)
				}
			}
			_, _, err = executeCLI(t, (&fakeClock{}).deps(), "session", "delete", "w1", "-y", "--delete-artifacts", "--host", "box")
			if (err != nil) != tc.want || deleted == tc.want {
				t.Fatalf("err = %v, deleted = %v; want refused = %v", err, deleted, tc.want)
			}
			if tc.want {
				wantOutput(t, err.Error()+"\n"+hintFor(err), "was not deleted", "delete without `--delete-artifacts`, which keeps the files")
			}
		})
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func shareLinksPath(t *testing.T) string {
	t.Helper()
	dir := os.Getenv("AO_DATA_DIR")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir + "/" + sessionartifacts.ShareLinksFile
}

func TestSessionDelete_KeepAndDeleteArtifactsConflict(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "delete", "demo-old", "-y", "--keep-artifacts", "--delete-artifacts"); err == nil {
		t.Fatal("--keep-artifacts with --delete-artifacts must fail")
	}
	if got := requests(); len(got) != 0 {
		t.Fatalf("requests = %#v, want none", got)
	}
}

func TestSessionDelete_SurfacesDaemonRefusal(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := deleteCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "delete", "demo-dirty", "--yes")
	if err == nil {
		t.Fatal("delete of an uncleaned session must fail")
	}
	if !strings.Contains(err.Error()+errOut, "ao session cleanup") {
		t.Fatalf("error does not say how to proceed: %v\nstderr=%s", err, errOut)
	}
}

func TestSessionDelete_RequiresID(t *testing.T) {
	setConfigEnv(t)
	if _, _, err := executeCLI(t, Deps{}, "session", "delete"); err == nil {
		t.Fatal("delete without an id must fail")
	}
}

// The dry-run preview leaves out sessions whose workspace is already released
// or never existed: cleanup skips them, so listing them again is the phantom
// candidate list the issue reported.
func TestSessionCleanup_DryRunSkipsReleasedWorkspaces(t *testing.T) {
	cfg := setConfigEnv(t)
	session := func(id, cleanup string) string {
		s := sessionJSON(id, "demo", "worker", "terminated", true)
		if cleanup == "" {
			return s
		}
		return strings.TrimSuffix(s, "}") + `,"workspaceCleanup":"` + cleanup + `"}`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions" {
			_, _ = io.WriteString(w, `{"sessions":[`+
				session("demo-1", "removed")+`,`+
				session("demo-2", "not_applicable")+`,`+
				session("demo-3", "preserved_dirty")+`,`+
				session("demo-4", "")+`]}`)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "cleanup", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\nstderr=%s", err, errOut)
	}
	for _, id := range []string{"demo-1", "demo-2"} {
		if strings.Contains(out, "Would clean demo:"+id) {
			t.Fatalf("released %s offered again:\n%s", id, out)
		}
	}
	for _, id := range []string{"demo-3", "demo-4"} {
		if !strings.Contains(out, "Would clean demo:"+id) {
			t.Fatalf("pending %s missing:\n%s", id, out)
		}
	}
}
