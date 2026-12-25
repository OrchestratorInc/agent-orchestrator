package cli

import (
	"reflect"
	"slices"
	"strings"
	"testing"
)

// `ao orchestrator get|set-config|pause|unpause` are Orchestrator V2 names for
// the project config commands: each must send the same daemon requests, with
// the same body, as the `ao project` command it stands for.
func TestOrchestratorConfigCommandsMatchProjectCommands(t *testing.T) {
	tests := []struct {
		name             string
		orchestrator     []string
		project          []string
		orchestratorSays string
	}{
		{
			name:             "get",
			orchestrator:     []string{"orchestrator", "get", "demo", "--json"},
			project:          []string{"project", "get", "demo", "--json"},
			orchestratorSays: `"id": "demo"`,
		},
		{
			name:             "set-config rules and wake modes",
			orchestrator:     []string{"orchestrator", "set-config", "demo", "--orchestrator-rules", "Be brief.", "--agent-rules", "Run tests.", "--done-reports", "wake", "--silent-workers", "off"},
			project:          []string{"project", "set-config", "demo", "--orchestrator-rules", "Be brief.", "--agent-rules", "Run tests.", "--done-reports", "wake", "--silent-workers", "off"},
			orchestratorSays: "updated config for orchestrator demo",
		},
		{
			name:             "set-config paused",
			orchestrator:     []string{"orchestrator", "set-config", "demo", "--paused", "true"},
			project:          []string{"project", "set-config", "demo", "--paused", "true"},
			orchestratorSays: "updated config for orchestrator demo",
		},
		{
			name:             "pause",
			orchestrator:     []string{"orchestrator", "pause", "demo"},
			project:          []string{"project", "set-config", "demo", "--paused", "true"},
			orchestratorSays: "paused orchestrator demo",
		},
		{
			name:             "unpause",
			orchestrator:     []string{"orchestrator", "unpause", "demo"},
			project:          []string{"project", "set-config", "demo", "--paused", "false"},
			orchestratorSays: "unpaused orchestrator demo",
		},
	}
	run := func(t *testing.T, getBody string, args []string) (string, *projectConfigCapture) {
		t.Helper()
		cfg := setConfigEnv(t)
		srv, capture := projectConfigServer(t, getBody)
		writeRunFileFor(t, cfg, srv)
		out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
		if err != nil {
			t.Fatalf("%v failed: %v\nstderr=%s", args, err, errOut)
		}
		return out, capture
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Stored paused, so unpause has something to change.
			getBody := `{"status":"ok","project":{"id":"demo","config":` + strings.TrimSuffix(storedProjectConfig, "}") + `,"paused":true}}}`
			orchOut, orch := run(t, getBody, tt.orchestrator)
			_, proj := run(t, getBody, tt.project)
			if !reflect.DeepEqual(orch.requests, proj.requests) {
				t.Fatalf("requests = %q, want the project command's %q", orch.requests, proj.requests)
			}
			if len(proj.putBody) > 0 {
				if got, want := putConfig(t, orch), putConfig(t, proj); !reflect.DeepEqual(got, want) {
					t.Fatalf("PUT config = %+v\nwant %+v", got, want)
				}
			}
			if !strings.Contains(orchOut, tt.orchestratorSays) {
				t.Fatalf("output = %q, want it to contain %q", orchOut, tt.orchestratorSays)
			}
		})
	}
}

func TestOrchestratorPauseSetsPausedField(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		want bool
	}{{"pause", true}, {"unpause", false}} {
		t.Run(tc.cmd, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, capture := projectConfigServer(t, `{"status":"ok","project":{"id":"demo","config":{"paused":`+map[bool]string{true: "false", false: "true"}[tc.want]+`}}}`)
			writeRunFileFor(t, cfg, srv)
			if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "orchestrator", tc.cmd, "demo"); err != nil {
				t.Fatalf("orchestrator %s failed: %v\nstderr=%s", tc.cmd, err, errOut)
			}
			if got := putConfig(t, capture).Paused; got != tc.want {
				t.Fatalf("PUT paused = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestOrchestratorConfigCommandsRequireAnID(t *testing.T) {
	for _, args := range [][]string{
		{"orchestrator", "get"},
		{"orchestrator", "set-config", " "},
		{"orchestrator", "pause"},
		{"orchestrator", "unpause", "a", "b"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			setConfigEnv(t)
			if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...); err == nil {
				t.Fatalf("%v succeeded, want a usage error", args)
			}
		})
	}
}

// --orchestrator is an alias of --project wherever the V2 prompt passes an ID;
// --project (and -p where it existed) keeps working for V1.
func TestOrchestratorFlagAliasesProject(t *testing.T) {
	paths := [][]string{
		{"spawn"},
		{"session", "ls"},
		{"session", "get"},
		{"session", "kill"},
		{"session", "top"},
		{"routine", "remove"},
		{"orchestrator", "routine", "remove"},
	}
	for _, path := range paths {
		for _, flagArgs := range [][]string{
			{"--orchestrator", "demo"},
			{"--orchestrator=demo"},
			{"--project", "demo"},
		} {
			t.Run(strings.Join(path, " ")+" "+strings.Join(flagArgs, " "), func(t *testing.T) {
				cmd, _, err := NewRootCommand(Deps{}).Find(path)
				if err != nil {
					t.Fatalf("find %v: %v", path, err)
				}
				if err := cmd.ParseFlags(flagArgs); err != nil {
					t.Fatalf("parse %v: %v", flagArgs, err)
				}
				if got := cmd.Flags().Lookup("project").Value.String(); got != "demo" {
					t.Fatalf("--project = %q, want demo", got)
				}
			})
		}
	}
}

