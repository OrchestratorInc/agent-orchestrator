package perplexity

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const (
	commandTimeout = 15 * time.Second
	panePrefix     = "ao:"
)

var sessionIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func paneID(sessionID, launchID string) string { return panePrefix + sessionID + ":" + launchID }

// paneOwner reads back the AO session and launch paneID recorded.
func paneOwner(pane string) (domain.SessionID, string) {
	owner := strings.TrimPrefix(pane, "custom:"+panePrefix)
	split := strings.LastIndexByte(owner, ':')
	if split < 0 {
		return "", ""
	}
	return domain.SessionID(owner[:split]), owner[split+1:]
}

type paneRecord struct {
	Pane   string `json:"pane"`
	Folder string `json:"folder"`
	Task   string `json:"task"`
}

// ResolveNativeSessionID reads the session Perplexity recorded for this launch's terminal.
func (*Plugin) ResolveNativeSessionID(ctx context.Context, cfg ports.NativeSessionResolveConfig) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if cfg.SessionID == "" || cfg.LaunchID == "" {
		return "", false, nil
	}
	want := "custom:" + paneID(string(cfg.SessionID), cfg.LaunchID)
	return findPaneSession(cfg.Env, func(record paneRecord) bool { return record.Pane == want })
}

func latestPaneSession(env map[string]string, sessionID, workspace string) (string, bool, error) {
	if sessionID == "" || workspace == "" {
		return "", false, nil
	}
	prefix, folder := "custom:"+paneID(sessionID, ""), canonicalPath(workspace)
	return findPaneSession(env, func(record paneRecord) bool {
		return strings.HasPrefix(record.Pane, prefix) && canonicalPath(record.Folder) == folder
	})
}

// findPaneSession returns the last match in panes.jsonl. `session show last` is not used: for a
// terminal with no session yet it answers with another session of the folder.
func findPaneSession(env map[string]string, match func(paneRecord) bool) (string, bool, error) {
	files, err := runtimeFiles(env, "panes.jsonl")
	if err != nil {
		return "", false, err
	}
	found := ""
	for _, file := range files {
		data, err := os.ReadFile(file) //nolint:gosec // Perplexity's own state file
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", false, errors.Errorf("perplexity: read terminal records: %w", err)
		}
		lines := bufio.NewScanner(bytes.NewReader(data))
		lines.Buffer(nil, 1<<20)
		for lines.Scan() {
			var record paneRecord
			if json.Unmarshal(lines.Bytes(), &record) == nil && sessionIDPattern.MatchString(record.Task) && match(record) {
				found = record.Task
			}
		}
		if err := lines.Err(); err != nil {
			return "", false, errors.Errorf("perplexity: read terminal records: %w", err)
		}
	}
	return found, found != "", nil
}

func perplexityRuntimeDir(env map[string]string) (string, error) {
	home, err := perplexityHome(env)
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".perplexity", "computer", "runtime"), nil
}

func runtimeFiles(env map[string]string, pattern ...string) ([]string, error) {
	dir, err := perplexityRuntimeDir(env)
	if err != nil {
		return nil, err
	}
	return filepath.Glob(filepath.Join(append([]string{dir, "*"}, pattern...)...))
}

func perplexityHome(env map[string]string) (string, error) {
	home, set := env[homeEnv]
	if !set {
		home = os.Getenv(homeEnv)
	}
	if home != "" {
		return home, nil
	}
	return os.UserHomeDir()
}

func canonicalPath(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		path = resolved
	}
	return filepath.Clean(path)
}

type commandReply struct {
	ID      string          `json:"id"`
	Error   string          `json:"error"`
	Code    string          `json:"code"`
	Pending json.RawMessage `json:"pending"`
}

func (r commandReply) missingSession() bool {
	return r.Code == "invalid_arguments" && strings.Contains(r.Error, "no such session")
}

