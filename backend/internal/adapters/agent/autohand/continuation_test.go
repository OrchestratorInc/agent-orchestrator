package autohand

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestAutohandNativeContinuation(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-555555555555-1790000000000"
	path := filepath.Join(root, "sessions", id, "conversation.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	body := "{\"role\":\"user\",\"content\":\"synthetic prompt\"}\n\n" +
		`{"role":"assistant","content":"","toolCalls":[{"id":"call-1","tool":"read_file","args":{"path":"probe.txt"}}]}` + "\n" +
		`{"role":"tool","content":"synthetic result","tool_call_id":"call-1"}`
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	writeAutohandNativeMetadata(t, filepath.Dir(path), id)
	p := New()
	t.Setenv("AUTOHAND_HOME", root)
	got, err := p.NativeSessionConfigDir(context.Background(), nil)
	if err != nil || got != root {
		t.Fatalf("config = %q, %v", got, err)
	}
	ref := ports.NativeSessionRef{ConfigDir: root, NativeSessionID: id}
	located, exists, err := p.LocateTranscript(context.Background(), ref)
	if err != nil || !exists || located != path {
		t.Fatalf("transcript = %q, %v, %v", located, exists, err)
	}
	status, err := p.ProbeNativeSession(context.Background(), ref)
	if err != nil || status != ports.NativeSessionAvailabilityAvailable {
		t.Fatalf("probe = %s, %v", status, err)
	}
	ref.NativeSessionID = "../escape"
	if _, _, err := p.LocateTranscript(context.Background(), ref); err == nil {
		t.Fatal("accepted traversal")
	}
	got, err = p.NativeSessionConfigDir(context.Background(), map[string]string{"AUTOHAND_HOME": "", "HOME": root})
	if err != nil || got != filepath.Join(root, ".autohand") {
		t.Fatalf("empty launch override = %q, %v", got, err)
	}
}

func TestAutohandStrictResumeRefusesTornNativeHistory(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-555555555555-1790000000000"
	dir := filepath.Join(root, "sessions", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeAutohandNativeMetadata(t, dir, id)
	for _, body := range []string{
		"{\"role\":\"user\",\"content\":\"kept in tolerant preview\"}\n{\"role\":",
		`{"role":"user","content":null}`,
		`{"role":"user","content":"valid"} trailing`,
		"{\"role\":\"user\",\"content\":\"valid\"}\n \n{\"role\":\"assistant\",\"content\":\"valid\"}",
		"{\"role\":\"user\",\"content\":\"valid\"}\n\r\n{\"role\":\"assistant\",\"content\":\"valid\"}",
		`{"role":"assistant","content":"","toolCalls":[null]}`,
		`{"role":"assistant","content":"","toolCalls":[false]}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, "conversation.jsonl"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		p := New()
		status, err := p.ProbeNativeSession(context.Background(), ports.NativeSessionRef{NativeSessionID: id, ConfigDir: root})
		if err == nil || status == ports.NativeSessionAvailabilityAvailable {
			t.Fatalf("malformed native history allowed: status=%s err=%v", status, err)
		}
		found, err := p.NativeConversationExists(context.Background(), ports.SessionRef{WorkspacePath: t.TempDir()}, id, map[string]string{"AUTOHAND_HOME": root})
		if err == nil || found {
			t.Fatalf("strict native gate accepted malformed history: %v, %v", found, err)
		}
	}
}

func writeAutohandNativeMetadata(t *testing.T, dir, id string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"sessionId": id, "projectPath": t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "metadata.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAutohandNativeTrimsOnlyFileBoundaries(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-555555555555-1790000000000"
	dir := filepath.Join(root, "sessions", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeAutohandNativeMetadata(t, dir, id)
	user := `{"role":"user","content":"synthetic prompt"}`
	assistant := `{"role":"assistant","content":"synthetic reply"}`
	for _, tc := range []struct {
		name  string
		body  string
		valid bool
	}{
		{name: "leading whitespace", body: "\n \t\r\n" + user, valid: true},
		{name: "trailing whitespace", body: user + "\n \n", valid: true},
		{name: "unicode boundaries", body: "\ufeff\u00a0" + user + "\u2028\ufeff", valid: true},
		{name: "CRLF records", body: user + "\r\n" + assistant + "\r\n", valid: true},
		{name: "empty LF record", body: user + "\n\n" + assistant, valid: true},
		{name: "interior space", body: user + "\n \n" + assistant},
		{name: "interior CRLF blank", body: user + "\r\n\r\n" + assistant},
		{name: "interior BOM", body: user + "\n\ufeff" + assistant},
		{name: "NEL is not native trim space", body: "\u0085" + user},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(dir, "conversation.jsonl"), []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			_, found, err := New().LocateTranscript(context.Background(), ports.NativeSessionRef{NativeSessionID: id, ConfigDir: root})
			if tc.valid && (err != nil || !found) || !tc.valid && (err == nil || found) {
				t.Fatalf("found=%v err=%v, want valid=%v", found, err, tc.valid)
			}
		})
	}
}

func TestAutohandImportedCommandValidatesOptionalStateAndNeverFallsBack(t *testing.T) {
	for _, body := range []string{"", "{}", `{"readFileState":`, "null"} {
		t.Run(body, func(t *testing.T) {
			root := t.TempDir()
			id := "11111111-2222-4333-8444-555555555555-1790000000000"
			dir := filepath.Join(root, "sessions", id)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			writeAutohandNativeMetadata(t, dir, id)
			if err := os.WriteFile(filepath.Join(dir, "conversation.jsonl"), []byte(`{"role":"user","content":"synthetic prompt"}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if body != "" {
				if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			cfg := ports.RestoreConfig{
				Env: map[string]string{"AUTOHAND_HOME": root},
				Session: ports.SessionRef{WorkspacePath: t.TempDir(), Metadata: map[string]string{
					ports.MetadataKeyAgentSessionID:       id,
					ports.MetadataKeyImportSourceNativeID: id,
					ports.MetadataKeyImportConfigDir:      root,
				}},
			}
			p := &Plugin{resolvedBinary: "autohand"}
			cmd, gotID, ok, err := p.GetRestoreCommandWithSessionID(context.Background(), cfg)
			valid := body == "" || body == "{}"
			if valid {
				if err != nil || !ok || gotID != id || len(cmd) == 0 {
					t.Fatalf("valid native restore refused = %v, %q, %v, %v", cmd, gotID, ok, err)
				}
			} else if !errors.Is(err, ports.ErrNativeHistoryUnavailable) || ok || cmd != nil {
				t.Fatalf("malformed state fell back = %v, %q, %v, %v", cmd, gotID, ok, err)
			}
		})
	}
}

func TestAutohandImportedRestoreRefusesDivergedHome(t *testing.T) {
	id := "11111111-2222-4333-8444-555555555555-1790000000000"
	rootA, rootB := t.TempDir(), t.TempDir()
	for _, root := range []string{rootA, rootB} {
		dir := filepath.Join(root, "sessions", id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeAutohandNativeMetadata(t, dir, id)
		if err := os.WriteFile(filepath.Join(dir, "conversation.jsonl"), []byte(`{"role":"user","content":"synthetic prompt"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ref := ports.SessionRef{WorkspacePath: t.TempDir(), Metadata: map[string]string{
		ports.MetadataKeyAgentSessionID:       id,
		ports.MetadataKeyImportSourceNativeID: id,
		ports.MetadataKeyImportConfigDir:      rootA,
	}}
	p := &Plugin{resolvedBinary: "autohand"}
	cmd, _, ok, err := p.GetRestoreCommandWithSessionID(context.Background(), ports.RestoreConfig{
		Env:     map[string]string{"AUTOHAND_HOME": rootB},
		Session: ref,
	})
	if !errors.Is(err, ports.ErrNativeHistoryUnavailable) || ok || cmd != nil {
		t.Fatalf("diverged AUTOHAND_HOME allowed restore = %v, %v, %v", cmd, ok, err)
	}
	found, err := p.NativeConversationExists(context.Background(), ref, id, map[string]string{"AUTOHAND_HOME": rootB})
	if err == nil || found {
		t.Fatalf("diverged AUTOHAND_HOME passed probe = %v, %v", found, err)
	}
}
