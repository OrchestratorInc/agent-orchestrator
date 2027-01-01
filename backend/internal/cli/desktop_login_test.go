package cli

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/desktopauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

func fakeDesktop(t *testing.T, roots ...string) *atomic.Pointer[desktopauth.Credential] {
	t.Helper()
	dir := os.Getenv("AO_DATA_DIR")
	var current atomic.Pointer[desktopauth.Credential]
	current.Store(&desktopauth.Credential{UserID: "user_1", Email: "me@example.com", AccessToken: "access-1"})
	parent, child := net.Pipe()
	done := make(chan error, 1)
	go func() { done <- desktopauth.Serve(dir, child, child) }()
	go func() {
		dec := json.NewDecoder(parent)
		for {
			var req desktopauth.Request
			if dec.Decode(&req) != nil {
				return
			}
			c := desktopauth.Credential{}
			if slices.Contains(roots, req.CloudURL) {
				session := current.Load()
				if session == nil {
					continue // Leave the request pending until the client times out.
				}
				c = *session
			}
			if json.NewEncoder(parent).Encode(c) != nil {
				return
			}
		}
	}()
	t.Cleanup(func() { parent.Close(); child.Close(); <-done })
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if c, err := desktopauth.Lookup(t.Context(), dir, desktopauth.Request{CloudURL: roots[0]}); err == nil && c.UserID != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("desktop did not start")
		}
	}
	return &current
}

func desktopOnlyCloud(t *testing.T) (*cloudFake, *atomic.Pointer[desktopauth.Credential]) {
	t.Helper()
	f := newCloudFake(t)
	path, err := cliLoginPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", f.url)
	t.Setenv("AO_SESSION_ID", "w1")
	f.access = "access-1"
	return f, fakeDesktop(t, f.url)
}

func TestDesktopCannotChangeCloudKeys(t *testing.T) {
	f, _ := desktopOnlyCloud(t)
	if _, err := f.run(t, "token", "create", "deploy", "--expires", "never"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "ao login") {
		t.Errorf("key creation: %v", err)
	}
	if len(f.find(http.MethodPost, "/orgs/org_team/service-keys")) != 0 {
		t.Error("desktop authorized a persistent credential")
	}
	f.keys = []map[string]any{{"id": "k1", "name": "deploy"}}
	if _, err := f.run(t, "token", "revoke", "deploy"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "ao login") {
		t.Errorf("key revocation: %v", err)
	}
	if len(f.find(http.MethodDelete, "/orgs/org_team/service-keys/k1")) != 0 {
		t.Error("desktop revoked a persistent credential")
	}
}

func TestShareDoesNotChangeSignInOnRetry(t *testing.T) {
	for _, path := range []string{"/uploads", "/uploads/parts", "/finalize"} {
		t.Run(strings.TrimPrefix(path, "/"), func(t *testing.T) {
			f := newCloudFake(t)
			t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", f.url)
			t.Setenv("AO_SESSION_ID", "w1")
			fakeDesktop(t, f.url)
			serveShares(f)
			newShareDaemon(t)
			serve := f.extra
			expired := false
			f.extra = func(w http.ResponseWriter, r *http.Request, route string, body map[string]any) bool {
				if !expired && route == "/me/artifact-shares"+path {
					expired = true
					f.refresh = "invalid"
					w.WriteHeader(http.StatusUnauthorized)
					return true
				}
				return serve(w, r, route, body)
			}
			_, err := runShare(t, "artifact", "share", "proof/index.html")
			if err == nil || !strings.Contains(err.Error(), "run it again") || len(f.find(http.MethodPost, "/me/artifact-shares"+path)) != 1 {
				t.Fatalf("changed sign-in on retry: %v", err)
			}
		})
	}
}

func TestDesktopSignOutDuringShare(t *testing.T) {
	f, current := desktopOnlyCloud(t)
	cloud := serveShares(f)
	daemon := newShareDaemon(t)
	cloud.onStart = func() { current.Store(&desktopauth.Credential{}) }
	_, stderr, err := executeCLI(t, (&fakeClock{}).deps(), "artifact", "share", "proof/index.html")
	if err == nil || !strings.Contains(err.Error(), "desktop sign-in") || !strings.Contains(stderr, "unfinished upload") {
		t.Fatalf("no cleanup warning: %s %v", stderr, err)
	}
	if len(daemon.find(http.MethodDelete, "sessions/w1/artifact-snapshots/snap1")) != 1 ||
		len(f.find(http.MethodPost, "/me/artifact-shares/finalize")) != 0 ||
		len(f.find(http.MethodPost, "/me/artifact-shares/uploads/abort")) != 0 {
		t.Error("expected local cleanup without further account use")
	}
}

