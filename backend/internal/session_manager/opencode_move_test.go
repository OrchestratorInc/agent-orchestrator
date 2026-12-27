package sessionmanager

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type openCode1Agent struct {
	fakeAgent
	err error
}

func (a openCode1Agent) ResolveBinary(context.Context) (string, error) { return "opencode", a.err }
func (openCode1Agent) NativeSessionConfigDir(context.Context, map[string]string) (string, error) {
	return "/v1", nil
}

type openCode2Agent struct {
	fakeAgent
	imported *[]string
	err      error
}

func (a openCode2Agent) ImportOpenCode1(_ context.Context, store, id, _ string, _ map[string]string) error {
	*a.imported = append(*a.imported, store+"/"+id)
	return a.err
}

func TestMoveToOpenCode2(t *testing.T) {
	onlyV2 := &opencode.IncompatibleVersionError{ExpectedMajor: 1, FoundMajor: 2}
	const raw, tagged = "ses_1", "ao-harness:opencode-v2:ses_1"
	for _, tc := range []struct {
		name         string
		mode         domain.SessionMode
		v1Err, v2Err error
		wantHarness  domain.AgentHarness
		wantImport   bool
	}{
		{name: "chat", mode: domain.SessionModeChat, v1Err: onlyV2, wantHarness: domain.HarnessOpenCodeV2, wantImport: true},
		{name: "terminal", mode: domain.SessionModeTUI, v1Err: onlyV2, wantHarness: domain.HarnessOpenCodeV2, wantImport: true},
		{name: "OpenCode 1 installed", mode: domain.SessionModeChat, wantHarness: domain.HarnessOpenCode},
		{name: "version unknown", mode: domain.SessionModeChat, v1Err: context.DeadlineExceeded, wantHarness: domain.HarnessOpenCode},
		{name: "import fails", mode: domain.SessionModeChat, v1Err: onlyV2, v2Err: errors.New("locked"), wantHarness: domain.HarnessOpenCode, wantImport: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, now := context.Background(), time.Now()
			st := sqlitetest.MustOpenAt(t, t.TempDir())
			if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: t.TempDir(), RegisteredAt: now}); err != nil {
				t.Fatal(err)
			}
			chat := tc.mode == domain.SessionModeChat
			rec := domain.SessionRecord{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessOpenCode, Mode: tc.mode, CreatedAt: now, UpdatedAt: now,
				Activity: domain.Activity{State: domain.ActivityExited, LastActivityAt: now}}
			if chat {
				rec.Metadata.ProviderConversationID = raw
			} else {
				rec.Metadata.AgentSessionID = raw
			}
			rec, err := st.CreateSession(ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			if chat {
				if _, err := st.CreateConversation(ctx, "conv", domain.ConversationScopeSession, rec.ProjectID, rec.ID, now); err != nil {
					t.Fatal(err)
				}
			}
			var imported []string
			m := New(Deps{Store: st, Lifecycle: &fakeLCM{}, DataDir: t.TempDir(), Agents: testAgentRegistry{
				domain.HarnessOpenCode:   openCode1Agent{err: tc.v1Err},
				domain.HarnessOpenCodeV2: openCode2Agent{imported: &imported, err: tc.v2Err},
			}})

			_, release, err := m.moveToOpenCode2(ctx, "resume", rec, domain.ProjectRecord{}, "/w")
			release()

			if (tc.v2Err != nil) != errors.Is(err, ports.ErrOpenCodeHistoryNotMoved) || tc.v2Err == nil && err != nil {
				t.Fatalf("error = %v", err)
			}
			if got := slices.Contains(imported, "/v1/"+raw); got != tc.wantImport {
				t.Fatalf("imported %v, want %v", imported, tc.wantImport)
			}
			after, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantProvider := rec.Metadata.ProviderConversationID
			if chat && tc.wantHarness == domain.HarnessOpenCodeV2 {
				wantProvider = tagged
			}
			if after.Harness != tc.wantHarness || after.Metadata.ProviderConversationID != wantProvider || after.Metadata.AgentSessionID != rec.Metadata.AgentSessionID {
				t.Fatalf("session = %s %+v", after.Harness, after.Metadata)
			}
			if chat {
				if branch, err := st.ConversationBranch(ctx, "conv", "conv:root"); err != nil || branch.ProviderConversationID != wantProvider {
					t.Fatalf("branch = %q, %v; want %q", branch.ProviderConversationID, err, wantProvider)
				}
			}
			if tc.wantHarness == domain.HarnessOpenCodeV2 {
				if err := st.MoveSessionHarness(ctx, rec, domain.HarnessOpenCodeV2, raw, "ses_2"); err == nil {
					t.Fatal("a session that already moved was moved again")
				}
			}
		})
	}
}
