//go:build !windows

package previewserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// TestMain lets this test binary stand in for ao as the host process.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == HostCommand {
		root, _ := os.Getwd()
		if verify.Host(context.Background(), root, os.Args[2], os.Stdin, os.Stdout, os.Stderr) != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// recipeWorkspace is a checkout with a recipe whose app is servePreviewHelper.
// Its stop command writes the Compose project's name to the file stopped.
func recipeWorkspace(t *testing.T, folder string) (workspace string) {
	t.Helper()
	workspace = t.TempDir()
	addRecipe(t, filepath.Join(workspace, folder), "AO_PREVIEW_TEST_HELPER=1 PORT=$AO_VERIFY_PORT exec '"+os.Args[0]+"' -test.run='^TestPreviewServerHelper$'")
	return workspace
}

func addRecipe(t *testing.T, root, start string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, ".ao"), 0o750); err != nil {
		t.Fatal(err)
	}
	recipe := fmt.Sprintf(`{"version":1,"start":%q,"url":"http://127.0.0.1:${AO_VERIFY_PORT}/","stop":"echo stopping && echo $COMPOSE_PROJECT_NAME $GREETING > stopped","readyTimeoutSeconds":20}`, start)
	if err := os.WriteFile(filepath.Join(root, verify.RecipePath), []byte(recipe), 0o600); err != nil {
		t.Fatal(err)
	}
}

func recipeManager(t *testing.T) *Manager {
	t.Helper()
	manager := New(slog.New(slog.NewTextHandler(io.Discard, nil)), t.TempDir())
	t.Cleanup(manager.Close)
	manager.UseRecipes(func(context.Context) bool { return true })
	return manager
}

