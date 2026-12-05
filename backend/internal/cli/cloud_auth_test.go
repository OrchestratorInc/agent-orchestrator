package cli

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeWorkOSState answers the device sign-in and refresh grants with
// "workos-access", the WorkOS token the fake cloud accepts.
type fakeWorkOSState struct {
	mu        sync.Mutex
	refresh   string
	refreshes int
	access    string
}

func fakeWorkOS(t *testing.T) *fakeWorkOSState {
	t.Helper()
	state := &fakeWorkOSState{refresh: "workos-refresh-1", access: "workos-access"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state.mu.Lock()
		defer state.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/user_management/authorize/device":
			_, _ = io.WriteString(w, `{"device_code":"dev-1","user_code":"ABCD-EFGH","verification_uri_complete":"https://auth.example/device?user_code=ABCD-EFGH","expires_in":60,"interval":1}`)
		case "/user_management/authenticate":
			_ = r.ParseForm()
			if r.Form.Get("grant_type") == "refresh_token" {
				if r.Form.Get("refresh_token") != state.refresh {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
					return
				}
				state.refreshes++
				state.refresh = "workos-refresh-" + string(rune('1'+state.refreshes))
			}
			_, _ = io.WriteString(w, `{"access_token":"`+state.access+`","refresh_token":"`+state.refresh+`","user":{"id":"user_01ABC","email":"me@example.com"}}`)
		}
	}))
	t.Cleanup(srv.Close)
	previous := workOSAPIBase
	workOSAPIBase = srv.URL
	t.Cleanup(func() { workOSAPIBase = previous })
	return state
}

// readSavedCloudAuth reads the `ao cloud` sign-in and its raw file, checking
// that only the user can read it.
func readSavedCloudAuth(t *testing.T) (cloudCLIAuth, string) {
	t.Helper()
	path, err := cloudAuthPath()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("sign-in file mode = %v, want 0600", info.Mode().Perm())
	}
	auth, err := loadCloudAuth()
	if err != nil {
		t.Fatal(err)
	}
	return auth, string(raw)
}

func TestCloudLoginExchangesForCLITokensAndStoresOnlyThem(t *testing.T) {
	f, _ := cloudEnv(t)
	fakeWorkOS(t)
	out, _, err := runCloud(t, "cloud", "login")
	if err != nil {
		t.Fatalf("login: %v\n%s", err, out)
	}
	exchange := f.last("POST", "/api/cloud/v1/auth/cli/token")
	if exchange.Auth != "Bearer workos-access" {
		t.Fatalf("exchange bearer = %q, want the WorkOS access token", exchange.Auth)
	}
	body := exchange.json(t)
	if body["deviceName"] == "" || body["clientVersion"] != Version || len(body) != 2 {
		t.Fatalf("exchange body = %v", body)
	}
	if got := f.last("GET", "/api/cloud/v1/me").Auth; got != "Bearer aoc_access1" {
		t.Fatalf("/me read with %q, want the CLI access token", got)
	}
	auth, raw := readSavedCloudAuth(t)
	if !auth.cliTokens() || auth.Version != cliCloudLoginVersion || auth.AccessToken != "aoc_access1" || auth.CLIRefreshToken != "aor_refresh1" || auth.ActiveOrgID != fakeOrgID {
		t.Fatalf("saved sign-in = %+v", auth)
	}
	if strings.Contains(raw, "workos-refresh") || strings.Contains(raw, "workos-access") || auth.RefreshToken != "" {
		t.Fatalf("the sign-in file keeps a WorkOS token: %s", raw)
	}
	if strings.Contains(out, "aoc_") || strings.Contains(out, "aor_") || strings.Contains(out, "cannot be renewed") {
		t.Fatalf("login output = %q", out)
	}
}

