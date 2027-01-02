package cli

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// testSuiteApp is an app whose Test suite switch is as given. It answers what was asked besides its settings.
func testSuiteApp(t *testing.T, settings string) (asked func() []string) {
	t.Helper()
	cfg := setConfigEnv(t)
	for _, name := range []string{testSuiteEnv, envSessionArtifactsDir, "AO_VERIFY_DIR", "AO_SESSION_ID"} {
		t.Setenv(name, "")
	}
	requests := make(chan string, 100)
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/settings" {
			requests <- r.Method + " " + r.URL.Path
		}
		_, _ = fmt.Fprint(w, settings)
	}))
	t.Cleanup(daemon.Close)
	writeRunFileFor(t, cfg, daemon)
	return func() (paths []string) {
		for len(requests) > 0 {
			paths = append(paths, <-requests)
		}
		return paths
	}
}

var testSuiteCommands = map[string]int{
	"verify":                                exitNotTested,
	"verify -- true":                        exitNotTested,
	"verify too many --on here":             exitNotTested,
	"verify say Hello":                      exitNotTested,
	"verify cut":                            exitNotTested,
	"verify ask Approve":                    exitNotTested,
	"remote setup dev@machine":              exitRefused,
	"config export":                         exitRefused,
	"config import -":                       exitRefused,
	"preview forward shop-1":                exitRefused,
	"preview forward shop-1 --host machine": exitRefused,
}

func TestTestSuiteOffDoesNothingButSayWhereToSwitchItOn(t *testing.T) {
	for name, settings := range map[string]string{"off": `{"testSuite":false}`, "an app that predates it": `{}`} {
		for line, code := range testSuiteCommands {
			asked := testSuiteApp(t, settings)
			out, _, err := executeCLI(t, Deps{In: strings.NewReader("{}"), ProcessAlive: func(int) bool { return true }}, strings.Fields(line)...)
			if err == nil || ExitCode(err) != code || !strings.Contains(err.Error(), "turn on Developer mode and then Test suite in the Orchestrator app, in Settings > General") || strings.Contains(err.Error(), "\n") {
				t.Errorf("%s, ao %s: err = %v, exit code %d, want %d", name, line, err, ExitCode(err), code)
			}
			if did := asked(); out != "" || len(did) > 0 {
				t.Errorf("%s, ao %s: it printed %q and asked for %v", name, line, out, did)
			}
		}
	}
}

func TestTestSuiteIsOn(t *testing.T) {
	run := func() error {
		_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "verify", "say", "Hello")
		return err
	}
	testSuiteApp(t, `{"testSuite":true}`)
	if err := run(); err != nil {
		t.Errorf("switched on in the app: %v", err)
	}
	t.Setenv(envSessionArtifactsDir, t.TempDir())
	if err := run(); ExitCode(err) != exitNotTested {
		t.Errorf("a Cloud session of a person who has it off: %v", err)
	}
	t.Setenv(testSuiteEnv, "1")
	if err := run(); err != nil {
		t.Errorf("a Cloud session of a person who has it on: %v", err)
	}
	t.Setenv(testSuiteEnv, "")
	t.Setenv("AO_VERIFY_DIR", t.TempDir())
	if err := run(); err != nil {
		t.Errorf("in the test of a run: %v", err)
	}
}

func TestHelpNamesTestSuiteOnlyWhenItIsOn(t *testing.T) {
	help := func(args ...string) string {
		t.Helper()
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append(args, "--help")...)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	for settings, on := range map[string]bool{`{"testSuite":true}`: true, `{"testSuite":false}`: false} {
		testSuiteApp(t, settings)
		for _, tc := range []struct {
			args  []string
			names []string
		}{
			{nil, []string{"\n  verify ", "\n  config "}},
			{[]string{"remote"}, []string{"\n  setup "}},
			{[]string{"preview"}, []string{"\n  forward ", "ao preview forward", "Keep this session's app running"}},
			{[]string{"preview", "start"}, []string{"ao verify", ".ao/verify.json", "ao preview forward"}},
		} {
			for _, name := range tc.names {
				if out := help(tc.args...); strings.Contains(out, name) != on {
					t.Errorf("with %s, ao %s --help names %q: %v\n%s", settings, strings.Join(tc.args, " "), name, !on, out)
				}
			}
		}
		if out := help("verify"); !strings.Contains(out, "Part of Test suite, a preview: turn it on in the app, in Settings > General with Developer mode on.") {
			t.Errorf("ao verify --help does not say where to switch it on:\n%s", out)
		}
	}
}

func TestSkillsInstallLeavesTestSuiteOut(t *testing.T) {
	for env, on := range map[string]bool{"": false, "1": true} {
		t.Setenv(testSuiteEnv, env)
		dir := t.TempDir()
		if _, _, err := executeCLI(t, Deps{}, "skills", "install", "--dir", dir); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(dir, "using-ao", "commands", "verify.md")); (err == nil) != on {
			t.Errorf("%s=%q: the guide of ao verify: %v", testSuiteEnv, env, err)
		}
	}
}
