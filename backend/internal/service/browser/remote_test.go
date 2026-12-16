package browser

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type fakeRemote struct {
	forwarded [][]string
	files     map[string]string
	err       error
}

func (f *fakeRemote) Forward(_ context.Context, args []string, files map[string]string) (RemoteResponse, error) {
	if f.err != nil {
		return RemoteResponse{}, f.err
	}
	f.forwarded = append(f.forwarded, slices.Clone(args))
	f.files = files
	return RemoteResponse{Output: "ok"}, nil
}

func TestExecuteRemoteForwardsCommands(t *testing.T) {
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	svc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID: "s1", Metadata: domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, &argsRuntime{}, authority)

	if _, err := svc.ExecuteRemote(context.Background(), "s1", token, []string{"snapshot"}, nil); apiErrorCode(err) != "BROWSER_REMOTE_UNAVAILABLE" {
		t.Fatalf("missing remote err = %v", err)
	}

	remote := &fakeRemote{}
	svc.UseRemoteBrowser(remote)

	if _, err := svc.ExecuteRemote(context.Background(), "s1", "bad-token", []string{"snapshot"}, nil); err == nil {
		t.Fatal("expected invalid capability error")
	}

	files := map[string]string{"/tmp/a.txt": "YQ=="}
	out, err := svc.ExecuteRemote(context.Background(), "s1", token, []string{"click", "@e2"}, files)
	if err != nil || out.Output != "ok" {
		t.Fatalf("out=%+v err=%v", out, err)
	}
	if len(remote.forwarded) != 1 || !slices.Equal(remote.forwarded[0], []string{"click", "@e2"}) {
		t.Fatalf("forwarded = %v", remote.forwarded)
	}
	if remote.files["/tmp/a.txt"] != "YQ==" {
		t.Fatalf("files = %v", remote.files)
	}

	remote.err = errors.New("connection refused")
	if _, err := svc.ExecuteRemote(context.Background(), "s1", token, []string{"snapshot"}, nil); apiErrorCode(err) != "BROWSER_REMOTE_UNREACHABLE" {
		t.Fatalf("unreachable err = %v", err)
	}
}
