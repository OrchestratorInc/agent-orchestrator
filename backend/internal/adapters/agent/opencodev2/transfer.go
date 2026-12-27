package opencodev2

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/datadirlock"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

var sessionIDPattern = regexp.MustCompile(`^ses_[A-Za-z0-9]{1,64}$`)

// ExportConversation returns session id as `opencode session export` writes
// it: {"info": {...}, "messages": [...]}.
func (p *Plugin) ExportConversation(ctx context.Context, id string, env map[string]string) ([]byte, error) {
	if !sessionIDPattern.MatchString(id) {
		return nil, errors.Errorf("opencode-v2: invalid session id %q", id)
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	home, err := prepareSessionStore(ctx, binary, id, env, true)
	if err != nil {
		return nil, err
	}
	return exportSession(ctx, binary, home, "", id, env, true)
}

func restoreSessionMedia(ctx context.Context, binary, home, id string, env map[string]string, previousHomes ...string) ([]string, error) {
	hashes, err := opencode.RestoreV2SessionMedia(ctx, home, id, env, previousHomes...)
	if len(hashes) == 0 || !errors.Is(err, os.ErrNotExist) {
		return hashes, err
	}
	// A fresh project may not have a data directory yet. Let OpenCode create
	// its own root before we restore files inside it, even on the first resume.
	if _, initErr := runSessionCommand(ctx, binary, home, home, env, "debug", "paths"); initErr != nil {
		return hashes, errors.Join(err, initErr)
	}
	return opencode.RestoreV2SessionMedia(ctx, home, id, env, previousHomes...)
}

func exportSession(ctx context.Context, binary, home, cwd, id string, env map[string]string, requireMedia bool, previousHomes ...string) ([]byte, error) {
	hashes, restoreErr := restoreSessionMedia(ctx, binary, home, id, env, previousHomes...)
	out, err := runSessionCommand(ctx, binary, home, cwd, env, "session", "export", id, "--standalone")
	if err != nil {
		return nil, err
	}
	got, err := ExportedSessionID(out)
	if err != nil {
		return nil, err
	}
	if got != id {
		return nil, errors.Errorf("opencode-v2: export of %s returned session %s", id, got)
	}
	if mediaErr := errors.Join(restoreErr, verifySessionMedia(out, hashes)); mediaErr != nil {
		if requireMedia {
			return nil, errors.Errorf("opencode-v2: verify exported attachments: %w", mediaErr)
		}
		slog.WarnContext(ctx, "opencode-v2: resuming previous conversation with unavailable attachments", "error", mediaErr)
	}
	return out, nil
}

// OpenCode can return the right session ID but substitute text for unavailable media.
func verifySessionMedia(doc []byte, hashes []string) error {
	if len(hashes) == 0 {
		return nil
	}
	var exported struct {
		Messages []struct {
			Files   []struct{ Data []byte }
			Content []struct {
				State struct{ Content []struct{ URI string } }
			}
		}
	}
	if err := json.Unmarshal(doc, &exported); err != nil {
		return errors.Errorf("opencode-v2: read exported attachments: %w", err)
	}
	found := make(map[string]bool)
	for _, m := range exported.Messages {
		for _, f := range m.Files {
			found[fmt.Sprintf("%x", sha256.Sum256(f.Data))] = true
		}
		for _, part := range m.Content {
			for _, item := range part.State.Content {
				if _, b64, ok := strings.Cut(item.URI, ";base64,"); ok {
					if data, err := base64.StdEncoding.DecodeString(b64); err == nil {
						found[fmt.Sprintf("%x", sha256.Sum256(data))] = true
					}
				}
			}
		}
	}
	for _, hash := range hashes {
		if !found[hash] {
			return errors.New("opencode-v2: session export is missing an attachment")
		}
	}
	return nil
}

var privateSnapshotEnv = map[string]string{"OPENCODE_CONFIG_PROJECT_DISABLE": "1", "OPENCODE_DATA_DIR": ""}

const sessionImportLock = ".opencode-session-import.lock"

func sessionDataHome(ctx context.Context, binary, id string, env map[string]string) (string, error) {
	home, err := prepareSessionStore(ctx, binary, id, env, false)
	if err != nil || id == "" {
		return home, err
	}
	if _, err := restoreSessionMedia(ctx, binary, home, id, env); err != nil {
		slog.WarnContext(ctx, "opencode-v2: could not restore session attachments", "error", err)
	}
	return home, ctx.Err()
}

func prepareSessionStore(ctx context.Context, binary, id string, env map[string]string, requireMedia bool) (string, error) {
	home, err := DataHome(ctx)
	if err != nil || id == "" {
		return home, err
	}
	database := launchEnv(env, "OPENCODE_DB")
	if database == "" || database == opencode.V2DatabaseName || database == ":memory:" {
		return home, ctx.Err()
	}
	lock, err := datadirlock.AcquireNamed(ctx, home, sessionImportLock, time.Minute)
	if err != nil {
		return "", err
	}
	defer func() { _ = lock.Release() }()
	snapshot, err := opencode.V2SessionSnapshot(ctx, home, database, id)
	if err != nil || snapshot == "" {
		return home, err
	}
	defer func() { _ = os.RemoveAll(snapshot) }()
	// Both commands need the session’s media root, but each still has its own database.
	recipient := maps.Clone(privateSnapshotEnv)
	for _, key := range []string{"XDG_DATA_HOME", "HOME", "USERPROFILE"} {
		if value, ok := env[key]; ok {
			recipient[key] = value
		}
	}
	doc, err := exportSession(ctx, binary, snapshot, snapshot, id, recipient, requireMedia, home, filepath.Dir(home))
	if err != nil {
		return "", errors.Errorf("opencode-v2: export previous session: %w", err)
	}
	file := filepath.Join(snapshot, "session.json")
	if err := os.WriteFile(file, doc, 0o600); err != nil {
		return "", err
	}
	if _, err := runSessionCommand(ctx, binary, home, home, recipient, sessionImportArgs(doc, file)...); err != nil {
		return "", errors.Errorf("opencode-v2: preserve previous session: %w", err)
	}
	return home, nil
}

// ImportOpenCode1 replaces the session id here with its current version in
// store, an OpenCode 1 data directory.
func (p *Plugin) ImportOpenCode1(ctx context.Context, store, id, cwd string, env map[string]string) error {
	if !sessionIDPattern.MatchString(id) {
		return errors.Errorf("opencode-v2: invalid session id %q", id)
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return err
	}
	home, err := DataHome(ctx)
	if err != nil {
		return err
	}
	snapshot, err := opencode.V1SessionSnapshot(ctx, home, store, launchEnv(env, "OPENCODE_DB"), id)
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(snapshot) }()
	if err := convertOpenCode1(ctx, binary, snapshot, id); err != nil {
		return err
	}
	doc, err := runSessionCommand(ctx, binary, snapshot, snapshot, privateSnapshotEnv, "session", "export", id, "--standalone")
	if err != nil {
		return err
	}
	got, err := p.ImportConversation(ctx, doc, cwd, env)
	if err == nil && got != id {
		err = errors.Errorf("opencode-v2: export of %s returned session %s", id, got)
	}
	return err
}

