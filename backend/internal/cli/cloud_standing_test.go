package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// Tests for #299's security review contract: sudo mode's route list, the
// WorkOS standing check (401 ends a sign-in, 503 keeps it) and
// ORG_ADMIN_REQUIRED for a project's admin-only settings.

// Sudo mode covers exactly AO Cloud's four routes; revoking a key is not one.
func TestCloudReauthRoutesAreAOCloudsList(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{http.MethodPost, orgBase + "/service-keys", true},
		{http.MethodPut, orgBase + "/limits", true},
		{http.MethodPost, orgBase + "/invitations", true},
		{http.MethodPatch, orgBase + "/members/user_01ABC", true},
		{http.MethodDelete, orgBase + "/service-keys/" + fakeKeyID, false},
		{http.MethodGet, orgBase + "/limits", false},
		{http.MethodPatch, orgBase + "/projects/" + fakeProjectID + "/settings", false},
	} {
		if _, got := reauthAction(tc.method, tc.path+"?x=1"); got != tc.want {
			t.Errorf("%s %s: sudo = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

// Changing limits re-confirms and retries with the fresh WorkOS token, as
// creating a key does; a REAUTH_REQUIRED on another route starts no sign-in.
func TestCloudReauthOnLimitsAndNowhereElse(t *testing.T) {
	f := signedIn(t)
	fakeWorkOS(t)
	asInteractive(t)
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	f.refuseUnlessFresh("PUT "+orgBase+"/limits", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{"maxActiveSessions": 2, "maxSessionMinutesPerDay": nil})
	})
	_, errOut, err := runCloud(t, "cloud", "limits", "set", "--max-sessions", "2")
	if err != nil || !strings.Contains(errOut, "Changing the organization's limits needs you to confirm your sign-in.") ||
		f.last("PUT", orgBase+"/limits").Auth != "Bearer workos-access" {
		t.Fatalf("limits: err %v, stderr %q", err, errOut)
	}
	f.route("DELETE "+orgBase+"/service-keys/"+fakeKeyID, func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusForbidden, reauthRequiredCode, nil)
	})
	_, errOut, err = runCloud(t, "cloud", "key", "revoke", fakeKeyID)
	if ExitCode(err) != exitNeedsInput || strings.Contains(errOut, "confirm your sign-in") || f.count("DELETE", orgBase+"/service-keys/"+fakeKeyID) != 1 {
		t.Fatalf("revoke: exit %d, err %v, stderr %q", ExitCode(err), err, errOut)
	}
}

// 503 authentication_unavailable: a retryable message, exit 1, and the
// saved sign-in stays exactly as it was, on a call, a refresh and a login.
func TestCloudAuthUnavailableKeepsTheSignIn(t *testing.T) {
	f := signedIn(t)
	_, before := readSavedCloudAuth(t)
	f.mu.Lock()
	f.authUnavailable = true
	f.mu.Unlock()
	check := func(name string, err error) {
		t.Helper()
		if ExitCode(err) != 1 || !strings.Contains(err.Error(), "Orchestrator Cloud can't confirm your sign-in right now; try again shortly") {
			t.Fatalf("%s: exit %d, err %v", name, ExitCode(err), err)
		}
		if _, after := readSavedCloudAuth(t); after != before {
			t.Fatalf("%s: the saved sign-in changed", name)
		}
	}
	_, _, err := runCloud(t, "cloud", "project", "ls")
	check("call", err)

	// An access token near its expiry is refreshed first.
	auth, _ := readSavedCloudAuth(t)
	auth.AccessTokenExpiresAt = time.Now().Add(-time.Minute)
	if err := saveCloudAuth(auth); err != nil {
		t.Fatal(err)
	}
	_, before = readSavedCloudAuth(t)
	_, _, err = runCloud(t, "cloud", "project", "ls")
	check("refresh", err)
	if f.count("POST", "/api/cloud/v1/auth/cli/refresh") == 0 {
		t.Fatal("no refresh was tried")
	}

	// A login whose exchange cannot be confirmed saves nothing either.
	g, _ := cloudEnv(t)
	g.exchangeStatus, g.exchangeCode = http.StatusServiceUnavailable, authUnavailableCode
	fakeWorkOS(t)
	_, _, err = runCloud(t, "cloud", "login")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "try again shortly") || !strings.Contains(err.Error(), "nothing was saved") {
		t.Fatalf("login: exit %d, err %v", ExitCode(err), err)
	}
	if _, err := loadCloudAuth(); err == nil {
		t.Fatal("a sign-in was saved")
	}
}

