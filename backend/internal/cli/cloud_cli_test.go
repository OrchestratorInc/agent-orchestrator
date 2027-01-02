package cli

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

const (
	cloudTestOrgA = "11111111-1111-4111-8111-111111111111"
	cloudTestOrgB = "22222222-2222-4222-8222-222222222222"
)

// fakeJWT is an unsigned token whose exp the CLI reads to decide on a refresh.
func fakeJWT(name string, exp time.Time) string {
	enc := base64.RawURLEncoding
	payload, _ := json.Marshal(map[string]any{"sub": name, "exp": exp.Unix()})
	return enc.EncodeToString([]byte(`{"alg":"none"}`)) + "." + enc.EncodeToString(payload) + "." + enc.EncodeToString([]byte(name))
}

// cloudFixture fakes WorkOS (device sign-in and refresh) and AO Cloud.
type cloudFixture struct {
	t     *testing.T
	clock *fakeClock
	deps  Deps

	mu            sync.Mutex
	validTokens   map[string]bool
	deviceToken   string
	refreshes     []string // refresh tokens WorkOS was given
	refreshAnswer string   // "" rotates; otherwise the OAuth error returned
	nextAccess    string
	requests      []*http.Request
	bodies        []map[string]any
	sessions      []string // ids listSessions pages through
	redirectTo    string   // origin /me redirects to, when set
	pollsToStart  int

	cloud, workos *httptest.Server
}

func newCloudFixture(t *testing.T) *cloudFixture {
	t.Helper()
	setConfigEnv(t)
	t.Setenv("AO_CLOUD_URL", "")
	t.Setenv("AO_WORKOS_CLIENT_ID", "")
	clock := &fakeClock{}
	deps := clock.deps()
	f := &cloudFixture{t: t, clock: clock, deps: deps, validTokens: map[string]bool{}}
	f.deviceToken = fakeJWT("access-1", clock.now.Add(time.Hour))
	f.validTokens[f.deviceToken] = true
	f.nextAccess = fakeJWT("access-2", clock.now.Add(2*time.Hour))
	f.validTokens[f.nextAccess] = true
	f.cloud = httptest.NewServer(http.HandlerFunc(f.serveCloud))
	t.Cleanup(f.cloud.Close)
	f.workos = httptest.NewServer(http.HandlerFunc(f.serveWorkOS))
	t.Cleanup(f.workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = f.workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })
	return f
}

func (f *cloudFixture) run(args ...string) (string, string, error) {
	f.t.Helper()
	return executeCLI(f.t, f.deps, append([]string{"cloud"}, args...)...)
}

func (f *cloudFixture) login(args ...string) {
	f.t.Helper()
	if _, _, err := f.run(append([]string{"login", "--cloud-url", f.cloud.URL}, args...)...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *cloudFixture) serveWorkOS(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/user_management/authorize/device":
		_, _ = io.WriteString(w, `{"device_code":"dev-1","user_code":"ABCD-EFGH","verification_uri_complete":"https://auth.example/device?user_code=ABCD-EFGH","expires_in":60,"interval":1}`)
	case "/user_management/authenticate":
		_ = r.ParseForm()
		if r.Form.Get("client_id") != defaultWorkOSClientID {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_client"}`)
			return
		}
		switch r.Form.Get("grant_type") {
		case "urn:ietf:params:oauth:grant-type:device_code":
			_, _ = fmt.Fprintf(w, `{"access_token":%q,"refresh_token":"refresh-1","user":{"id":"user_1","email":"me@example.com"}}`, f.deviceToken)
		case "refresh_token":
			f.refreshes = append(f.refreshes, r.Form.Get("refresh_token"))
			if f.refreshAnswer != "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprintf(w, `{"error":%q}`, f.refreshAnswer)
				return
			}
			_, _ = fmt.Fprintf(w, `{"access_token":%q,"refresh_token":"refresh-%d","user":{"id":"user_1","email":"me@example.com"}}`, f.nextAccess, len(f.refreshes)+1)
		}
	}
}

