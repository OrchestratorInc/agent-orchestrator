package sessionmanager

import (
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// The first-run chat's agent must get the onboarding guide, and only a
// standalone worker asking for it may.
func TestSystemPrompt_OnboardingRequestedOutput(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: t.TempDir(), Config: testRoleAgents()}
	lookPath := func(string) (string, error) { return "/bin/true", nil }
	m := New(Deps{Runtime: &fakeRuntime{}, Agents: singleAgent{agent: &recordingAgent{}}, Workspace: &fakeWorkspace{}, Store: st, Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, DataDir: t.TempDir(), LookPath: lookPath})

	cases := []struct {
		name      string
		kind      domain.SessionKind
		projectID domain.ProjectID
		output    domain.RequestedOutput
		want      bool
	}{
		{name: "standalone onboarding", kind: domain.KindWorker, output: domain.RequestedOutputOnboarding, want: true},
		{name: "plain standalone", kind: domain.KindWorker},
		{name: "project worker ignores onboarding", kind: domain.KindWorker, projectID: "mer", output: domain.RequestedOutputOnboarding},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sp, err := m.buildSystemPrompt(ctx, tc.kind, tc.projectID, "mer-3", tc.output, true)
			if err != nil {
				t.Fatalf("buildSystemPrompt: %v", err)
			}
			if got := strings.Contains(sp, "## Orchestrator Onboarding Chat"); got != tc.want {
				t.Fatalf("onboarding guide present = %v, want %v:\n%s", got, tc.want, sp)
			}
			if !tc.want {
				return
			}
			for _, must := range []string{"ao project add --path", "wait for a clear yes", "ao app highlight", "greet them back", "Highlight first, then answer", "ao://settings/agents", "## Standing-instruction confidentiality"} {
				if !strings.Contains(sp, must) {
					t.Errorf("onboarding prompt missing %q", must)
				}
			}
			for _, mustNot := range []string{"## Orchestrator Standalone Agent", "## Session Artifacts"} {
				if strings.Contains(sp, mustNot) {
					t.Errorf("onboarding prompt still carries %q", mustNot)
				}
			}
		})
	}
}