func TestCloudLoginFallsBackToWorkOSWhenCLIAuthIsDisabled(t *testing.T) {
	f, _ := cloudEnv(t)
	f.cliAuth = false
	fakeWorkOS(t)
	if out, _, err := runCloud(t, "cloud", "login"); err != nil {
		t.Fatalf("login: %v\n%s", err, out)
	}
	auth, _ := readSavedCloudAuth(t)
	if auth.cliTokens() || auth.RefreshToken != "workos-refresh-1" || auth.AccessToken != "workos-access" || auth.CLIAuthCheckedAt.IsZero() {
		t.Fatalf("saved sign-in = %+v, want the WorkOS sign-in kept", auth)
	}
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if out, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatalf("limits get: %v\n%s", err, out)
	}
	if got := f.last("GET", orgBase+"/limits").Auth; got != "Bearer workos-access" {
		t.Fatalf("bearer = %q, want the WorkOS token", got)
	}
	if n := f.count("POST", "/api/cloud/v1/auth/cli/token"); n != 1 {
		t.Fatalf("exchange asked %d times, want once", n)
	}
}

// A WorkOS sign-in (the file `ao cloud login` wrote before CLI tokens) moves
// to CLI tokens at its next refresh.
func TestCloudWorkOSSignInMigratesToCLITokens(t *testing.T) {
	f, _ := cloudEnv(t)
	workos := fakeWorkOS(t)
	clock := &fakeClock{}
	deps := clock.deps()
	deps.ProcessAlive = func(int) bool { return false }
	if err := saveCloudAuth(cloudCLIAuth{CloudURL: f.srv.URL, ClientID: defaultWorkOSClientID, AccessToken: fakeJWT("old", clock.now.Add(30*time.Second)),
		RefreshToken: "workos-refresh-1", UserID: "user_01ABC", UserEmail: "me@example.com", ActiveOrgID: fakeOrgID}); err != nil {
		t.Fatal(err)
	}
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if out, _, err := executeCLI(t, deps, "cloud", "limits", "get"); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if workos.refreshes != 1 || f.exchanges != 1 {
		t.Fatalf("WorkOS refreshes = %d, exchanges = %d", workos.refreshes, f.exchanges)
	}
	if got := f.last("GET", orgBase+"/limits").Auth; got != "Bearer aoc_access1" {
		t.Fatalf("bearer = %q, want the new CLI token", got)
	}
	auth, raw := readSavedCloudAuth(t)
	if !auth.cliTokens() || strings.Contains(raw, "workos-refresh") {
		t.Fatalf("not migrated: %s", raw)
	}
}

func TestCloudExpiringCLITokenIsRefreshedAndRotated(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	auth, _ := readSavedCloudAuth(t)
	auth.AccessTokenExpiresAt = time.Now().Add(30 * time.Second)
	if err := saveCloudAuth(auth); err != nil {
		t.Fatal(err)
	}
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	refresh := f.last("POST", "/api/cloud/v1/auth/cli/refresh")
	if refresh.Auth != "" || refresh.json(t)["refreshToken"] != "aor_refresh1" {
		t.Fatalf("refresh = %+v %s", refresh, refresh.Body)
	}
	if got := f.last("GET", orgBase+"/limits").Auth; got != "Bearer aoc_access2" {
		t.Fatalf("limits bearer = %q, want the rotated token", got)
	}
	saved, _ := readSavedCloudAuth(t)
	if saved.CLIRefreshToken != "aor_refresh2" || saved.AccessToken != "aoc_access2" {
		t.Fatalf("rotated tokens not saved: %+v", saved)
	}
}

func TestCloudRefusedTokenIsRefreshedOnceAndRetried(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	f.mu.Lock()
	f.access = "aoc_revoked_elsewhere"
	f.mu.Unlock()
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": 3, "maxSessionMinutesPerDay": nil})
	out, _, err := runCloud(t, "cloud", "limits", "get")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if f.refreshes != 1 || f.count("GET", orgBase+"/limits") != 2 {
		t.Fatalf("refreshes = %d, calls = %v", f.refreshes, f.paths())
	}
	wantOutput(t, out, "Sessions at once:", "3", "none")
}

func TestCloudReusedRefreshTokenNeedsASignIn(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	auth, _ := readSavedCloudAuth(t)
	// Another copy of the sign-in already rotated this refresh token.
	f.mu.Lock()
	f.rotated[auth.CLIRefreshToken] = true
	f.refresh = "aor_someone_else"
	f.mu.Unlock()
	auth.AccessTokenExpiresAt = time.Now()
	if err := saveCloudAuth(auth); err != nil {
		t.Fatal(err)
	}
	_, _, err := runCloud(t, "cloud", "limits", "get")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "ao cloud login") || !strings.Contains(err.Error(), "REFRESH_TOKEN_REUSED") {
		t.Fatalf("err = %v (exit %d), want exit 3 asking to sign in", err, ExitCode(err))
	}
}