func serves(status Status) bool {
	resp, err := http.Get(status.URL)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func TestManagerKeepsTheRecipesAppOfEachSession(t *testing.T) {
	manager := recipeManager(t)
	running := map[domain.SessionID]Status{}
	workspaces := map[domain.SessionID]string{"ao-1": recipeWorkspace(t, "."), "ao-2": recipeWorkspace(t, "web")}
	for id, workspace := range workspaces {
		status, err := manager.Start(t.Context(), id, workspace, "", map[string]string{"GREETING": "hello"})
		if err != nil {
			t.Fatalf("%s: %v\n%+v", id, err, status)
		}
		if status.State != StateReady || status.Configuration != verify.RecipePath || status.TargetKind != TargetApp ||
			status.Port == 0 || !strings.Contains(status.URL, fmt.Sprint(status.Port)) || !serves(status) {
			t.Fatalf("%s: status = %+v", id, status)
		}
		running[id] = status
	}
	if running["ao-1"].Port == running["ao-2"].Port {
		t.Fatal("two sessions share a port")
	}

	if stopped, err := manager.StopRecipe(t.Context(), "ao-1"); err != nil || stopped.State != StateStopped || stopped.URL != running["ao-1"].URL {
		t.Fatalf("stopped = %+v, %v", stopped, err)
	}
	if text, _ := os.ReadFile(filepath.Join(workspaces["ao-1"], "stopped")); !strings.HasPrefix(string(text), "ao-preview-") || !strings.HasSuffix(string(text), " hello\n") {
		t.Fatalf("the recipe's stop wrote %q", text)
	}
	if serves(running["ao-1"]) || !serves(running["ao-2"]) {
		t.Fatal("stopping one session's app did not stop just that one")
	}

	// The daemon does not wait for this, and a crash closes the same pipe.
	manager.Close()
	waitUntil(t, 10*time.Second, func() bool {
		_, err := os.Stat(filepath.Join(workspaces["ao-2"], "web", "stopped"))
		return err == nil && !serves(running["ao-2"])
	}, "the app outlived the daemon")
}

// A daemon that dies closes the host's output with its input, so nothing that
// stops the app may fail for writing.
func TestTheRecipesAppEndsWithADaemonThatDies(t *testing.T) {
	workspace := recipeWorkspace(t, ".")
	cmd := exec.Command(os.Args[0], HostCommand, t.TempDir())
	cmd.Dir = workspace
	stdin, stdinErr := cmd.StdinPipe()
	stdout, stdoutErr := cmd.StdoutPipe()
	stderr, stderrErr := cmd.StderrPipe()
	if err := errors.Join(stdinErr, stdoutErr, stderrErr, cmd.Start()); err != nil {
		t.Fatal(err)
	}
	var report verify.KeepReport
	if err := json.NewDecoder(stdout).Decode(&report); err != nil || report.URL == "" {
		t.Fatalf("report = %+v, %v", report, err)
	}
	_, _, _ = stdout.Close(), stderr.Close(), stdin.Close()
	err := cmd.Wait()
	if _, statErr := os.Stat(filepath.Join(workspace, "stopped")); statErr != nil || serves(Status{URL: report.URL}) {
		t.Fatalf("the app outlived the daemon: host ended with %v, %v", err, statErr)
	}
}

func TestManagerSaysWhyTheRecipesAppDoesNotRun(t *testing.T) {
	manager := recipeManager(t)
	workspace := t.TempDir()
	addRecipe(t, workspace, "echo no database; exit 3")
	status, err := manager.Start(t.Context(), "ao-1", workspace, "", nil)
	assertPreviewErrorCode(t, err, "PREVIEW_EXITED")
	if !strings.Contains(err.Error(), "the start command failed (exit status 3)") || !strings.Contains(strings.Join(status.Logs, "\n"), "no database") {
		t.Fatalf("err = %v, status = %+v", err, status)
	}
	if after := manager.Status("ao-1"); after.State != StateFailed {
		t.Fatalf("status = %+v", after)
	}
}

func TestManagerPicksTheRepoWithARecipe(t *testing.T) {
	workspace := recipeWorkspace(t, "web")
	if root, err := recipeRoot(workspace, ""); err != nil || root != filepath.Join(workspace, "web") {
		t.Fatalf("root = %s, %v", root, err)
	}
	addRecipe(t, filepath.Join(workspace, "api"), "true")
	_, err := recipeRoot(workspace, "")
	assertPreviewErrorCode(t, err, "PREVIEW_CONFIGURATION_REQUIRED")
	if root, err := recipeRoot(workspace, "api"); err != nil || root != filepath.Join(workspace, "api") {
		t.Fatalf("root = %s, %v", root, err)
	}
	_, err = recipeRoot(workspace, "docs")
	assertPreviewErrorCode(t, err, "PREVIEW_CONFIG_NOT_FOUND")
	_, err = recipeRoot(filepath.Join(workspace, "web"), "docs")
	assertPreviewErrorCode(t, err, "PREVIEW_CONFIGURATION_NOT_FOUND")
}

func TestStopRecipeLeavesALaunchServerAlone(t *testing.T) {
	workspace := writeLaunchFile(t, []Configuration{helperConfiguration("web", TargetApp)})
	manager := recipeManager(t)
	if _, err := manager.Start(t.Context(), "ao-1", workspace, "", nil); err != nil {
		t.Fatal(err)
	}
	if status, err := manager.StopRecipe(t.Context(), "ao-1"); err != nil || status.URL != "" || manager.Status("ao-1").State != StateReady {
		t.Fatalf("status = %+v, %v", manager.Status("ao-1"), err)
	}
}

func TestTheRecipesAppNeedsTheTestSuite(t *testing.T) {
	workspace := recipeWorkspace(t, ".")
	manager := New(slog.New(slog.DiscardHandler), t.TempDir())
	t.Cleanup(manager.Close)
	on := false
	_, err := manager.Start(t.Context(), "ao-1", workspace, "", nil)
	assertPreviewErrorCode(t, err, "PREVIEW_CONFIG_NOT_FOUND")
	manager.UseRecipes(func(context.Context) bool { return on })
	_, err = manager.Start(t.Context(), "ao-1", workspace, "", nil)
	assertPreviewErrorCode(t, err, "PREVIEW_CONFIG_NOT_FOUND")
	if strings.Contains(err.Error(), "verify") || len(manager.RecipeSessions()) > 0 {
		t.Fatalf("switched off: %v, %v", err, manager.RecipeSessions())
	}

	on = true
	if _, err := manager.Start(t.Context(), "ao-1", workspace, "", nil); err != nil {
		t.Fatal(err)
	}
	launch := writeLaunchFile(t, []Configuration{helperConfiguration("web", TargetApp)})
	if _, err := manager.Start(t.Context(), "ao-2", launch, "", nil); err != nil {
		t.Fatal(err)
	}
	if sessions := manager.RecipeSessions(); len(sessions) != 1 || sessions[0] != "ao-1" {
		t.Fatalf("sessions with the app of a recipe = %v", sessions)
	}
}