func TestSessionListOrchestratorFlagScopesLikeProject(t *testing.T) {
	requests := func(flag string) []string {
		cfg := setConfigEnv(t)
		srv, log := sessionCommandServer(t)
		writeRunFileFor(t, cfg, srv)
		if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", flag, "demo"); err != nil {
			t.Fatalf("session ls %s failed: %v\nstderr=%s", flag, err, errOut)
		}
		return log.all()
	}
	orch, proj := requests("--orchestrator"), requests("--project")
	if !reflect.DeepEqual(orch, proj) {
		t.Fatalf("session ls --orchestrator requests = %q, want --project's %q", orch, proj)
	}
	if !slices.ContainsFunc(orch, func(r string) bool { return strings.Contains(r, "project=demo") }) {
		t.Fatalf("session ls --orchestrator did not scope to demo: %q", orch)
	}
}

func TestOrchestratorRoutineEditsTheProjectConfig(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := projectConfigServer(t, `{"status":"ok","project":{"id":"demo","config":{}}}`)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"orchestrator", "routine", "add", "demo", "--name", "Morning brief", "--schedule", "0 9 * * *", "--timezone", "Europe/London", "Summarize", "overnight")
	if err != nil {
		t.Fatalf("orchestrator routine add failed: %v\nstderr=%s", err, errOut)
	}
	if want := []string{"GET /api/v1/projects/demo", "PUT /api/v1/projects/demo/config"}; !reflect.DeepEqual(capture.requests, want) {
		t.Fatalf("requests = %q, want %q", capture.requests, want)
	}
	routines := putConfig(t, capture).Routines
	if len(routines) != 1 || routines[0].Name != "Morning brief" || routines[0].Instruction != "Summarize overnight" || routines[0].Timezone != "Europe/London" {
		t.Fatalf("PUT routines = %+v", routines)
	}
	var table strings.Builder
	if err := writeRoutineTable(&table, "project", []routineListEntry{{ProjectID: "demo", routineConfig: routineConfig{ID: routines[0].ID, Schedule: routines[0].Schedule, Timezone: routines[0].Timezone}}}); err != nil || !strings.Contains(table.String(), "(Europe/London)") {
		t.Fatalf("routine list = %q, %v; want the routine's time zone", table.String(), err)
	}
	if !strings.Contains(out, "to orchestrator demo") {
		t.Fatalf("output = %q, want orchestrator wording", out)
	}
	capture.requests = nil
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"routine", "add", "demo", "--name", "N", "--schedule", "0 9 * * *", "--timezone", "Local", "x"); ExitCode(err) != 2 || len(capture.requests) != 0 {
		t.Fatalf("--timezone Local: err = %v, requests = %q; want a usage error and no request", err, capture.requests)
	}

	capture.putReply = `{"project":{"id":"demo","config":{"routines":[{"id":"7b4c1f0e-0000-4000-8000-000000000002","name":"Morning brief","schedule":"0 9 * * *","instruction":"Summarize"}]}}}`
	out, errOut, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"routine", "add", "demo", "--name", "Morning brief", "--schedule", "0 9 * * *", "Summarize")
	if err != nil || !strings.Contains(out, "added routine 7b4c1f0e-0000-4000-8000-000000000002 ") {
		t.Fatalf("routine add printed %q (%v, %s), want the id the daemon saved", out, err, errOut)
	}
}

func TestRoutineAddAcceptsTheDeprecatedCatchUpFlagAndIgnoresIt(t *testing.T) {
	// "soon" was rejected before --catch-up was deprecated; it must load without error now too.
	for _, value := range []string{"2h", "next", "soon"} {
		cfg := setConfigEnv(t)
		srv, capture := projectConfigServer(t, `{"status":"ok","project":{"id":"demo","config":{}}}`)
		writeRunFileFor(t, cfg, srv)

		_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
			"routine", "add", "demo", "--name", "Dance", "--schedule", "30 18 * * *", "--catch-up", value, "Time to dance")
		if err != nil {
			t.Fatalf("--catch-up %s: %v\nstderr=%s", value, err, errOut)
		}
		routines := putConfig(t, capture).Routines
		if len(routines) != 1 || routines[0].CatchUp != "" {
			t.Fatalf("--catch-up %s: PUT routines = %+v, want the flag ignored", value, routines)
		}
	}
	help, _, err := executeCLI(t, Deps{}, "routine", "add", "--help")
	if err != nil || !strings.Contains(help, "--catch-up") || !strings.Contains(help, "Deprecated and ignored") {
		t.Fatalf("routine add --help = %q, %v; want --catch-up marked deprecated", help, err)
	}
}