func TestCloudNotSignedInNeedsTheUser(t *testing.T) {
	cloudEnv(t)
	_, _, err := runCloud(t, "cloud", "session", "ls")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "ao cloud login") || !strings.Contains(err.Error(), cloudAPIKeyEnv) {
		t.Fatalf("err = %v (exit %d)", err, ExitCode(err))
	}
}

func TestCloudAPIKeyWinsOverTheStoredSignIn(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	t.Setenv(cloudAPIKeyEnv, fakeServiceKy)
	f.json("GET /api/cloud/v1/orgs/"+fakeOrg2ID+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": 60})
	out, _, err := runCloud(t, "cloud", "limits", "get", "--json")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	// The key's organization, not the signed-in user's pick.
	if got := f.last("GET", "/api/cloud/v1/orgs/"+fakeOrg2ID+"/limits").Auth; got != "Bearer "+fakeServiceKy {
		t.Fatalf("bearer = %q", got)
	}
	if f.refreshes != 0 {
		t.Fatal("a service key run refreshed the stored sign-in")
	}
	out, _, err = runCloud(t, "cloud", "whoami", "--json")
	var who cloudWhoamiOutput
	if err != nil || json.Unmarshal([]byte(out), &who) != nil || who.AuthKind != authKindServiceKey || who.ServiceKey == nil || who.ServiceKey.ID != fakeKeyID || who.ActiveOrgID != fakeOrg2ID {
		t.Fatalf("whoami with a key = %s (%v)", out, err)
	}
	if out, _, err = runCloud(t, "cloud", "login"); err != nil || !strings.Contains(out, "service key ci") {
		t.Fatalf("login with a key = %q (%v)", out, err)
	}
	if _, _, err := runCloud(t, "cloud", "org", "use", "acme"); ExitCode(err) != 2 {
		t.Fatalf("org use with a key: exit %d (%v)", ExitCode(err), err)
	}
	t.Setenv(cloudAPIKeyEnv, "ghp_notakey")
	if _, _, err := runCloud(t, "cloud", "limits", "get"); ExitCode(err) != 2 {
		t.Fatalf("a non-service-key AO_API_KEY: err = %v (exit %d), want 2", err, ExitCode(err))
	}
	t.Setenv(cloudAPIKeyEnv, "aok_revoked")
	if _, _, err := runCloud(t, "cloud", "limits", "get"); ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), cloudAPIKeyEnv) {
		t.Fatalf("a refused key: err = %v (exit %d), want 3", err, ExitCode(err))
	}
}

func TestCloudLogoutRevokesTheSignIn(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	out, _, err := runCloud(t, "cloud", "logout")
	if err != nil {
		t.Fatal(err)
	}
	if len(f.revoked) != 1 || f.revoked[0] != "aor_refresh1" {
		t.Fatalf("revoked = %v", f.revoked)
	}
	if _, err := loadCloudAuth(); !errors.Is(err, errCloudSignedOut) {
		t.Fatalf("sign-in still saved: %v", err)
	}
	wantOutput(t, out, "Signed out of Orchestrator Cloud.")
}

