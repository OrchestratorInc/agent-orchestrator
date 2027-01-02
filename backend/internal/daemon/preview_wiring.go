package daemon

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
)

// previewExitSessions is the slice of the session service the managed preview
// exit callback needs: read the current preview URL and clear it.
type previewExitSessions interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	SetPreview(ctx context.Context, id domain.SessionID, previewURL string) (domain.Session, error)
}

// wireManagedPreviewExit registers the OnExit callback that clears a session's
// preview URL when its managed preview server crashes after launch.
func wireManagedPreviewExit(managedPreview *previewserver.Manager, sessions previewExitSessions, log *slog.Logger) {
	managedPreview.SetOnExit(managedPreviewExitFunc(sessions, log))
}

// managedPreviewExitFunc returns the OnExit callback. It fires from the
// preview manager's wait goroutine when a managed server exits without a
// user-initiated stop. It clears the session's preview URL only when the
// current preview URL still points at the failed server, so an unrelated
// static-file preview or an already-restarted server is not clobbered. The
// session update fans out to the renderer via the existing CDC
// session_updated event (issue #4500).
func managedPreviewExitFunc(sessions previewExitSessions, log *slog.Logger) previewserver.OnExitFunc {
	return func(ctx context.Context, id domain.SessionID, status previewserver.Status) {
		sess, err := sessions.Get(ctx, id)
		if err != nil {
			log.Warn("fetch session to clear preview URL after managed preview crash", "session", id, "err", err)
			return
		}
		if status.URL == "" || sess.Metadata.PreviewURL != status.URL {
			return
		}
		if _, err := sessions.SetPreview(ctx, id, ""); err != nil {
			log.Warn("clear preview URL after managed preview crash", "session", id, "err", err)
		}
	}
}

type recipeStopper interface {
	StopRecipe(context.Context, domain.SessionID) (previewserver.Status, error)
}

// sessionAppStopper stops the app of .ao/verify.json that a session keeps
// running, and clears it from the session's Browser panel. A dev server of
// .ao/launch.json is left to the session.
func sessionAppStopper(managedPreview recipeStopper, sessions previewExitSessions, log *slog.Logger) func(context.Context, domain.SessionID) {
	clearURL := managedPreviewExitFunc(sessions, log)
	return func(ctx context.Context, id domain.SessionID) {
		stopped, err := managedPreview.StopRecipe(ctx, id)
		if err != nil {
			log.Warn("stop a session's app", "session", id, "err", err)
		}
		if stopped.URL != "" {
			clearURL(ctx, id, stopped)
		}
	}
}

// testSuiteSwitch brings the agents' guides in line with the Test suite switch. Off also stops the apps that sessions keep running.
func testSuiteSwitch(dataDir string, running func() []domain.SessionID, stopApp func(context.Context, domain.SessionID), log *slog.Logger) func(context.Context, bool) {
	return func(ctx context.Context, on bool) {
		if err := skillassets.SwitchTestSuite(dataDir, on); err != nil {
			log.Warn("write the guides for the Test suite switch", "err", err)
		}
		if on {
			return
		}
		for _, id := range running() {
			go stopApp(context.WithoutCancel(ctx), id)
		}
	}
}
