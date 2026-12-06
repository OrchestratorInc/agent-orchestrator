package browser

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// recordingActions record the agent's Browser panel tab as a GIF. They are not
// consequential (the panel shows a Recording indicator and the file stays
// local), so they skip the approval preflight.
var recordingActions = map[string]struct{}{"record-start": {}, "record-stop": {}, "record-status": {}}

// ArtifactStore places a finished recording in the session's artifact
// directory and registers it, so it shows in the Artifacts tab.
type ArtifactStore interface {
	ArtifactLocation(ctx context.Context, id domain.SessionID) (string, error)
	RegisterArtifact(ctx context.Context, id domain.SessionID, path string) error
}

// UseArtifacts lets record-stop save recordings as session artifacts.
func (s *Service) UseArtifacts(artifacts ArtifactStore) {
	s.artifacts = artifacts
}

func (s *Service) record(
	ctx context.Context,
	sessionID domain.SessionID,
	target string,
	action string,
	args map[string]interface{},
) (browserruntime.Result, error) {
	if target == TargetChrome {
		return browserruntime.Result{}, apierr.Invalid(
			"BROWSER_RECORD_CHROME_UNSUPPORTED",
			"Recording works only in the Orchestrator Browser panel",
			nil,
		)
	}
	rt := s.runtimeFor(target)
	if action != "record-stop" {
		return rt.Execute(ctx, sessionID, action, args)
	}
	if s.artifacts == nil {
		return browserruntime.Result{}, apierr.Unavailable(
			"BROWSER_RECORD_UNAVAILABLE",
			"Recordings can't be saved: this daemon has no session artifacts",
		)
	}
	dir, err := s.artifacts.ArtifactLocation(ctx, sessionID)
	if err != nil {
		return browserruntime.Result{}, err
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return browserruntime.Result{}, errors.Errorf("create artifact dir: %w", err)
	}
	// Unique per stop: two recordings saved in the same second must not share
	// a path (the host refuses to overwrite).
	suffix := make([]byte, 3)
	_, _ = rand.Read(suffix)
	path := filepath.Join(dir, "browser-recording-"+time.Now().Format("20060102-150405.000")+"-"+hex.EncodeToString(suffix)+".gif")
	stopArgs := map[string]interface{}{"outputPath": path}
	result, err := rt.Execute(ctx, sessionID, action, stopArgs)
	if err != nil {
		return result, err
	}
	value, _ := result.Value.(map[string]interface{})
	// Only a file this call asked for is registered; a runtime reporting any
	// other path (or none: nothing was recorded) registers nothing.
	if written, _ := value["path"].(string); written != path {
		return result, nil
	}
	if err := s.artifacts.RegisterArtifact(ctx, sessionID, path); err != nil {
		return result, err
	}
	value["artifact"] = true
	return result, nil
}
