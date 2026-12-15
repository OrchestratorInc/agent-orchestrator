package sentryobs

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"

	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestCaptureHelperRecordSendsTheHelperOriginStack(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { finishBackgroundCaptureTest(t) })
	SetPolicyCheck(func(context.Context) bool { return true })
	CaptureHelperRecord(context.Background(), helpererrors.Record{
		V: 1, Process: helpererrors.ProcessChatHost, Kind: helpererrors.KindExit, ErrorType: "filesystem",
		At: time.Now(),
		Frames: []helpererrors.Frame{
			{Function: "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost.listen", File: "/home/builder/src/backend/internal/adapters/chatdriver/persistenthost/host.go", Line: 41},
			{Function: "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost.Run", File: "/home/builder/src/backend/internal/adapters/chatdriver/persistenthost/host.go", Line: 12},
			{Function: "main.main", File: "/home/builder/src/backend/cmd/ao-chat-host/main.go", Line: 9},
		},
	})
	event := <-transport.events
	if event.Tags["component"] != "chat_host" || event.Tags["operation"] != "helper_exit" || event.Tags["error_type"] != "filesystem" {
		t.Fatalf("helper capture tags = %+v", event.Tags)
	}
	if !strings.HasPrefix(event.Message, "Helper process exited with an error") {
		t.Fatalf("helper capture message = %q", event.Message)
	}
	if len(event.Exception) == 0 || event.Exception[len(event.Exception)-1].Stacktrace == nil {
		t.Fatalf("helper capture has no stack: %+v", event.Exception)
	}
	frames := event.Exception[len(event.Exception)-1].Stacktrace.Frames
	// Sentry orders frames oldest first; the origin is last.
	origin := frames[len(frames)-1]
	if len(frames) != 3 || origin.Function != "listen" || origin.Lineno != 41 || !origin.InApp ||
		strings.Contains(origin.Filename, "builder") {
		t.Fatalf("helper frames = %+v", frames)
	}
	if len(event.Fingerprint) != 1 || !safeFingerprint.MatchString(event.Fingerprint[0]) {
		t.Fatalf("helper fingerprint = %v", event.Fingerprint)
	}
}

func TestCaptureHelperRecordRespectsConsentAndValidation(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { finishBackgroundCaptureTest(t) })
	rec := helpererrors.Record{V: 1, Process: helpererrors.ProcessMCP, Kind: helpererrors.KindPanic, ErrorType: "unknown", At: time.Now(),
		Frames: []helpererrors.Frame{{Function: "main.main", Line: 3}}}
	SetPolicyCheck(func(context.Context) bool { return false })
	CaptureHelperRecord(context.Background(), rec)
	SetPolicyCheck(func(context.Context) bool { return true })
	bad := rec
	bad.Process = "free text"
	CaptureHelperRecord(context.Background(), bad)
	select {
	case event := <-transport.events:
		t.Fatalf("unexpected capture: %+v", event)
	case <-time.After(50 * time.Millisecond):
	}
}

// The exit code a helper recorded reaches Sentry as a tag, so a helper exit
// says how its child process ended.
func TestCaptureHelperRecordTagsTheExitCode(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { finishBackgroundCaptureTest(t) })
	SetPolicyCheck(func(context.Context) bool { return true })
	code := 137
	CaptureHelperRecord(context.Background(), helpererrors.Record{
		V: 1, Process: helpererrors.ProcessChatHost, Kind: helpererrors.KindExit, ErrorType: "exec_exit", ExitCode: &code,
		At: time.Now(), Frames: []helpererrors.Frame{{Function: "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost.Run", Line: 12}},
	})
	event := <-transport.events
	if event.Tags["exit_code"] != "137" {
		t.Fatalf("helper capture tags = %+v, want exit_code 137", event.Tags)
	}
}
