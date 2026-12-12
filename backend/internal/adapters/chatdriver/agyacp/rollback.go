package agyacp

// Rollback for `agy acp`.
//
// ACP has no method that discards history, and `agy acp` adds none: every name
// tried (session/rewind, session/rollback, session/truncate, _antigravity/...)
// answers "Method not found". The agy CLI's own /rewind and chat-only rewind run
// on the language server `agy acp` starts inside the same process, the one that
// owns the conversation. That server listens on a random localhost port and
// speaks Connect, so it takes plain JSON over HTTP:
//
//	GetCascadeTrajectory {cascadeId}                  the conversation's steps
//	RevertToCascadeStep  {cascadeId, stepIndex,       keeps steps 0..stepIndex,
//	                      conversationOnly: true}     drops the rest; files untouched
//
// The cascade id is the ACP session id. The port is not reported over ACP, only
// in agy's log, so AO points that log at a file of its own (--log-file) and reads
// the port back from the last "listening ... for HTTP" line.
//
// Verified against agy 1.5.29 with a signed-in account:
//   - RevertToCascadeStep keeps stepIndex itself, so dropping a turn reverts to
//     the step before its user input; -1 empties the conversation.
//   - A user-input step records the prompt's text (userInput.items[].text, and
//     userResponse joining them) but no id AO sent: not the ACP messageId, nor
//     anything else of AO's. So the turn is found by position: AO's user
//     messages from the turn on are lined up with the last user-input steps,
//     and every one of them must contain the text AO sent. Position tells
//     repeated identical messages apart; the text check refuses a history that
//     does not line up rather than guessing. A failed turn's prompt may never
//     have reached agy, so its messages may be absent, and the rollback goes
//     ahead only when one alignment fits.
//   - After the revert `agy acp` never answers the next session/prompt until the
//     session is closed and resumed, which the ACP driver does next.
//
// The trajectory is read again afterwards, so a revert that kept the turn or
// took more is reported rather than hidden. This is agy's internal API, not a
// published one: every failure before the revert is a refusal the user sees,
// with the conversation untouched.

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

// minimumRollbackVersion is the oldest agy whose rewind AO has verified end to
// end. The step a revert keeps decides which turns go, so an unverified version
// could take one turn too many; it gets no rollback rather than a guess.
const minimumRollbackVersion = "1.5.29"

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

func (r *rewinder) run(ctx context.Context, req acpdriver.RollbackRequest) (acpdriver.RollbackResult, error) {
	if len(req.Target.UserMessages) == 0 {
		return acpdriver.RollbackResult{}, refuse("this turn has no message agy can find it by, so it cannot be rolled back")
	}
	logPath := rollbackLogPath(req.Launch)
	if logPath == "" {
		return acpdriver.RollbackResult{}, refuse("agy's conversation server is unknown for this session")
	}
	port, err := languageServerPort(logPath)
	if err != nil {
		return acpdriver.RollbackResult{}, refuse("agy's conversation server cannot be reached: %v. Restart the session to roll back", err)
	}
	base := fmt.Sprintf("http://%s:%d/%s/", r.host, port, languageServerService)

	steps, err := r.steps(ctx, base, req.SessionID)
	if err != nil {
		return acpdriver.RollbackResult{}, err
	}
	target, ok := turnStep(steps, req.Target.UserMessages, req.Target.MaybeUndelivered)
	if !ok {
		return acpdriver.RollbackResult{}, refuse("agy's history does not line up with this chat, so the turn cannot be found to roll back")
	}
	if target == len(steps) {
		// Every message from the turn on failed before agy recorded it, so agy
		// holds nothing to drop.
		return acpdriver.RollbackResult{}, nil
	}
	var reverted json.RawMessage
	if err := r.call(ctx, base, "RevertToCascadeStep", map[string]any{
		"cascadeId":        req.SessionID,
		"stepIndex":        target - 1,
		"conversationOnly": true,
	}, &reverted); err != nil {
		return acpdriver.RollbackResult{}, err
	}

	after, err := r.steps(ctx, base, req.SessionID)
	if err != nil {
		return acpdriver.RollbackResult{}, errors.Errorf("agy rolled back, but its conversation could not be read again to confirm: %w", err)
	}
	if len(after) != target {
		return acpdriver.RollbackResult{}, errors.Errorf("agy kept %d of its %d steps after reverting to step %d, not the %d before this turn; "+
			"the timeline was left unchanged", len(after), len(steps), target-1, target)
	}
	// The first turn's prompt carried AO's standing instructions.
	return acpdriver.RollbackResult{Emptied: target == 0}, nil
}