func TestDesktopCannotReplaceAnotherAccountsShare(t *testing.T) {
	for _, tc := range []struct {
		name                                 string
		explicit, duringUpload, unresponsive bool
	}{
		{name: "already recorded"},
		{name: "recorded during upload", duringUpload: true},
		{name: "explicit login during upload", explicit: true, duringUpload: true},
		{name: "different explicit login", explicit: true},
		{name: "desktop lookup timed out", explicit: true, unresponsive: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var f *cloudFake
			if tc.explicit {
				f = newCloudFake(t)
				t.Setenv("AO_SESSION_ID", "w1")
				t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", f.url)
				desktop := fakeDesktop(t, f.url)
				if tc.unresponsive {
					desktop.Store(nil)
				} else {
					desktop.Store(&desktopauth.Credential{UserID: "user_2"})
				}
			} else {
				f, _ = desktopOnlyCloud(t)
			}
			cloud := serveShares(f)
			daemon := newShareDaemon(t)
			key := sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1")
			other := json.RawMessage(`{"shareId":"previous-account"}`)
			record := func() {
				daemon.mu.Lock()
				defer daemon.mu.Unlock()
				daemon.records[key] = other
			}
			if tc.duringUpload {
				cloud.onStart = record
			} else {
				record()
			}
			_, err := runShare(t, "artifact", "share", "proof/index.html")
			if ExitCode(err) != exitRefused || len(f.find(http.MethodPost, "/me/artifact-shares/finalize")) != 0 {
				t.Errorf("share conflict: %v", err)
			}
			daemon.mu.Lock()
			defer daemon.mu.Unlock()
			if string(daemon.records[key]) != string(other) {
				t.Error("overwrote the prior link")
			}
		})
	}
}