func TestCloudWhoamiSaysHowTheCLISignedIn(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	out, _, err := runCloud(t, "cloud", "whoami", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var who cloudWhoamiOutput
	if err := json.Unmarshal([]byte(out), &who); err != nil || who.AuthKind != authKindCLIToken || who.ActiveOrgID != fakeOrgID || who.SignInExpiresAt == "" {
		t.Fatalf("whoami = %s (%v)", out, err)
	}
	if out, _, err = runCloud(t, "cloud", "whoami"); err != nil || !strings.Contains(out, "Signed in with: a CLI sign-in") {
		t.Fatalf("whoami = %q (%v)", out, err)
	}
}

func TestCloudRequestsIdentifyTheCLI(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	auth, _ := readSavedCloudAuth(t)
	auth.AccessTokenExpiresAt = time.Now()
	_ = saveCloudAuth(auth)
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	if len(f.requests) < 2 {
		t.Fatalf("requests = %v", f.paths())
	}
	for _, r := range f.requests {
		if r.Header.Get("X-AO-Client") != "cli" || r.Header.Get("X-AO-Client-Version") != Version ||
			!strings.HasPrefix(r.Header.Get("User-Agent"), "ao-cli/"+Version+" (") {
			t.Fatalf("%s %s headers = %v", r.Method, r.Path, r.Header)
		}
		switch r.Header.Get("X-AO-Client-Context") {
		case "interactive", "ci", "agent", "script":
		default:
			t.Fatalf("%s %s context = %q", r.Method, r.Path, r.Header.Get("X-AO-Client-Context"))
		}
	}
}

func TestClientContextDetection(t *testing.T) {
	env := func(pairs ...string) func(string) string {
		m := map[string]string{}
		for i := 0; i+1 < len(pairs); i += 2 {
			m[pairs[i]] = pairs[i+1]
		}
		return func(k string) string { return m[k] }
	}
	for name, tc := range map[string]struct {
		getenv func(string) string
		tty    bool
		want   string
	}{
		"ci":                 {env("CI", "true"), true, "ci"},
		"github actions":     {env("GITHUB_ACTIONS", "true"), false, "ci"},
		"buildkite":          {env("BUILDKITE", "true"), true, "ci"},
		"CI=false":           {env("CI", "false"), true, "interactive"},
		"ao session":         {env("AO_SESSION_ID", "proj-12"), true, "agent"},
		"claude code":        {env("CLAUDECODE", "1"), true, "agent"},
		"no terminal":        {env(), false, "script"},
		"person at terminal": {env(), true, "interactive"},
	} {
		if got := cloudClientContext(tc.getenv, tc.tty); got != tc.want {
			t.Errorf("%s: context = %q, want %q", name, got, tc.want)
		}
	}
}

// The CLI's TLS keeps Go's default key exchange, whose first choice is the
// hybrid post-quantum X25519MLKEM768.
func TestCloudTLSKeepsPostQuantumKeyExchange(t *testing.T) {
	cfg := cloudTLSConfig()
	if cfg.CurvePreferences != nil {
		t.Fatalf("CurvePreferences = %v: setting it drops Go's default X25519MLKEM768", cfg.CurvePreferences)
	}
	var negotiated tls.CurveID
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		negotiated = r.TLS.CurveID
	}))
	srv.TLS = &tls.Config{MinVersion: tls.VersionTLS13}
	srv.StartTLS()
	defer srv.Close()
	client := (&commandContext{}).cloudAPIClient(srv.URL, nil).HTTP
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	client.Transport.(*http.Transport).TLSClientConfig.RootCAs = pool
	res, err := client.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if negotiated != tls.X25519MLKEM768 {
		t.Fatalf("negotiated key exchange = %v, want X25519MLKEM768", negotiated)
	}
}

// An unknown --org keeps the sign-in just approved and exits 2 naming the
// organizations to choose from.
func TestCloudLoginWithAnUnknownOrgKeepsTheSignIn(t *testing.T) {
	f, _ := cloudEnv(t)
	fakeWorkOS(t)
	out, _, err := runCloud(t, "cloud", "login", "--org", "nope")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), `"nope"`) || !strings.Contains(err.Error(), "acme ("+fakeOrgID+")") || !strings.Contains(err.Error(), "mine ("+fakeOrg2ID+")") {
		t.Fatalf("login --org nope: exit %d, err %v", ExitCode(err), err)
	}
	auth, _ := readSavedCloudAuth(t)
	if !auth.cliTokens() || auth.ActiveOrgID != fakeOrgID {
		t.Fatalf("saved sign-in = %+v, want it kept with the first organization", auth)
	}
	wantOutput(t, out, "Active organization: Acme")
	// The sign-in works afterwards without signing in again.
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	if f.count("POST", "/api/cloud/v1/auth/cli/token") != 1 {
		t.Fatal("signed in twice")
	}
}
