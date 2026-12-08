package agyacp

// Rollback for `agy acp`.
//
// ACP has no method that discards history, and `agy acp` adds none: every name
// tried (session/rewind, session/rollback, session/truncate, _antigravity/...)
// answers "Method not found". The agy CLI's own /rewind, and the chat-only
// rewind added in 1.5.19, run on the language server `agy acp` starts inside
// the same process, the one that owns the conversation. That server listens on
// a random localhost port and speaks Connect, so it takes plain JSON over HTTP:
//
//	GetCascadeTrajectory {cascadeId}                  the conversation's steps
//	RevertToCascadeStep  {cascadeId, stepIndex,       drops stepIndex and every
//	                      conversationOnly: true}     later step, files untouched
//
// The cascade id is the ACP session id. The port is not reported over ACP, only
// in agy's log, so AO points that log at a file of its own (--log-file) and reads
// the port back from the last "listening ... for HTTP" line.
//
// The step to drop is the turn's user-input step, found by the client message id
// AO sends as the ACP prompt's messageId. Nothing is guessed: a turn whose
// message agy did not record under that id is refused, and the trajectory is read
// again afterwards so a revert that kept the turn is reported rather than hidden.
//
// This is agy's internal API, not a published one. Every failure here is a
// refusal the user sees, and the conversation itself is never touched unless the
// target step was found.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// minimumRollbackVersion is the first agy whose `agy acp` AO rolls back: 1.5.19
// added the chat-only rewind this uses, and AO verified the endpoints on 1.5.23.
const minimumRollbackVersion = "1.5.19"

const (
	languageServerService = "exa.language_server_pb.LanguageServerService"
	userInputStepType     = "CORTEX_STEP_TYPE_USER_INPUT"
	// rollbackLogName is agy's log for one AO session, beside the session's
	// persistent host files. One host, so one agy process, runs per session.
	rollbackLogName = "agy-acp.log"
	rollbackTimeout = 30 * time.Second
	// maxLogScan bounds how much of agy's log is read for the port line.
	maxLogScan = 8 << 20
)

// listeningPattern matches agy's line for the language server's HTTP port, e.g.
// "Language server listening on random port at 46649 for HTTP".
var listeningPattern = regexp.MustCompile(`listening on (?:random )?port at (\d+) for HTTP\s*$`)

// rollbackRefusal is a rollback agy, or AO on its behalf, declined. The chat
// service shows its message instead of a generic failure.
type rollbackRefusal struct{ msg string }

func (e *rollbackRefusal) Error() string     { return e.msg }
func (e *rollbackRefusal) ChatRefusal() bool { return true }

func refuse(format string, args ...any) error {
	return &rollbackRefusal{msg: fmt.Sprintf(format, args...)}
}

// rollbackLogPath is where AO asks `agy acp` to write its log, or "" when the
// launch has no AO data dir to hold it.
func rollbackLogPath(cfg acpdriver.LaunchConfig) string {
	if cfg.DataDir == "" || cfg.SessionID == "" {
		return ""
	}
	return filepath.Join(cfg.DataDir, "chat-hosts", string(cfg.SessionID), rollbackLogName)
}

// prepareRollbackLog clears the previous process's log, so the port read back
// later is the new process's, and makes sure its directory exists. Launch runs
// only when a new process starts, never on reconnect to a live one.
func prepareRollbackLog(path string) error {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return errors.Errorf("create agy log directory: %w", err)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("clear previous agy log: %w", err)
	}
	return nil
}

// rollbackSupported reports whether the server that answered initialize has the
// chat-only rewind.
func rollbackSupported(init acpsdk.InitializeResponse) bool {
	if !isCLIServer(init) {
		return false
	}
	installed, ok := parseVersion(init.AgentInfo.Version)
	return ok && !installed.less(mustVersion(minimumRollbackVersion))
}

// rewinder rolls back `agy acp` conversations through its language server.
type rewinder struct {
	client *http.Client
	// host is the language server's host; agy listens on localhost only.
	host string
}

func newRewinder() *rewinder {
	return &rewinder{client: &http.Client{Timeout: rollbackTimeout}, host: "127.0.0.1"}
}

func (r *rewinder) rollback() *acpdriver.Rollback {
	return &acpdriver.Rollback{Supported: rollbackSupported, Run: r.run}
}

