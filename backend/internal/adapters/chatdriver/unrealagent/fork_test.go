package unrealagent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const nativeParentLog = `{"type":"session","data":{"Version":2,"Session":{"ID":"parent","CreatedAt":"2026-12-25T09:00:00Z"}}}
{"type":"item","data":{"Item":{"Sequence":1,"RecordedAt":"2026-12-25T09:00:01Z","Kind":"input","Data":{"ID":"ao-request-1","Kind":"external","Payload":"one"}}}}
{"type":"item","data":{"Item":{"Sequence":2,"RecordedAt":"2026-12-25T09:00:02Z","Kind":"turn","Data":{"ID":"native-1","PreviousTurnID":"","Type":"regular"}}}}
{"type":"item","data":{"Item":{"Sequence":3,"RecordedAt":"2026-12-25T09:00:03Z","Kind":"model_response","Data":{"TurnID":"native-1","Response":{"ID":"r1"}}}}}
{"type":"item","data":{"Item":{"Sequence":4,"RecordedAt":"2026-12-25T09:00:04Z","Kind":"tool_call_status","Data":{"TurnID":"native-1","CallID":"c1","Status":{"Error":"","WaitingFor":["op"]}}},"Operations":[{"ID":"op","Status":"completed"}]}}
{"type":"operation","data":{"Operation":{"ID":"op","Status":"completed"}}}
{"type":"item","data":{"Item":{"Sequence":5,"RecordedAt":"2026-12-25T09:00:05Z","Kind":"turn","Data":{"ID":"native-tools","PreviousTurnID":"native-1","Type":"regular"}}}}
{"type":"item","data":{"Item":{"Sequence":6,"RecordedAt":"2026-12-25T09:00:06Z","Kind":"model_response","Data":{"TurnID":"native-tools","Response":{"ID":"r2"}}}}}
{"type":"item","data":{"Item":{"Sequence":7,"RecordedAt":"2026-12-25T09:00:07Z","Kind":"input","Data":{"ID":"ao-request-2","Kind":"external","Payload":"two"}}}}
{"type":"item","data":{"Item":{"Sequence":8,"RecordedAt":"2026-12-25T09:00:08Z","Kind":"turn","Data":{"ID":"native-later","PreviousTurnID":"native-tools","Type":"regular"}}}}
{"type":"item","data":{"Item":{"Sequence":9,"RecordedAt":"2026-12-25T09:00:09Z","Kind":"model_response","Data":{"TurnID":"native-later","Response":{"ID":"r3"}}}}}
{"type":"item","data":{"Item":{"Sequence":10,"RecordedAt":"2026-12-25T09:00:10Z","Kind":"tu`

func nativeForkFixture(t *testing.T) string {
	t.Helper()
	dataDir := t.TempDir()
	if err := os.MkdirAll(nativeSessionDirectory(dataDir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nativeSessionPath(dataDir, "parent"), []byte(nativeParentLog), 0o600); err != nil {
		t.Fatal(err)
	}
	return dataDir
}

func TestUnrealNativeForkPreservesExactRequestBoundaryAndParent(t *testing.T) {
	dataDir := nativeForkFixture(t)
	for _, test := range []struct {
		anchor, turn string
		items        int
	}{{"ao-request-1", "native-tools", 6}, {"", "native-later", 9}} {
		id, err := forkNativeSession(t.Context(), dataDir, "parent", test.anchor)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := os.ReadFile(nativeSessionPath(dataDir, id))
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(encoded, []byte("Operations")) || bytes.Contains(encoded, []byte(`"operation"`)) {
			t.Fatalf("fork inherited dispatchable operations: %s", encoded)
		}
		lines := strings.Split(strings.TrimSpace(string(encoded)), "\n")
		if len(lines) != test.items+2 || !strings.Contains(lines[0], `"ID":"`+id+`"`) {
			t.Fatalf("fork at %q = %s", test.anchor, encoded)
		}
		var last struct {
			Data struct {
				Item struct {
					Sequence int
					Kind     string
					Data     nativeFork
				}
			} `json:"data"`
		}
		if err := json.Unmarshal([]byte(lines[len(lines)-1]), &last); err != nil {
			t.Fatal(err)
		}
		if item := last.Data.Item; item.Sequence != test.items+1 || item.Kind != "fork" || item.Data != (nativeFork{ParentID: "parent", PreviousTurnID: test.turn}) {
			t.Fatalf("fork record = %#v", item)
		}
		if err := deleteNativeFork(t.Context(), dataDir, "parent", id); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(nativeSessionPath(dataDir, id)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("child remains: %v", err)
		}
	}
	after, err := os.ReadFile(nativeSessionPath(dataDir, "parent"))
	if err != nil || string(after) != nativeParentLog {
		t.Fatalf("parent changed: %v", err)
	}
	if _, err := forkNativeSession(t.Context(), dataDir, "parent", "missing"); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("missing anchor: %v", err)
	}
	if err := deleteNativeFork(t.Context(), dataDir, "parent", "parent"); err == nil {
		t.Fatal("parent deletion accepted")
	}
	if err := deleteNativeFork(t.Context(), dataDir, "parent", "../parent"); err == nil {
		t.Fatal("path traversal accepted")
	}
}

func TestUnrealIsolatedForkRemovesOnlyChildAfterHostFailure(t *testing.T) {
	dataDir := nativeForkFixture(t)
	driver := New(nil, nil)
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return nil, errors.New("host failed")
	}
	_, err := driver.ForkIntoHost(t.Context(), "parent", "ao-request-1", ports.ChatStartConfig{
		SessionID: "side", DataDir: dataDir, WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeBypassPermissions,
	})
	if err == nil {
		t.Fatal("host failure ignored")
	}
	sessions, err := filepath.Glob(filepath.Join(nativeSessionDirectory(dataDir), "*"))
	if err != nil || len(sessions) != 1 || sessions[0] != nativeSessionPath(dataDir, "parent") {
		t.Fatalf("sessions after failure: %v %v", sessions, err)
	}
}
