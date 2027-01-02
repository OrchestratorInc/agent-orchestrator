//go:build !windows

package verify

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

// keptApp is a Host as the daemon runs it.
type keptApp struct {
	log     *liveLog
	owner   io.Closer
	reports *json.Decoder
	ended   chan error
}

func startKept(t *testing.T, root, locks string, recipe Recipe) *keptApp {
	t.Helper()
	_ = os.Mkdir(filepath.Join(root, ".ao"), 0o700)
	content, _ := json.Marshal(recipe)
	if err := os.WriteFile(filepath.Join(root, RecipePath), content, 0o600); err != nil {
		t.Fatal(err)
	}
	stdin, owner := io.Pipe()
	out, stdout := io.Pipe()
	app := &keptApp{log: &liveLog{}, owner: owner, reports: json.NewDecoder(out), ended: make(chan error, 1)}
	go func() {
		err := Host(t.Context(), root, locks, stdin, stdout, app.log)
		_ = stdout.Close()
		app.ended <- err
	}()
	return app
}

func (a *keptApp) report(t *testing.T) KeepReport {
	t.Helper()
	var report KeepReport
	if err := a.reports.Decode(&report); err != nil {
		t.Fatalf("no report: %v\n%s", err, a.log)
	}
	return report
}

func portRecipe() Recipe {
	return Recipe{Version: 1, URL: "http://127.0.0.1:${AO_VERIFY_PORT}/", ReadyTimeoutSeconds: 20,
		Start: fmt.Sprintf("VERIFY_TEST_APP=127.0.0.1:$AO_VERIFY_PORT exec '%s' -test.run='^TestHelperApp$'", os.Args[0])}
}

func TestAKeptAppRunsBesideARunAndStopsWithItsOwner(t *testing.T) {
	root, locks := t.TempDir(), t.TempDir()
	stops := filepath.Join(t.TempDir(), "stops")
	recipe := portRecipe()
	recipe.Stop = `echo "$COMPOSE_PROJECT_NAME" >> '` + stops + `'`
	app := startKept(t, root, locks, recipe)
	first := app.report(t)
	if first.URL == "" {
		t.Fatalf("report = %+v\n%s", first, app.log)
	}

	run := recipe
	run.Test = "test \"$AO_VERIFY_URL\" != '" + first.URL + "'"
	log, done := overlapping(t, Options{Root: root, LockDir: locks, Recipe: run})
	if result := <-done; !result.OK {
		t.Fatalf("a run beside the kept app failed: %s\n%s", failedStep(result), log)
	}
	if !listening(t.Context(), address(first.URL)) {
		t.Fatal("the run stopped the kept app")
	}

	_ = app.owner.Close()
	if err := <-app.ended; err != nil {
		t.Fatalf("ended with %v\n%s", err, app.log)
	}
	if !stopped(address(first.URL)) {
		t.Fatal("the app outlived its owner")
	}
	text, _ := os.ReadFile(stops)
	projects := strings.Fields(string(text))
	if len(projects) != 2 || !strings.HasPrefix(projects[0], "ao-verify-") || !strings.HasPrefix(projects[1], "ao-preview-") {
		t.Fatalf("stopped the Compose projects %q", projects)
	}
	if left, _ := filepath.Glob(filepath.Join(locks, "*"+unfinishedSuffix)); len(left) > 0 {
		t.Fatalf("left %q", left)
	}

	again := startKept(t, root, locks, recipe)
	if second := again.report(t); second.URL != first.URL {
		t.Fatalf("the address changed from %s to %s", first.URL, second.URL)
	}
	_ = again.owner.Close()
	<-again.ended
}

func TestAKeptAppSaysWhyItDoesNotRun(t *testing.T) {
	fixed, _ := appRecipe(t)
	failing := portRecipe()
	failing.Start = "echo no database; exit 3"
	for name, tc := range map[string]struct {
		recipe Recipe
		want   string
	}{
		"fixed port": {fixed, "needs a port of its own: put ${AO_VERIFY_PORT} in url"},
		"no start":   {failing, "the start command failed (exit status 3); see `ao preview status`"},
		// It would stay open for as long as its pull request.
		"open port": {openRecipe(), "other computers on this machine's network can reach port"},
	} {
		app := startKept(t, t.TempDir(), t.TempDir(), tc.recipe)
		if report := app.report(t); report.URL != "" || !strings.Contains(report.Error, tc.want) {
			t.Errorf("%s: report = %+v, want %q", name, report, tc.want)
		}
		if err := <-app.ended; err == nil {
			t.Errorf("%s: ended well", name)
		}
	}
}

func TestAKeptAppThatDiesIsReported(t *testing.T) {
	recipe := portRecipe()
	root := t.TempDir()
	recipe.Start = "echo $$ > pid; " + recipe.Start
	app := startKept(t, root, t.TempDir(), recipe)
	if report := app.report(t); report.URL == "" {
		t.Fatalf("report = %+v\n%s", report, app.log)
	}
	if err := (&Options{Root: root}).command(t.Context(), "kill $(cat pid)").Run(); err != nil {
		t.Fatal(err)
	}
	if report := app.report(t); !strings.Contains(report.Error, "the app stopped") {
		t.Fatalf("report = %+v", report)
	}
}

func TestAKeptAppInTheBackgroundStaysUntilItsOwnerEnds(t *testing.T) {
	recipe := portRecipe()
	recipe.Start = strings.Replace(recipe.Start, "exec ", "", 1) + " >/dev/null 2>&1 & echo $! > pid"
	recipe.Stop = "kill $(cat pid)"
	app := startKept(t, t.TempDir(), t.TempDir(), recipe)
	report := app.report(t)
	select {
	case err := <-app.ended:
		t.Fatalf("ended with %v\n%s", err, app.log)
	case <-time.After(300 * time.Millisecond):
	}
	_ = app.owner.Close()
	if err := <-app.ended; err != nil || !stopped(address(report.URL)) {
		t.Fatalf("ended with %v, or the app still runs", err)
	}
}

// After a restart of the machine nothing else knows what the runs left behind.
func TestStopUnfinishedCleansUpAfterKilledRuns(t *testing.T) {
	locks, root := t.TempDir(), t.TempDir()
	stops := filepath.Join(t.TempDir(), "stops")
	mark := func(project string, left unfinished) string {
		data, _ := json.Marshal(left)
		path := filepath.Join(locks, project+unfinishedSuffix)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	note := `echo "$COMPOSE_PROJECT_NAME $AO_VERIFY_PORT" >> '` + stops + `'`
	killed := mark("ao-preview-1", unfinished{Root: root, Stop: note, Port: "20001"})
	gone := mark("ao-preview-2", unfinished{Root: filepath.Join(root, "gone"), Stop: note + "; exit 1", Port: "20002"})
	failing := mark("ao-preview-3", unfinished{Root: root, Stop: "exit 1"})
	running := mark("ao-preview-4", unfinished{Root: root, Stop: note})
	lock, err := datadirlock.AcquireNamed(t.Context(), locks, "ao-preview-4.lock", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Release() }()

	StopUnfinished(context.Background(), locks, os.Environ(), io.Discard)

	if text, _ := os.ReadFile(stops); string(text) != "ao-preview-1 20001\nao-preview-2 20002\n" {
		t.Errorf("stopped %q", text)
	}
	for path, stays := range map[string]bool{killed: false, gone: false, failing: true, running: true} {
		if _, err := os.Stat(path); (err == nil) != stays {
			t.Errorf("%s stays = %v, want %v", filepath.Base(path), err == nil, stays)
		}
	}
}
