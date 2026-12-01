package tmux

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestCreatePlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	cfg := func() ports.RuntimeConfig {
		return ports.RuntimeConfig{SessionID: "s1", WorkspacePath: t.TempDir(), Argv: []string{"codex"}}
	}
	for name, tc := range map[string]struct {
		edit   func(*ports.RuntimeConfig)
		failOn string
		want   errid.ID
	}{
		"no workspace":           {edit: func(c *ports.RuntimeConfig) { c.WorkspacePath = "" }, want: errid.RuntimeTmuxWorkspaceCheckInvalidRequest},
		"no launch command":      {edit: func(c *ports.RuntimeConfig) { c.Argv = nil }, want: errid.RuntimeTmuxLaunchCommandCheckInvalidRequest},
		"new-session fails":      {failOn: "new-session", want: errid.RuntimeTmuxSessionNew},
		"pane in another folder": {failOn: "set-option", want: errid.RuntimeTmuxPaneDirVerify},
	} {
		r, _ := newTestRuntime(0)
		if tc.failOn != "" {
			r.runner = &fakeRunnerSelectiveErr{exitErrOn: tc.failOn}
		}
		c := cfg()
		if tc.edit != nil {
			tc.edit(&c)
		}
		_, err := r.Create(ctx, c)
		if got, ok := errid.Of(err); !ok || got != tc.want {
			t.Errorf("%s: error %v has ID %q, want %s", name, err, got, tc.want)
		}
	}
}