func (f *cloudFixture) serveCloud(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	f.requests = append(f.requests, r)
	f.bodies = append(f.bodies, body)
	if !f.validTokens[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")] {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":"unauthorized","code":"UNAUTHENTICATED","message":"Sign in again.","requestId":"req_401"}`)
		return
	}
	session := func(id string, connected bool) string {
		return fmt.Sprintf(`{"id":%q,"orgId":%q,"projectId":"proj-1","kind":"worker","harness":"claude-code","displayName":"Agent %s","status":"working","activityState":"active","runtimeConnected":%t,"isTerminated":false,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z","branch":"x"}`, id, cloudTestOrgA, id, connected)
	}
	orgPrefix := "/api/cloud/v1/orgs/" + cloudTestOrgA
	switch {
	case f.redirectTo != "" && r.URL.Path == "/api/cloud/v1/me":
		http.Redirect(w, r, f.redirectTo+r.URL.Path, http.StatusTemporaryRedirect)
	case r.Method == http.MethodGet && r.URL.Path == "/api/cloud/v1/me":
		_, _ = fmt.Fprintf(w, `{"user":{"id":"u1","email":"me@example.com","displayName":"Me","authProvider":"workos"},"organizations":[{"id":%q,"slug":"personal","displayName":"Personal","role":"owner"},{"id":%q,"slug":"team-b","displayName":"Team B","role":"member"}]}`, cloudTestOrgA, cloudTestOrgB)
	case r.Method == http.MethodPost && r.URL.Path == orgPrefix+"/standalone-agents":
		w.WriteHeader(http.StatusCreated)
		_, _ = fmt.Fprintf(w, `{"project":{"id":"proj-1","orgId":%q,"displayName":"x","standalone":true},"session":%s}`, cloudTestOrgA, session("sess-1", false))
	case r.Method == http.MethodGet && r.URL.Path == orgPrefix+"/sessions":
		cursor := r.URL.Query().Get("cursor")
		start := 0
		if cursor != "" {
			_, _ = fmt.Sscanf(cursor, "c%d", &start)
		}
		end := min(start+2, len(f.sessions))
		items := []string{}
		for _, id := range f.sessions[start:end] {
			items = append(items, session(id, true))
		}
		next := ""
		if end < len(f.sessions) {
			next = fmt.Sprintf(`,"nextCursor":"c%d"`, end)
		}
		_, _ = fmt.Fprintf(w, `{"items":[%s],"page":{"hasMore":%t%s}}`, strings.Join(items, ","), next != "", next)
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, orgPrefix+"/sessions/"):
		f.pollsToStart--
		_, _ = fmt.Fprintf(w, `{"session":%s}`, session(strings.TrimPrefix(r.URL.Path, orgPrefix+"/sessions/"), f.pollsToStart <= 0))
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"event":{"type":"user_message","text":"hi"}}`)
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, orgPrefix+"/sessions/"):
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"session":{"id":"sess-1","desiredState":"deleted"}}`)
	default:
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"error":"not_found","code":"not_found","message":"No such route.","requestId":"req_404"}`)
	}
}

func (f *cloudFixture) savedAuth() cloudCLIAuth {
	f.t.Helper()
	auth, err := loadCloudAuth()
	if err != nil {
		f.t.Fatal(err)
	}
	return auth
}

func (f *cloudFixture) lastRequest() (*http.Request, map[string]any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requests[len(f.requests)-1], f.bodies[len(f.bodies)-1]
}

func TestCloudLoginKeepsTheSignInWhenTheOrgIsUnknown(t *testing.T) {
	f := newCloudFixture(t)
	_, _, err := f.run("login", "--cloud-url", f.cloud.URL, "--org", "nope")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), `no organization "nope" on your account`) {
		t.Fatalf("err = %v", err)
	}
	if auth := f.savedAuth(); auth.AccessToken != f.deviceToken || auth.ActiveOrgID != cloudTestOrgA {
		t.Fatalf("saved sign-in = %+v", auth)
	}
}

func TestCloudLoginSavesARenewableSignInOnlyTheUserCanRead(t *testing.T) {
	f := newCloudFixture(t)
	out, _, err := f.run("login", "--cloud-url", f.cloud.URL+"/", "--org", "team-b")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "user_code=ABCD-EFGH", "Signed in as me@example.com", "Active organization: Team B ("+cloudTestOrgB+")")
	if strings.Contains(out, "refresh-1") || strings.Contains(out, f.deviceToken) {
		t.Fatalf("output leaks a credential: %q", out)
	}
	auth := f.savedAuth()
	if auth.CloudURL != f.cloud.URL || auth.RefreshToken != "refresh-1" || auth.AccessToken != f.deviceToken || auth.ActiveOrgID != cloudTestOrgB || auth.ClientID != defaultWorkOSClientID {
		t.Fatalf("saved sign-in = %+v", auth)
	}
	path, _ := cloudAuthPath()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("sign-in file mode = %o, want 600", mode)
	}
	if filepath.Base(path) != "cloud-cli-auth.json" {
		t.Fatalf("sign-in file = %s", path)
	}

	out, _, err = f.run("whoami")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "User: me@example.com", "Organization: Team B", f.cloud.URL)

	out, _, err = f.run("org", "use", "personal")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Active organization: Personal")
	if f.savedAuth().ActiveOrgID != cloudTestOrgA {
		t.Fatal("org use did not save the active organization")
	}
	out, _, err = f.run("org", "ls", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var orgs []map[string]any
	if err := json.Unmarshal([]byte(out), &orgs); err != nil || len(orgs) != 2 {
		t.Fatalf("org ls --json = %q (%v)", out, err)
	}

	out, _, err = f.run("logout")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Signed out")
	if _, err := loadCloudAuth(); !errors.Is(err, errCloudSignedOut) {
		t.Fatalf("after logout loadCloudAuth err = %v", err)
	}
	if _, _, err := f.run("whoami"); !errors.Is(err, errCloudSignedOut) {
		t.Fatalf("whoami after logout err = %v, want signed out", err)
	}
}

func TestCloudLoginJSONKeepsPromptsOffStdout(t *testing.T) {
	f := newCloudFixture(t)
	out, errOut, err := f.run("login", "--cloud-url", f.cloud.URL, "--json")
	if err != nil {
		t.Fatal(err)
	}
	var who cloudWhoamiOutput
	if err := json.Unmarshal([]byte(out), &who); err != nil {
		t.Fatalf("stdout %q is not JSON: %v", out, err)
	}
	if who.ActiveOrgID != cloudTestOrgA || who.User.Email != "me@example.com" {
		t.Fatalf("login --json = %+v, want the first org active", who)
	}
	wantOutput(t, errOut, "ABCD-EFGH")
}

func TestCloudRefreshesAnExpiringTokenAndSavesTheRotatedOne(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.clock.now = f.clock.now.Add(time.Hour - 30*time.Second) // inside the refresh margin
	f.sessions = []string{"s1"}
	if _, _, err := f.run("session", "ls"); err != nil {
		t.Fatal(err)
	}
	if len(f.refreshes) != 1 || f.refreshes[0] != "refresh-1" {
		t.Fatalf("refreshes = %v, want one with refresh-1", f.refreshes)
	}
	auth := f.savedAuth()
	if auth.AccessToken != f.nextAccess || auth.RefreshToken != "refresh-2" {
		t.Fatalf("saved sign-in after refresh = %+v", auth)
	}
	req, _ := f.lastRequest()
	if req.Header.Get("Authorization") != "Bearer "+f.nextAccess {
		t.Fatal("request did not use the refreshed token")
	}
	// The fresh token is used as-is; no second refresh.
	if _, _, err := f.run("session", "ls"); err != nil || len(f.refreshes) != 1 {
		t.Fatalf("second command: err=%v refreshes=%v", err, f.refreshes)
	}
}

func TestCloudSignedOutWhenTheRefreshTokenIsRefused(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.refreshAnswer = "invalid_grant"
	f.clock.now = f.clock.now.Add(2 * time.Hour)
	_, _, err := f.run("session", "ls")
	if err == nil || !strings.Contains(err.Error(), "ao cloud login") {
		t.Fatalf("err = %v, want a hint to log in again", err)
	}
}

func TestCloudRefusesToSendTheTokenToAnotherCloud(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the token was sent to another AO Cloud")
	}))
	defer other.Close()
	t.Setenv("AO_CLOUD_URL", other.URL)
	_, _, err := f.run("whoami")
	if err == nil || !strings.Contains(err.Error(), "signed in to "+f.cloud.URL) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	if _, _, err := f.run("whoami", "--cloud-url", "http://example.com"); err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatalf("plain http to a remote host: err = %v", err)
	}
}

func TestCloudAgentSpawnStartsAStandaloneAgent(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	out, _, err := f.run("agent", "spawn", "--harness", "claude-code", "--model", "claude-opus", "--effort", "high",
		"--approval-mode", "auto", "--provider", "e2b", "Summarize", "the  release\nnotes please")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `Started standalone agent "Summarize the release"`, "project: proj-1", "session: sess-1")
	req, body := f.lastRequest()
	if req.URL.Path != "/api/cloud/v1/orgs/"+cloudTestOrgA+"/standalone-agents" {
		t.Fatalf("path = %s", req.URL.Path)
	}
	if _, err := uuid.Parse(req.Header.Get("Idempotency-Key")); err != nil {
		t.Fatalf("Idempotency-Key = %q, want a UUID", req.Header.Get("Idempotency-Key"))
	}
	want := map[string]any{
		"harness": "claude-code", "displayName": "Summarize the release", "prompt": "Summarize the  release\nnotes please",
		"model": "claude-opus", "reasoningEffort": "high", "approvalMode": "auto", "provider": "e2b",
	}
	if len(body) != len(want) {
		t.Fatalf("body = %v, want %v", body, want)
	}
	for k, v := range want {
		if body[k] != v {
			t.Fatalf("body[%s] = %v, want %v", k, body[k], v)
		}
	}
}

func TestCloudAgentSpawnWaitsForTheSessionAndPrintsJSON(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.pollsToStart = 3
	out, _, err := f.run("agent", "spawn", "--harness", "codex", "--name", "My agent", "--wait", "--json", "--org", cloudTestOrgA, "do it")
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Project map[string]any `json:"project"`
		Session map[string]any `json:"session"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("stdout %q is not JSON: %v", out, err)
	}
	if got.Project["id"] != "proj-1" || got.Session["id"] != "sess-1" || got.Session["runtimeConnected"] != true || got.Project["standalone"] != true {
		t.Fatalf("spawn --json = %s", out)
	}
	if f.pollsToStart > 0 {
		t.Fatalf("did not wait: %d polls left", f.pollsToStart)
	}
}