func runJSON(ctx context.Context, binary string, env map[string]string, args ...string) (commandReply, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	cmd := process.CommandContext(ctx, binary, append(args, "--json")...)
	cmd.Env = os.Environ()
	for _, key := range slices.Sorted(maps.Keys(env)) {
		cmd.Env = append(cmd.Env, key+"="+env[key])
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, runErr := cmd.Output()
	var reply commandReply
	parseErr := json.Unmarshal(bytes.TrimSpace(out), &reply)
	if parseErr != nil && runErr != nil {
		parseErr = json.Unmarshal(bytes.TrimSpace(stderr.Bytes()), &reply)
	}
	if runErr != nil {
		return reply, errors.Errorf("perplexity %s: %w: %s", strings.Join(args, " "), runErr, reply.Error)
	}
	if parseErr != nil {
		return reply, errors.Errorf("perplexity %s: read reply: %w", strings.Join(args, " "), parseErr)
	}
	return reply, nil
}

// notReached reports that the session could not be asked at all, as opposed to refusing. No code means the CLI gave no answer.
func (r commandReply) notReached() bool {
	return slices.Contains([]string{
		"", "runtime_failed", "sign_in_required", "credentials_rejected", "not_enabled", "update_required",
		"auth_unavailable", "service_unavailable", "rate_limited",
	}, r.Code)
}

// NativeConversationExists asks Perplexity for the session: its TUI stays open on an unknown id instead of failing.
func (p *Plugin) NativeConversationExists(ctx context.Context, _ ports.SessionRef, nativeID string, env map[string]string) (bool, error) {
	nativeID = strings.TrimSpace(nativeID)
	if !sessionIDPattern.MatchString(nativeID) {
		return false, nil
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return false, err
	}
	reply, err := runJSON(ctx, binary, env, "computer", "session", "show", nativeID)
	if reply.missingSession() {
		return false, nil
	}
	return err == nil && reply.ID == nativeID, err
}

// TerminateNativeSession stops the session, which otherwise keeps working after its terminal closes.
// A session that cannot be reached is logged instead of failing, so it can still be removed from AO offline.
func (p *Plugin) TerminateNativeSession(ctx context.Context, ref ports.SessionRef) error {
	id := strings.TrimSpace(ref.Metadata[ports.MetadataKeyAgentSessionID])
	if id == "" {
		return nil
	}
	binary, err := p.ResolveBinary(ctx)
	unreached := errors.Is(err, ports.ErrAgentBinaryNotFound)
	if err == nil {
		unreached, err = stopTurn(ctx, binary, id)
	}
	if unreached && ctx.Err() == nil {
		slog.Default().WarnContext(ctx, "perplexity: could not reach the session to stop it; it may keep working", "session", id, "error", err)
		err = nil
	}
	return errors.Join(err, stopSessionCommands(ctx, id, ref.WorkspacePath))
}

// NothingPending reports that the session is known not to be waiting for an answer, so the next message is not one.
func NothingPending(ctx context.Context, binary, id string) bool {
	if !sessionIDPattern.MatchString(id) {
		return false
	}
	reply, err := runJSON(ctx, binary, nil, "computer", "session", "pending", id)
	return err == nil && reply.ID == id && string(reply.Pending) == "null"
}

// StopSession stops a session's turn, then the local commands that turn left running in workspace.
func StopSession(ctx context.Context, binary, id, workspace string) error {
	_, err := stopTurn(ctx, binary, id)
	return errors.Join(err, stopSessionCommands(ctx, id, workspace))
}

func stopTurn(ctx context.Context, binary, id string) (unreached bool, err error) {
	if !sessionIDPattern.MatchString(id) {
		return false, errors.Errorf("perplexity: %q is not a session id", id)
	}
	reply, err := runJSON(ctx, binary, nil, "computer", "session", "stop", id, "--yes")
	if err == nil || reply.missingSession() {
		return false, nil
	}
	return reply.notReached(), err
}
