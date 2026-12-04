package browser

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type recordingRuntime struct {
	actions []string
	args    []map[string]interface{}
	// write reports the path the host wrote; "" reports nothing recorded.
	write func(outputPath string) string
}

func (r *recordingRuntime) Status() browserruntime.Status {
	return browserruntime.Status{Connected: true}
}

func (r *recordingRuntime) Execute(
	_ context.Context,
	_ domain.SessionID,
	action string,
	args map[string]interface{},
) (browserruntime.Result, error) {
	r.actions = append(r.actions, action)
	r.args = append(r.args, args)
	value := map[string]interface{}{"recording": action == "record-start"}
	if action == "record-stop" && r.write != nil {
		outputPath, _ := args["outputPath"].(string)
		if written := r.write(outputPath); written != "" {
			value["path"] = written
		}
	}
	return browserruntime.Result{Value: value}, nil
}

type fakeArtifacts struct {
	dir        string
	registered []string
}

func (f *fakeArtifacts) ArtifactLocation(context.Context, domain.SessionID) (string, error) {
	return f.dir, nil
}

func (f *fakeArtifacts) RegisterArtifact(_ context.Context, _ domain.SessionID, path string) error {
	f.registered = append(f.registered, path)
	return nil
}

func recordingService(t *testing.T, rt runtime) (*Service, string) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	return New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:       "s1",
		Metadata: domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, rt, authority), token
}

func TestRecordStopSavesAndRegistersTheArtifact(t *testing.T) {
	rt := &recordingRuntime{write: func(outputPath string) string { return outputPath }}
	svc, token := recordingService(t, rt)
	artifacts := &fakeArtifacts{dir: filepath.Join(t.TempDir(), "artifacts")}
	svc.UseArtifacts(artifacts)

	if _, _, err := svc.Execute(context.Background(), "s1", token, "record-start", map[string]interface{}{"fps": 8}); err != nil {
		t.Fatal(err)
	}
	result, _, err := svc.Execute(context.Background(), "s1", token, "record-stop", map[string]interface{}{"outputPath": "/tmp/elsewhere.gif"})
	if err != nil {
		t.Fatal(err)
	}
	// The caller cannot choose where the host writes: the daemon picks a file
	// in the session's artifact directory.
	outputPath, _ := rt.args[1]["outputPath"].(string)
	if filepath.Dir(outputPath) != artifacts.dir || !strings.HasPrefix(filepath.Base(outputPath), "browser-recording-") || filepath.Ext(outputPath) != ".gif" {
		t.Fatalf("outputPath = %q", outputPath)
	}
	if len(artifacts.registered) != 1 || artifacts.registered[0] != outputPath {
		t.Fatalf("registered = %v", artifacts.registered)
	}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "record-stop", nil); err != nil {
		t.Fatal(err)
	}
	if second, _ := rt.args[2]["outputPath"].(string); second == outputPath {
		t.Fatalf("two stops in the same second share %q", second)
	}
	if value, _ := result.Value.(map[string]interface{}); value["artifact"] != true {
		t.Fatalf("result = %v", result.Value)
	}
}

func TestRecordStopRegistersOnlyTheRequestedFile(t *testing.T) {
	for name, write := range map[string]func(string) string{
		"nothing recorded": func(string) string { return "" },
		"other path":       func(string) string { return "/tmp/other.gif" },
	} {
		t.Run(name, func(t *testing.T) {
			svc, token := recordingService(t, &recordingRuntime{write: write})
			artifacts := &fakeArtifacts{dir: t.TempDir()}
			svc.UseArtifacts(artifacts)
			if _, _, err := svc.Execute(context.Background(), "s1", token, "record-stop", nil); err != nil {
				t.Fatal(err)
			}
			if len(artifacts.registered) != 0 {
				t.Fatalf("registered = %v", artifacts.registered)
			}
		})
	}
}

func TestRecordStopNeedsArtifacts(t *testing.T) {
	rt := &recordingRuntime{}
	svc, token := recordingService(t, rt)
	if _, _, err := svc.Execute(context.Background(), "s1", token, "record-stop", nil); apiErrorCode(err) != "BROWSER_RECORD_UNAVAILABLE" {
		t.Fatalf("err = %v", err)
	}
	if len(rt.actions) != 0 {
		t.Fatalf("runtime received %v", rt.actions)
	}
}

func TestRecordingIsPanelOnly(t *testing.T) {
	panel := &recordingRuntime{}
	chrome := &recordingRuntime{}
	svc, token := recordingService(t, panel)
	targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
	if err != nil {
		t.Fatal(err)
	}
	svc.UseChrome(chrome, targets, nil)
	if _, _, err := svc.Execute(context.Background(), "s1", token, "target", map[string]interface{}{"target": "chrome"}); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"record-start", "record-stop", "record-status"} {
		if _, _, err := svc.Execute(context.Background(), "s1", token, action, nil); apiErrorCode(err) != "BROWSER_RECORD_CHROME_UNSUPPORTED" {
			t.Fatalf("%s err = %v", action, err)
		}
	}
	if len(chrome.actions) != 0 || len(panel.actions) != 0 {
		t.Fatalf("chrome=%v panel=%v", chrome.actions, panel.actions)
	}
}