// A caller retrying after an uncertain failure reuses its key, so AO Cloud
// returns the first agent or message instead of making a second.
func TestCloudIdempotencyKeyCanBeReused(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	if _, _, err := f.run("agent", "spawn", "--harness", "codex", "--idempotency-key", "retry-1", "do it"); err != nil {
		t.Fatal(err)
	}
	if req, _ := f.lastRequest(); req.Header.Get("Idempotency-Key") != "retry-1" {
		t.Fatalf("spawn Idempotency-Key = %q, want retry-1", req.Header.Get("Idempotency-Key"))
	}
	if _, _, err := f.run("session", "send", "--idempotency-key", "retry-2", "sess-1", "hi"); err != nil {
		t.Fatal(err)
	}
	if req, _ := f.lastRequest(); req.Header.Get("Idempotency-Key") != "retry-2" {
		t.Fatalf("send Idempotency-Key = %q, want retry-2", req.Header.Get("Idempotency-Key"))
	}
}

// With --json, a failed --wait still prints the ids of the agent it made.
func TestCloudAgentSpawnWaitFailurePrintsTheIDs(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.pollsToStart = 1 << 30 // never connects
	out, _, err := f.run("agent", "spawn", "--harness", "codex", "--wait", "--json", "do it")
	if err == nil || !strings.Contains(err.Error(), "not running") {
		t.Fatalf("err = %v, want a wait timeout", err)
	}
	var got struct {
		Project map[string]any `json:"project"`
		Session map[string]any `json:"session"`
	}
	if jsonErr := json.Unmarshal([]byte(out), &got); jsonErr != nil || got.Project["id"] != "proj-1" || got.Session["id"] != "sess-1" {
		t.Fatalf("stdout = %q (%v), want the created ids", out, jsonErr)
	}
}