// trajectoryStep is the part of one agy step rollback reads.
type trajectoryStep struct {
	Type      string `json:"type"`
	UserInput *struct {
		Items []struct {
			Text string `json:"text"`
		} `json:"items"`
		UserResponse string `json:"userResponse"`
	} `json:"userInput"`
}

// text is what the user sent in the step: userResponse, which joins the
// prompt's text blocks, or the blocks themselves.
func (s trajectoryStep) text() string {
	if s.UserInput == nil {
		return ""
	}
	if s.UserInput.UserResponse != "" {
		return s.UserInput.UserResponse
	}
	var joined strings.Builder
	for _, item := range s.UserInput.Items {
		joined.WriteString(item.Text)
	}
	return joined.String()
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

// turnStep is the index of the first step to drop: the user-input step that
// opened the turn whose user messages, from its opening one on, are sent. Those
// messages must be the last user inputs agy holds, in order, each containing the
// text AO sent; a message with no text (an image alone) matches any step in its
// position. A message maybeMissing marks may or may not be in agy's history, so
// every count of them agy could hold is tried, and the turn is found only when
// exactly one fits: two that fit would drop different turns, and a wrong one
// would take a turn AO keeps. len(steps) means agy holds none of the messages.
func turnStep(steps []trajectoryStep, sent []string, maybeMissing []bool) (int, bool) {
	var inputs []int
	for i, step := range steps {
		if step.Type == userInputStepType {
			inputs = append(inputs, i)
		}
	}
	if len(sent) == 0 {
		return 0, false
	}
	found, fits := 0, 0
	for held := 0; held <= len(sent) && held <= len(inputs); held++ {
		if !linesUp(steps, inputs[len(inputs)-held:], sent, maybeMissing) {
			continue
		}
		fits++
		found = len(steps)
		if held > 0 {
			found = inputs[len(inputs)-held]
		}
	}
	return found, fits == 1
}

// linesUp reports whether the sent messages, leaving out only ones that may be
// missing, are exactly the user-input steps at tail, in order.
func linesUp(steps []trajectoryStep, tail []int, sent []string, maybeMissing []bool) bool {
	// reached[j]: the messages so far can account for the first j tail steps.
	reached := make([]bool, len(tail)+1)
	reached[0] = true
	for i, text := range sent {
		want := normalizeText(text)
		optional := i < len(maybeMissing) && maybeMissing[i]
		next := make([]bool, len(tail)+1)
		for j, ok := range reached {
			if !ok {
				continue
			}
			if optional {
				next[j] = true
			}
			if j < len(tail) && (want == "" || strings.Contains(normalizeText(steps[tail[j]].text()), want)) {
				next[j+1] = true
			}
		}
		reached = next
	}
	return reached[len(tail)]
}

// normalizeText collapses whitespace, which AO and agy need not keep alike.
func normalizeText(text string) string {
	return strings.Join(strings.Fields(text), " ")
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

// languageServerPort reads the last HTTP port agy logged at path. agy logs the
// port when its language server starts, near the top of a log AO clears at each
// launch, so a long session can push it far from the end: the log's start and
// its end are read, each bounded, and a port at the end, logged by a restarted
// server, wins.
func languageServerPort(path string) (int, error) {
	file, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return 0, err
	}
	port, err := lastLoggedPort(io.LimitReader(file, maxLogScan))
	if err != nil {
		return 0, err
	}
	if info.Size() > maxLogScan {
		if _, err := file.Seek(max(info.Size()-maxLogScan, maxLogScan), io.SeekStart); err != nil {
			return 0, err
		}
		later, err := lastLoggedPort(file)
		if err != nil {
			return 0, err
		}
		if later != 0 {
			port = later
		}
	}
	if port == 0 {
		return 0, errors.New("agy has not reported its port yet")
	}
	return port, nil
}

// lastLoggedPort is the last language server HTTP port in r, or 0.
func lastLoggedPort(r io.Reader) (int, error) {
	port := 0
	scanner := bufio.NewScanner(r)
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
	return port, nil
}