// OpenCode 2 converts in the background, so a short command exits too early.
func convertOpenCode1(ctx context.Context, binary, snapshot, id string) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, binary, "acp")
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = snapshot
	cmd.Env = sessionCommandEnv(snapshot, privateSnapshotEnv)
	if _, err := cmd.StdinPipe(); err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	for {
		if done, _ := opencode.V1SessionConverted(ctx, snapshot, id); done {
			cancel()
			<-exited
			return nil
		}
		select {
		case exit := <-exited:
			return errors.Errorf("opencode-v2: convert OpenCode 1 session: %w", cmp.Or(ctx.Err(), exit, errors.New("stopped early")))
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// ImportConversation places data, a `session export` document, as a session
// run in cwd and returns its id. OpenCode refuses an id it already has, so a
// copy here (the one left when the session moved away) is deleted first. That
// copy is deleted only once it is backed up: exported, and the export names
// this session. The backup is put back if the import fails, so a failed move
// never leaves this machine without the conversation. Only OpenCode's own
// "Session not found" says there is no copy to back up; any other export
// failure (a timeout, a store it cannot read) leaves the copy alone and the
// import is refused.
func (p *Plugin) ImportConversation(ctx context.Context, data []byte, cwd string, env map[string]string) (string, error) {
	id, err := ExportedSessionID(data)
	if err != nil {
		return "", err
	}
	moved, err := writeTempDocument(data)
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(moved) }()
	home, err := DataHome(ctx)
	if err != nil {
		return "", err
	}
	lock, err := datadirlock.AcquireNamed(ctx, home, sessionImportLock, time.Minute)
	if err != nil {
		return "", err
	}
	defer func() { _ = lock.Release() }()
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return "", err
	}
	previous, err := exportSession(ctx, binary, home, cwd, id, env, true)
	switch {
	case err == nil:
		if _, err := p.run(ctx, cwd, env, "session", "delete", id, "--standalone"); err != nil {
			// The delete may have removed it before it failed.
			return "", p.putBack(ctx, id, previous, cwd, env, err)
		}
	case sessionNotFound(err, id):
		// No copy here: nothing to back up or delete.
		previous = nil
	default:
		return "", errors.Errorf("opencode-v2: the conversation here could not be backed up, so it was not replaced: %w", err)
	}
	if _, err := p.run(ctx, cwd, env, "session", "import", moved, "--directory", cwd, "--standalone"); err != nil {
		if previous != nil {
			return "", p.putBack(ctx, id, previous, cwd, env, err)
		}
		return "", err
	}
	return id, nil
}

