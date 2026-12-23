package daemon

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/push"
	projectsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/project"
)

type pushIdentityFake struct {
	view projectsvc.IdentityView
	ok   bool
	err  error
}

func (f pushIdentityFake) Identity(context.Context, domain.ProjectID) (projectsvc.IdentityView, bool, error) {
	return f.view, f.ok, f.err
}

func TestPushOrchestratorsShowOnlyAnOrchestratorThatChats(t *testing.T) {
	juno := projectsvc.IdentityView{OrchestratorID: "6f1c", Name: "Juno", Color: "violet.listener"}
	noChat := juno
	noChat.ChatUnsupported = true
	for name, tc := range map[string]struct {
		fake pushIdentityFake
		want push.Orchestrator
		ok   bool
	}{
		"orchestrator":            {pushIdentityFake{view: juno, ok: true}, push.Orchestrator{ID: "6f1c", Name: "Juno", Look: "violet.listener"}, true},
		"agent cannot chat":       {pushIdentityFake{view: noChat, ok: true}, push.Orchestrator{}, false},
		"unknown project":         {pushIdentityFake{}, push.Orchestrator{}, false},
		"projects cannot be read": {pushIdentityFake{view: juno, ok: true, err: errors.New("db closed")}, push.Orchestrator{}, false},
	} {
		got, ok := pushOrchestrators{identities: tc.fake}.OrchestratorIdentity(t.Context(), "release-app")
		if got != tc.want || ok != tc.ok {
			t.Errorf("%s: got %+v %v, want %+v %v", name, got, ok, tc.want, tc.ok)
		}
	}
}