func TestCloudAgentSpawnNeedsAHarnessAndAPrompt(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	if _, _, err := f.run("agent", "spawn", "hello"); err == nil || !strings.Contains(err.Error(), "harness") {
		t.Fatalf("no --harness: err = %v", err)
	}
	if _, _, err := f.run("agent", "spawn", "--harness", "codex"); err == nil {
		t.Fatal("no prompt: want an error")
	}
}

func TestCloudSessionCommands(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.sessions = []string{"s1", "s2", "s3", "s4", "s5"}

	out, _, err := f.run("session", "ls", "--limit", "3", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var listed []map[string]any
	if err := json.Unmarshal([]byte(out), &listed); err != nil || len(listed) != 3 || listed[2]["id"] != "s3" {
		t.Fatalf("session ls --limit 3 = %s (%v)", out, err)
	}
	out, _, err = f.run("session", "ls", "--limit", "0")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "ID", "s1", "s5", "claude-code")

	out, _, err = f.run("session", "get", "sess-9")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Session:   sess-9", "Harness:   claude-code")

	out, _, err = f.run("session", "send", "sess-9", "hello", "there")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Sent to sess-9")
	req, body := f.lastRequest()
	if req.Method != http.MethodPost || !strings.HasSuffix(req.URL.Path, "/sessions/sess-9/messages") || body["text"] != "hello there" || req.Header.Get("Idempotency-Key") == "" {
		t.Fatalf("send = %s %s %v", req.Method, req.URL.Path, body)
	}

	out, _, err = f.run("session", "kill", "sess-1", "--json")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"desiredState": "deleted"`)
	req, _ = f.lastRequest()
	if req.Method != http.MethodDelete {
		t.Fatalf("kill method = %s", req.Method)
	}

	_, _, err = f.run("session", "get", "missing", "--org", "nope")
	if err == nil || !strings.Contains(err.Error(), `organization "nope"`) {
		t.Fatalf("unknown org slug: err = %v", err)
	}
}

// A redirect off the signed-in origin is refused, so the token never follows
// it: Go would keep Authorization on a redirect to another port of the host.
func TestCloudRefusesRedirectsOffTheSignedInOrigin(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("the redirect was followed to another origin (Authorization %q)", r.Header.Get("Authorization"))
	}))
	defer other.Close()
	f.redirectTo = other.URL
	_, _, err := f.run("whoami")
	if err == nil || !strings.Contains(err.Error(), "refused a redirect") {
		t.Fatalf("err = %v, want a refused redirect", err)
	}
}

// Login reads the account with the token it was just given, even one inside
// the refresh margin, rather than a saved sign-in.
func TestCloudLoginUsesTheNewTokenNearItsExpiry(t *testing.T) {
	f := newCloudFixture(t)
	f.deviceToken = fakeJWT("access-short", f.clock.now.Add(5*time.Minute))
	f.validTokens[f.deviceToken] = true
	// The device poll advances the fake clock to inside the 60s margin.
	f.clock.now = f.clock.now.Add(5*time.Minute - 40*time.Second)
	f.login()
	if f.savedAuth().AccessToken != f.deviceToken {
		t.Fatal("login did not save the new sign-in")
	}
}

func TestCloudLogoutRefusesAnotherCloudURL(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	_, _, err := f.run("logout", "--cloud-url", "https://other.example")
	if err == nil || !strings.Contains(err.Error(), "nothing was signed out") {
		t.Fatalf("err = %v, want a refusal", err)
	}
	if _, err := loadCloudAuth(); err != nil {
		t.Fatalf("the sign-in was deleted: %v", err)
	}
}

func TestCloudSessionListRejectsANegativeLimit(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	var usage usageError
	if _, _, err := f.run("session", "ls", "--limit", "-1"); !errors.As(err, &usage) {
		t.Fatalf("err = %v, want a usage error", err)
	}
}

// A spawn into another organization prints a follow-up that names it.
func TestCloudAgentSpawnFollowUpNamesTheOrg(t *testing.T) {
	f := newCloudFixture(t)
	f.login("--org", "team-b")
	out, _, err := f.run("agent", "spawn", "--harness", "codex", "--org", "personal", "do it")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "ao cloud session get --org "+cloudTestOrgA+" sess-1")
}

// A sign-in replaced by another account mid-command is not adopted.
func TestCloudRefreshRefusesAnotherAccountsSignIn(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	stale := f.savedAuth()
	other := stale
	other.UserID = "user_2"
	if err := saveCloudAuth(other); err != nil {
		t.Fatal(err)
	}
	f.clock.now = f.clock.now.Add(time.Hour) // inside the margin
	c := &commandContext{deps: f.deps}
	if _, err := c.cloudAccessToken(t.Context(), &stale); err == nil || !strings.Contains(err.Error(), "signed in again") {
		t.Fatalf("err = %v, want a refusal", err)
	}
}

func TestCloudErrorsCarryTheRequestIDAndLoginHint(t *testing.T) {
	f := newCloudFixture(t)
	f.login()
	f.validTokens = map[string]bool{}
	_, _, err := f.run("session", "ls")
	if err == nil {
		t.Fatal("want an error")
	}
	for _, part := range []string{"401", "request id: req_401", "ao cloud login"} {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("error %q missing %q", err, part)
		}
	}
}

func TestDefaultCloudDisplayName(t *testing.T) {
	long := strings.Repeat("word ", 30)
	cases := map[string]string{
		"\n\n  Fix   the bug \nmore": "Fix the bug",
		"   ":                        "Standalone agent",
		long:                         strings.TrimSpace(long[:59]) + "…",
	}
	for prompt, want := range cases {
		if got := defaultCloudDisplayName(prompt); got != want {
			t.Errorf("defaultCloudDisplayName(%q) = %q, want %q", prompt, got, want)
		}
	}
}