// putBack restores backup, the copy deleted to make way for an import that
// then failed with cause. Session id as OpenCode holds it then decides: the
// copy from before (its delete failed before removing it) is left; a session
// the import wrote before it failed is deleted, since OpenCode refuses to
// import over it; then the backup is imported. It runs even when ctx is
// cancelled, which may be why the import failed: a cancelled move must not
// cost the copy that was here. Each command is bounded by run's own timeout.
func (p *Plugin) putBack(ctx context.Context, id string, backup []byte, cwd string, env map[string]string, cause error) error {
	ctx = context.WithoutCancel(ctx)
	current, err := p.run(ctx, cwd, env, "session", "export", id, "--standalone")
	switch {
	case err == nil && bytes.Equal(current, backup):
		return cause
	case err == nil:
		if _, err := p.run(ctx, cwd, env, "session", "delete", id, "--standalone"); err != nil {
			return errors.Errorf("%w; the copy from before could not be put back: %w", cause, err)
		}
	case !sessionNotFound(err, id):
		return errors.Errorf("%w; could not tell whether the copy from before is still here: %w", cause, err)
	}
	if err := p.restoreConversation(ctx, backup, env); err != nil {
		return errors.Errorf("%w; the copy from before could not be put back: %w", cause, err)
	}
	return cause
}

// restoreConversation imports a session's earlier export back where it ran.
func (p *Plugin) restoreConversation(ctx context.Context, doc []byte, env map[string]string) error {
	file, err := writeTempDocument(doc)
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file) }()
	_, err = p.run(ctx, "", env, sessionImportArgs(doc, file)...)
	return err
}

func sessionImportArgs(doc []byte, file string) []string {
	var parsed struct {
		Info struct {
			Location struct {
				Directory string `json:"directory"`
			} `json:"location"`
		} `json:"info"`
	}
	args := []string{"session", "import", file, "--standalone"}
	if json.Unmarshal(doc, &parsed) == nil && parsed.Info.Location.Directory != "" {
		args = []string{"session", "import", file, "--directory", parsed.Info.Location.Directory, "--standalone"}
	}
	return args
}

// writeTempDocument writes a session export document to a temp file.
func writeTempDocument(data []byte) (string, error) {
	file, err := os.CreateTemp("", "ao-opencode-import-*.json")
	if err != nil {
		return "", err
	}
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}

// ExportedSessionID is the session id a `session export` document names.
func ExportedSessionID(data []byte) (string, error) {
	var doc struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(data, &doc); err != nil || !sessionIDPattern.MatchString(doc.Info.ID) {
		return "", errors.Errorf("opencode-v2: not a session export document")
	}
	return doc.Info.ID, nil
}

// run runs the OpenCode 2 CLI on its isolated data home with a private server.
func (p *Plugin) run(ctx context.Context, dir string, env map[string]string, args ...string) ([]byte, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	home, err := DataHome(ctx)
	if err != nil {
		return nil, err
	}
	return runSessionCommand(ctx, binary, home, dir, env, args...)
}

func runSessionCommand(ctx context.Context, binary, home, dir string, env map[string]string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, binary, args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = dir
	cmd.Env = sessionCommandEnv(home, env)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, &runError{args: args, err: err, stderr: string(bytes.TrimSpace(stderr.Bytes()))}
	}
	return out, nil
}

func sessionCommandEnv(home string, env map[string]string) []string {
	out := os.Environ()
	for key, value := range env {
		out = append(out, key+"="+value)
	}
	return append(out, opencode.V2StoreEnv(home)...)
}

// runError is a failed opencode command, with what it wrote to stderr.
type runError struct {
	args   []string
	err    error
	stderr string
}

func (e *runError) Error() string {
	return fmt.Sprintf("opencode-v2: %s %s: %v: %s", e.args[0], e.args[1], e.err, e.stderr)
}

func (e *runError) Unwrap() error { return e.err }

// sessionNotFound reports OpenCode saying it has no session id: `session
// export` exits with an error and "Session not found: <id>" on stderr. A
// command that failed any other way (a timeout, a store it could not read)
// says nothing about whether the session exists.
func sessionNotFound(err error, id string) bool {
	var failed *runError
	if !errors.As(err, &failed) {
		return false
	}
	var exit *exec.ExitError
	if !errors.As(failed.err, &exit) {
		return false
	}
	for _, line := range strings.Split(failed.stderr, "\n") {
		if strings.TrimSpace(line) == "Session not found: "+id {
			return true
		}
	}
	return false
}