func (r *rewinder) run(ctx context.Context, req acpdriver.RollbackRequest) error {
	if req.Target.ClientMessageID == "" {
		return refuse("this turn has no message id agy can find it by, so it cannot be rolled back")
	}
	logPath := rollbackLogPath(req.Launch)
	if logPath == "" {
		return refuse("agy's conversation server is unknown for this session")
	}
	port, err := languageServerPort(logPath)
	if err != nil {
		return refuse("agy's conversation server cannot be reached: %v. Restart the session to roll back", err)
	}
	base := fmt.Sprintf("http://%s:%d/%s/", r.host, port, languageServerService)

	steps, err := r.steps(ctx, base, req.SessionID)
	if err != nil {
		return err
	}
	index, ok := userInputStep(steps, req.Target.ClientMessageID)
	if !ok {
		return refuse("agy has no record of this message, so the turn cannot be rolled back")
	}
	var reverted json.RawMessage
	if err := r.call(ctx, base, "RevertToCascadeStep", map[string]any{
		"cascadeId":        req.SessionID,
		"stepIndex":        index,
		"conversationOnly": true,
	}, &reverted); err != nil {
		return err
	}

	after, err := r.steps(ctx, base, req.SessionID)
	if err != nil {
		return errors.Errorf("agy rolled back, but its conversation could not be read again to confirm: %w", err)
	}
	if _, kept := userInputStep(after, req.Target.ClientMessageID); kept {
		return errors.Errorf("agy reverted to step %d but still remembers this turn; the timeline was left unchanged", index)
	}
	return nil
}

// trajectoryStep is the part of one agy step rollback reads.
type trajectoryStep struct {
	Type      string `json:"type"`
	UserInput *struct {
		ClientMessageID string `json:"clientMessageId"`
	} `json:"userInput"`
}

func (r *rewinder) steps(ctx context.Context, base, cascadeID string) ([]trajectoryStep, error) {
	var resp struct {
		Trajectory struct {
			Steps []trajectoryStep `json:"steps"`
		} `json:"trajectory"`
	}
	if err := r.call(ctx, base, "GetCascadeTrajectory", map[string]any{"cascadeId": cascadeID}, &resp); err != nil {
		return nil, err
	}
	return resp.Trajectory.Steps, nil
}

// userInputStep is the index of the user-input step agy recorded for the ACP
// prompt sent with clientMessageID.
func userInputStep(steps []trajectoryStep, clientMessageID string) (int, bool) {
	for i, step := range steps {
		if step.Type == userInputStepType && step.UserInput != nil && step.UserInput.ClientMessageID == clientMessageID {
			return i, true
		}
	}
	return 0, false
}

// connectError is the Connect protocol's error body.
type connectError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (r *rewinder) call(ctx context.Context, base, method string, body, out any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+method, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	resp, err := r.client.Do(req)
	if err != nil {
		return refuse("agy's conversation server did not answer %s: %v", method, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return errors.Errorf("read agy %s answer: %w", method, err)
	}
	if resp.StatusCode != http.StatusOK {
		var failure connectError
		if json.Unmarshal(raw, &failure) == nil && failure.Message != "" {
			return refuse("agy refused %s: %s", method, failure.Message)
		}
		return refuse("agy refused %s: HTTP %d", method, resp.StatusCode)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return errors.Errorf("decode agy %s answer: %w", method, err)
	}
	return nil
}

// languageServerPort reads the last HTTP port agy logged at path.
func languageServerPort(path string) (int, error) {
	file, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = file.Close() }()
	if info, err := file.Stat(); err == nil && info.Size() > maxLogScan {
		if _, err := file.Seek(info.Size()-maxLogScan, io.SeekStart); err != nil {
			return 0, err
		}
	}
	port := 0
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.Contains(line, "for HTTP") {
			continue
		}
		if match := listeningPattern.FindStringSubmatch(line); match != nil {
			if parsed, err := strconv.Atoi(match[1]); err == nil && parsed > 0 && parsed < 65536 {
				port = parsed
			}
		}
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, bufio.ErrTooLong) {
		return 0, err
	}
	if port == 0 {
		return 0, errors.New("agy has not reported its port yet")
	}
	return port, nil
}
