package cli

import (
	"errors"
	"net/http"
	"strings"
	"testing"
)

// asInteractive makes the run look like a person at a terminal.
func asInteractive(t *testing.T) {
	t.Helper()
	previous := currentClientContext
	currentClientContext = func() string { return "interactive" }
	t.Cleanup(func() { currentClientContext = previous })
}

// refuseUnlessFresh answers a sensitive route 403 REAUTH_REQUIRED unless the
// bearer is a fresh WorkOS access token, as AO Cloud does in sudo mode.
func (f *fakeCloud) refuseUnlessFresh(key string, ok func(w http.ResponseWriter, r *http.Request)) {
	f.route(key, func(w http.ResponseWriter, r *http.Request) {
		if bearer(r) != f.workOSAccess {
			fakeError(w, http.StatusForbidden, reauthRequiredCode, nil)
			return
		}
		ok(w, r)
	})
}

func TestCloudSudoModeReconfirmsAndRetriesWithAFreshWorkOSToken(t *testing.T) {
	f := signedIn(t)
	fakeWorkOS(t)
	asInteractive(t)
	key := map[string]any{"id": fakeKeyID, "name": "ci", "last4": "cdef", "createdBy": "u-1", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": "2027-03-05T10:00:00Z"}
	f.refuseUnlessFresh("POST "+orgBase+"/service-keys", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusCreated, map[string]any{"key": key, "secret": fakeServiceKy})
	})
	_, before := readSavedCloudAuth(t)
	out, errOut, err := runCloud(t, "cloud", "key", "create", "--name", "ci")
	if err != nil {
		t.Fatalf("%v\nstderr: %s", err, errOut)
	}
	if out != fakeServiceKy+"\n" {
		t.Fatalf("stdout = %q, want only the secret", out)
	}
	if !strings.Contains(errOut, "Creating a service key needs you to confirm your sign-in.") || !strings.Contains(errOut, "ABCD-EFGH") {
		t.Fatalf("stderr = %q, want the reason and the device code", errOut)
	}
	if n := f.count("POST", orgBase+"/service-keys"); n != 2 {
		t.Fatalf("create sent %d times, want the refusal and one retry", n)
	}
	if got := f.last("POST", orgBase+"/service-keys").Auth; got != "Bearer workos-access" {
		t.Fatalf("retry bearer = %q, want the fresh WorkOS token", got)
	}
	// The fresh WorkOS token and its refresh token are never saved.
	_, after := readSavedCloudAuth(t)
	if after != before || strings.Contains(after, "workos-") {
		t.Fatalf("the sign-in file changed or keeps a WorkOS token: %s", after)
	}
}

func TestCloudSudoModeRefusesAnotherAccount(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	auth, _ := readSavedCloudAuth(t)
	auth.UserID = "user_SOMEONEELSE"
	if err := saveCloudAuth(auth); err != nil {
		t.Fatal(err)
	}
	fakeWorkOS(t)
	asInteractive(t)
	f.refuseUnlessFresh("PUT "+orgBase+"/limits", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{"maxActiveSessions": 1, "maxSessionMinutesPerDay": nil})
	})
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	_, _, err := runCloud(t, "cloud", "limits", "set", "--max-sessions", "1")
	if err == nil || !strings.Contains(err.Error(), "different account") || f.count("PUT", orgBase+"/limits") != 1 {
		t.Fatalf("err = %v, PUTs = %d; want a refusal and no retry", err, f.count("PUT", orgBase+"/limits"))
	}
}

func TestCloudSudoModeWithoutAPersonExits3(t *testing.T) {
	f := signedIn(t)
	f.refuseUnlessFresh("PUT "+orgBase+"/limits", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{})
	})
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	f.json("GET /api/cloud/v1/orgs/"+fakeOrg2ID+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	f.refuseUnlessFresh("PUT /api/cloud/v1/orgs/"+fakeOrg2ID+"/limits", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{})
	})
	previous := currentClientContext
	currentClientContext = func() string { return "script" }
	t.Cleanup(func() { currentClientContext = previous })
	_, _, err := runCloud(t, "cloud", "limits", "set", "--max-sessions", "1")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "at a terminal") || !strings.Contains(err.Error(), reauthRequiredCode) {
		t.Fatalf("no terminal: exit %d, err %v", ExitCode(err), err)
	}
	// A service key cannot confirm a sign-in, even at a terminal.
	asInteractive(t)
	t.Setenv(cloudAPIKeyEnv, fakeServiceKy)
	_, _, err = runCloud(t, "cloud", "limits", "set", "--max-sessions", "1")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "service key") {
		t.Fatalf("AO_API_KEY: exit %d, err %v", ExitCode(err), err)
	}
	if n := f.count("PUT", "/api/cloud/v1/orgs/"+fakeOrg2ID+"/limits"); n != 1 || f.count("PUT", orgBase+"/limits") != 1 {
		t.Fatalf("each refused change must be sent once, not retried: %d", n)
	}
}

// A failed exchange other than 404 CLI_AUTH_DISABLED stores nothing, not even
// the WorkOS sign-in, and says to try again.
func TestCloudLoginStoresNothingWhenTheExchangeFails(t *testing.T) {
	f, _ := cloudEnv(t)
	f.exchangeStatus = http.StatusServiceUnavailable
	fakeWorkOS(t)
	_, _, err := runCloud(t, "cloud", "login")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "nothing was saved") || !strings.Contains(err.Error(), "ao cloud login") {
		t.Fatalf("exit %d, err %v", ExitCode(err), err)
	}
	if _, err := loadCloudAuth(); !errors.Is(err, errCloudSignedOut) {
		t.Fatalf("a sign-in was saved: %v", err)
	}
}

// With --json, a refusal no person could confirm keeps AO Cloud's code.
func TestCloudSudoModeJSONErrorKeepsTheCode(t *testing.T) {
	f := signedIn(t)
	f.refuseUnlessFresh("POST "+orgBase+"/service-keys", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusCreated, map[string]any{})
	})
	previous := currentClientContext
	currentClientContext = func() string { return "script" }
	t.Cleanup(func() { currentClientContext = previous })
	out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, "cloud", "key", "create", "--name", "ci", "--json")
	if ExitCode(err) != exitNeedsInput || out != "" || !strings.Contains(err.Error(), `"code":"REAUTH_REQUIRED"`) || !strings.Contains(err.Error(), "confirm your sign-in") {
		t.Fatalf("exit %d, stdout %q, err %v", ExitCode(err), out, err)
	}
}