// 401 after the standing check (removed from the organization, WorkOS
// session revoked): the sign-in has ended, exit 3, run `ao cloud login`.
func TestCloudEndedSignInAsksToSignInAgain(t *testing.T) {
	f := signedIn(t)
	f.mu.Lock()
	f.access, f.refresh = "", ""
	f.mu.Unlock()
	_, _, err := runCloud(t, "cloud", "project", "ls")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "run `ao cloud login`") || !strings.Contains(err.Error(), "TOKEN_INVALID") {
		t.Fatalf("CLI sign-in: exit %d, err %v", ExitCode(err), err)
	}

	// A key whose creator left answers 401 too.
	f.mu.Lock()
	f.serviceKey = ""
	f.mu.Unlock()
	t.Setenv(cloudAPIKeyEnv, fakeServiceKy)
	_, _, err = runCloud(t, "cloud", "project", "ls")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "no longer an owner or admin") {
		t.Fatalf("key: exit %d, err %v", ExitCode(err), err)
	}
}

// `ao cloud project setup set` as a member, or with a key, shows AO Cloud's
// ORG_ADMIN_REQUIRED words first and who can make the change (exit 3).
func TestCloudProjectSetupSetShowsOrgAdminRequired(t *testing.T) {
	const member = "Only organization owners and admins can change a project's Setup and Cleanup commands, agent rules, repositories, start folder, working folder or issue intake."
	const key = "A service key acts with member rights, so it can't change a project's Setup and Cleanup commands, agent rules, repositories, start folder, working folder or issue intake. An organization owner or admin can, signed in."
	refuse := func(message string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			writeFakeJSON(w, http.StatusForbidden, map[string]any{"error": "org_admin_required", "code": orgAdminRequiredCode, "message": message, "requestId": "req-9"})
		}
	}
	f := signedIn(t)
	f.route("PATCH "+orgBase+"/projects/"+fakeProjectID+"/settings", refuse(member))
	f.route("PATCH /api/cloud/v1/orgs/"+fakeOrg2ID+"/projects/"+fakeProjectID+"/settings", refuse(key))

	_, _, err := runCloud(t, "cloud", "project", "setup", "set", fakeProjectID, "--setup", "npm ci")
	if ExitCode(err) != exitNeedsInput || !strings.HasPrefix(err.Error(), member) ||
		!strings.Contains(err.Error(), "Ask an owner or admin to make it") || !strings.HasSuffix(err.Error(), "(ORG_ADMIN_REQUIRED, request id req-9)") {
		t.Fatalf("member: exit %d, err %q", ExitCode(err), err)
	}

	t.Setenv(cloudAPIKeyEnv, fakeServiceKy)
	_, _, err = runCloud(t, "cloud", "project", "setup", "set", fakeProjectID, "--setup", "npm ci")
	if ExitCode(err) != exitNeedsInput || !strings.HasPrefix(err.Error(), key) || !strings.Contains(err.Error(), "Run it without "+cloudAPIKeyEnv) {
		t.Fatalf("key: exit %d, err %q", ExitCode(err), err)
	}

	// --json keeps AO Cloud's code.
	_, _, err = executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, "cloud", "project", "setup", "set", fakeProjectID, "--setup", "npm ci", "--json")
	var got struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	if json.Unmarshal([]byte(err.Error()), &got) != nil || got.Error.Code != orgAdminRequiredCode || !strings.HasPrefix(got.Error.Message, key) {
		t.Fatalf("--json: %v", err)
	}
}

// A WorkOS sign-in (where CLI tokens are off) that WorkOS no longer renews
// has ended too: exit 3, run `ao cloud login`.
func TestCloudEndedWorkOSSignInAsksToSignInAgain(t *testing.T) {
	f, _ := cloudEnv(t)
	f.cliAuth = false
	fakeWorkOS(t)
	clock := &fakeClock{}
	deps := clock.deps()
	deps.ProcessAlive = func(int) bool { return false }
	if err := saveCloudAuth(cloudCLIAuth{CloudURL: f.srv.URL, ClientID: defaultWorkOSClientID, AccessToken: fakeJWT("old", clock.now.Add(30*time.Second)),
		RefreshToken: "workos-refresh-revoked", UserID: "user_01ABC", UserEmail: "me@example.com", ActiveOrgID: fakeOrgID}); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLI(t, deps, "cloud", "limits", "get")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "invalid_grant") || !strings.Contains(err.Error(), "run `ao cloud login`") {
		t.Fatalf("exit %d, err %v", ExitCode(err), err)
	}
}