func TestDesktopCloudCommands(t *testing.T) {
	f, current := desktopOnlyCloud(t)
	path, _ := cliLoginPath()
	serveShares(f)
	newShareDaemon(t)
	t.Run("key precedence", func(t *testing.T) {
		c := &commandContext{host: "cloud"}
		t.Setenv(cloudKeyEnv, "aok_test")
		account, err := c.cloudCredentials(t.Context())
		if err != nil || account.token != "aok_test" || account.desktopDir != "" {
			t.Fatalf("key lost precedence: %v", err)
		}
		t.Setenv(cloudKeyEnv, "")
		if _, err := c.cloudCredentials(t.Context()); err == nil {
			t.Fatal("empty key used the desktop")
		}
	})
	out, err := f.run(t, "project", "ls")
	if err != nil || !strings.Contains(out, "Web app") {
		t.Errorf("project ls: %s %v", out, err)
	}
	t.Setenv("AO_SESSION_ID", "w1")
	out, err = runShare(t, "artifact", "share", "proof/index.html")
	if err != nil || !strings.Contains(out, "https://share.example/v/abc") {
		t.Errorf("artifact share: %s %v", out, err)
	}
	if out, err := runShare(t, "artifact", "share", "proof/index.html"); err != nil || !strings.Contains(out, "Updated proof/index.html") {
		t.Errorf("same-account republish: %s %v", out, err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("desktop sign-in was persisted")
	}
	c := &commandContext{host: "cloud", deps: Deps{HTTPClient: http.DefaultClient}}
	if _, err := c.cloudLogin(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"user_2", ""} {
		current.Store(&desktopauth.Credential{UserID: id, AccessToken: "access-1"})
		if err := c.cloudCall(t.Context(), "GET", "/me", nil, "", nil); err == nil {
			t.Error("command continued after account change")
		}
	}
}

func TestDesktopHosts(t *testing.T) {
	f := &linkFixture{noDaemon: true}
	f.start(t)
	current := fakeDesktop(t, f.cloudURL)
	if _, err := f.exec(t, "hosts"); err != nil {
		t.Error(err)
	}
	if login, err := readCLILogin(); err != nil || login != nil {
		t.Fatal("desktop host directory was persisted")
	}
	f.signIn(t)
	current.Store(&desktopauth.Credential{UserID: "user_2", Email: "desktop@example.com", AccessToken: "access-2"})
	_, stderr, err := executeCLI(t, (&fakeClock{}).deps(), "hosts")
	if err != nil || !strings.Contains(stderr, "me@example.com") || !strings.Contains(stderr, "desktop@example.com") {
		t.Errorf("login precedence: %s %v", stderr, err)
	}
	f.mu.Lock()
	f.refresh = "invalid"
	f.mu.Unlock()
	if _, err := f.exec(t, "hosts"); !errors.Is(err, errSignInExpired) || !strings.Contains(err.Error(), "desktop@example.com") || !strings.Contains(err.Error(), "me@example.com") {
		t.Errorf("account conflict: %v", err)
	}
	current.Store(&desktopauth.Credential{UserID: "user_1", AccessToken: "access-1"})
	if _, err := f.exec(t, "hosts"); err != nil {
		t.Errorf("same account: %v", err)
	}
}

func TestDesktopLoginRefusals(t *testing.T) {
	f := &linkFixture{noDaemon: true}
	f.start(t)
	current := fakeDesktop(t, f.cloudURL)
	for _, name := range []string{"token", "remote", "hosted", "url", "data directory", "signed out"} {
		t.Run(name, func(t *testing.T) {
			c := &commandContext{}
			switch name {
			case "token":
				t.Setenv(agentTokenEnv, "grant")
			case "remote":
				c.host = "build-box"
			case "hosted":
				path := os.Getenv("AO_RUN_FILE")
				if err := runfile.Write(path, runfile.Info{Hosted: true}); err != nil {
					t.Fatal(err)
				}
				defer os.Remove(path)
			case "url":
				t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", f.cloudURL+"/other")
			case "data directory":
				t.Setenv("AO_DATA_DIR", t.TempDir())
			case "signed out":
				current.Store(&desktopauth.Credential{})
			}
			if _, err := c.refreshAccountHosts(t.Context()); !errors.Is(err, errNotSignedIn) {
				t.Errorf("expected no desktop access: %v", err)
			}
		})
	}
}

func TestCancelledRefreshSavesRotation(t *testing.T) {
	f := &linkFixture{noDaemon: true}
	f.start(t)
	f.signIn(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.workos(w, r)
		cancel()
		select {
		case <-r.Context().Done():
		case <-time.After(50 * time.Millisecond):
		}
	}))
	defer provider.Close()
	previous := workOSAPIBase
	workOSAPIBase = provider.URL
	defer func() { workOSAPIBase = previous }()
	c := &commandContext{}
	if _, _, err := c.accountSession(ctx); !errors.Is(err, context.Canceled) {
		t.Errorf("cancellation: %v", err)
	}
	workOSAPIBase = previous
	if _, _, err := c.accountSession(t.Context()); err != nil {
		t.Fatalf("next command: %v", err)
	}
}

func TestDesktopHostsRefusesRedirect(t *testing.T) {
	setConfigEnv(t)
	var followed atomic.Bool
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/other" {
			followed.Store(true)
			return
		}
		http.Redirect(w, r, "/other", http.StatusTemporaryRedirect)
	}))
	defer cloud.Close()
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", cloud.URL)
	fakeDesktop(t, cloud.URL)
	if _, err := (&commandContext{}).refreshAccountHosts(t.Context()); err == nil || followed.Load() {
		t.Fatal("desktop credentials followed a redirect")
	}
}

func TestDesktopCloudURL(t *testing.T) {
	cfg := setConfigEnv(t)
	allowed := []string{"https://cloud.example.com", "http://localhost:9000", "http://127.0.0.1:8080", "http://[::1]:8080"}
	refused := []string{"http://cloud.example.com", "http://localhost.example.com", "http://192.168.1.2", "https://user@cloud.example.com", "https://cloud.example.com/?other=1"}
	roots := slices.Concat(allowed, refused)
	fakeDesktop(t, roots...)
	for _, root := range roots {
		c, err := desktopauth.Lookup(t.Context(), cfg.dataDir, desktopauth.Request{CloudURL: root, UserID: "user_1"})
		if err != nil || (c.AccessToken != "") != slices.Contains(allowed, root) {
			t.Errorf("unexpected desktop credential decision for %s", root)
		}
	}
}
