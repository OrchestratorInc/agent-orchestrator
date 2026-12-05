package cli

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The CLI-only install runs no daemon: `ao login` then signs in to the AO
// Cloud a daemon here would use (the build's default, which
// AO_CLOUD_CONTROL_PLANE_URL overrides), and `ao hosts` still works.
func TestLoginWithoutADaemonUsesTheBuildsAOCloud(t *testing.T) {
	setConfigEnv(t)
	f := &linkFixture{listed: "[]", polls: []string{"ok"}}
	cloud := httptest.NewServer(http.HandlerFunc(f.cloud))
	t.Cleanup(cloud.Close)
	f.cloudURL = cloud.URL
	workos := httptest.NewServer(http.HandlerFunc(f.workos))
	t.Cleanup(workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", cloud.URL)

	out, err := f.exec(t, "login", "--no-qr")
	if err != nil {
		t.Fatalf("login without a daemon: %v\n%s", err, out)
	}
	wantOutput(t, out, "Signed in as me@example.com", "Run `ao hosts` to list your machines.")
	if strings.Contains(out, "ao remote on") {
		t.Fatalf("output %q talks about this machine's remote access with no daemon", out)
	}
	login, err := readCLILogin()
	if err != nil || login == nil || login.CloudURL != cloud.URL {
		t.Fatalf("saved sign-in = %+v, %v", login, err)
	}
	if out, err = f.exec(t, "hosts"); err != nil || !strings.Contains(out, "No machines on your account") {
		t.Fatalf("hosts without a daemon: %q %v", out, err)
	}
}
