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
// took more is reported rather than hidden. A revert is journalled before it is
// sent and the record kept until AO's rows follow, and prompts are refused
// while it is kept: a revert whose outcome cannot be read back, or that AO
// could not record, is finished by rolling the same turn back again, and one
// that left agy's history apart from AO's by rolling back to a turn both still
// hold. This is agy's internal API, not a published one: every failure before
// the revert is a refusal the user sees, with the conversation untouched.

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
	"slices"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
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
	// staleLogSuffix names the marker of a log a launch could not clear, which
	// may name an earlier agy process's port.
	staleLogSuffix = ".stale"
	// pendingRewindName is the journal of a revert not yet seen to land.
	pendingRewindName = "agy-rollback-pending.json"
	rollbackTimeout   = 30 * time.Second
	// maxLogScan bounds how much of agy's log is read for the port line.
	maxLogScan = 8 << 20
	// logOverlap is how far the log's two windows overlap, longer than a
	// listening line, so one cut by the first is whole in the second.
	logOverlap = 64 << 10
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
//
// A log it cannot clear may name an earlier agy process that still runs and
// serves the same conversation, so it is marked stale and rollback refused
// until a launch clears it: a revert there would change a process that does not
// handle the prompts. The marker is a file, since a later daemon may roll back.
func prepareRollbackLog(path string) error {
	if path == "" {
		return nil
	}
	if err := clearRollbackLog(path); err != nil {
		if markErr := os.WriteFile(path+staleLogSuffix, nil, 0o600); markErr != nil {
			return errors.Join(err, errors.Errorf("mark agy log stale: %w", markErr))
		}
		return err
	}
	return nil
}

func clearRollbackLog(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return errors.Errorf("create agy log directory: %w", err)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("clear previous agy log: %w", err)
	}
	if err := os.Remove(path + staleLogSuffix); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("clear agy log stale marker: %w", err)
	}
	return nil
}

// rollbackLogStale reports whether the log at path may predate the running agy
// process: a launch could not clear it, or could not tell.
func rollbackLogStale(path string) bool {
	_, err := os.Stat(path + staleLogSuffix)
	return !errors.Is(err, os.ErrNotExist)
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
	// confirmTries and confirmWait bound the reads that confirm a revert.
	confirmTries int
	confirmWait  time.Duration
}

func newRewinder() *rewinder {
	return &rewinder{
		client: &http.Client{Timeout: rollbackTimeout}, host: "127.0.0.1",
		confirmTries: 3, confirmWait: 500 * time.Millisecond,
	}
}

func (r *rewinder) rollback() *acpdriver.Rollback {
	return &acpdriver.Rollback{Supported: rollbackSupported, Run: r.run, Unsettled: unsettledRewind, Recorded: recorded}
}

// pendingRewind is a revert AO sent and AO has not yet recorded. It is written
// before the revert and kept until AO's rows follow it, even across processes,
// because agy's history is the only other place the outcome lives: a retry that
// lined its target up with a history that already lost the turn would drop an
// earlier one. A retry of the same turn finishes a revert that landed instead.
type pendingRewind struct {
	CascadeID string `json:"cascadeId"`
	// Before and Keep are agy's step counts before the revert and after it.
	Before int `json:"before"`
	Keep   int `json:"keep"`
	// Messages and MaybeUndelivered are the target the revert was for, and
	// ProviderTurnID and ClientMessageID name its turn to the user.
	Messages         []string `json:"messages"`
	MaybeUndelivered []bool   `json:"maybeUndelivered,omitempty"`
	ProviderTurnID   string   `json:"providerTurnId,omitempty"`
	ClientMessageID  string   `json:"clientMessageId,omitempty"`
	// Inputs is the text of every user input agy held before the revert, so a
	// history the revert left diverged can be lined up with AO's again.
	Inputs []string `json:"inputs,omitempty"`
	// InputSteps is the step index of each of Inputs.
	InputSteps []int `json:"inputSteps,omitempty"`
	// Diverged records a revert that left agy holding neither Before nor Keep
	// steps, nor its user inputs up to the turn.
	Diverged bool `json:"diverged,omitempty"`
}

// target is the rollback the record is for, as the chat names it.
func (p pendingRewind) target() ports.ChatRollbackTarget {
	return ports.ChatRollbackTarget{
		ProviderTurnID: p.ProviderTurnID, ClientMessageID: p.ClientMessageID,
		UserMessages: p.Messages, MaybeUndelivered: p.MaybeUndelivered,
	}
}

// pendingError names the record's turn on an unconfirmed or diverged error.
func (p pendingRewind) pendingError(err error) error {
	return &ports.ChatRollbackPending{Target: p.target(), Err: err}
}

func (p pendingRewind) sameTarget(target ports.ChatRollbackTarget) bool {
	return slices.Equal(p.Messages, target.UserMessages) &&
		slices.Equal(p.MaybeUndelivered, target.MaybeUndelivered)
}

// pendingRewindPath is the journal of a revert AO has not recorded, beside
// agy's log. Unlike the log it outlives the agy process: agy keeps its history
// on disk.
func pendingRewindPath(cfg acpdriver.LaunchConfig) string {
	if cfg.DataDir == "" || cfg.SessionID == "" {
		return ""
	}
	return filepath.Join(cfg.DataDir, "chat-hosts", string(cfg.SessionID), pendingRewindName)
}

func readPendingRewind(path string) (*pendingRewind, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var pending pendingRewind
	if err := json.Unmarshal(raw, &pending); err != nil {
		return nil, errors.Errorf("decode unrecorded agy rollback: %w", err)
	}
	return &pending, nil
}

func writePendingRewind(path string, pending pendingRewind) error {
	raw, err := json.Marshal(pending)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func clearPendingRewind(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// unsettledRewind refuses prompts while agy's history may differ from AO's: a
// revert AO has not recorded, or one that left the two apart.
func unsettledRewind(cfg acpdriver.LaunchConfig, sessionID string) error {
	path := pendingRewindPath(cfg)
	if path == "" {
		return nil
	}
	pending, err := readPendingRewind(path)
	if err != nil {
		return err
	}
	if pending == nil || pending.CascadeID != sessionID {
		return nil
	}
	if pending.Diverged {
		return pending.pendingError(errors.Errorf("%w: roll back to an earlier turn to bring them back in line before sending", ports.ErrChatRollbackDiverged))
	}
	return pending.pendingError(errors.Errorf("%w: roll back the same turn again to finish the earlier rollback before sending", ports.ErrChatRollbackUnconfirmed))
}

// recorded drops the journal once AO has recorded the rollback it was for.
func recorded(cfg acpdriver.LaunchConfig, sessionID string, target ports.ChatRollbackTarget) {
	path := pendingRewindPath(cfg)
	if path == "" {
		return
	}
	pending, err := readPendingRewind(path)
	if err != nil || pending == nil || pending.CascadeID != sessionID || pending.Diverged || !pending.sameTarget(target) {
		return
	}
	_ = clearPendingRewind(path)
}

// run rolls back, and names the pending turn on an error that leaves one: the
// journal's, which is the turn a later rollback must finish or go back past.
func (r *rewinder) run(ctx context.Context, req acpdriver.RollbackRequest) (acpdriver.RollbackResult, error) {
	result, err := r.rewind(ctx, req)
	var named *ports.ChatRollbackPending
	if err == nil || errors.As(err, &named) ||
		!errors.Is(err, ports.ErrChatRollbackUnconfirmed) && !errors.Is(err, ports.ErrChatRollbackDiverged) {
		return result, err
	}
	if pending, readErr := readPendingRewind(pendingRewindPath(req.Launch)); readErr == nil && pending != nil && pending.CascadeID == req.SessionID {
		return result, pending.pendingError(err)
	}
	return result, &ports.ChatRollbackPending{Target: req.Target, Err: err}
}

func (r *rewinder) rewind(ctx context.Context, req acpdriver.RollbackRequest) (acpdriver.RollbackResult, error) {
	if len(req.Target.UserMessages) == 0 {
		return acpdriver.RollbackResult{}, refuse("this turn has no message agy can find it by, so it cannot be rolled back")
	}
	logPath, journal := rollbackLogPath(req.Launch), pendingRewindPath(req.Launch)
	if logPath == "" || journal == "" {
		return acpdriver.RollbackResult{}, refuse("agy's conversation server is unknown for this session")
	}
	if rollbackLogStale(logPath) {
		return acpdriver.RollbackResult{}, refuse("agy's log could not be cleared when this session's agy started, so it may name another agy process. Restart the session to roll back")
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
	pending, err := readPendingRewind(journal)
	if err != nil {
		return acpdriver.RollbackResult{}, err
	}
	if pending != nil && pending.CascadeID == req.SessionID {
		switch {
		case !pending.Diverged && len(steps) == pending.Before:
			// The revert never landed; this rollback starts afresh.
			if err := clearPendingRewind(journal); err != nil {
				return acpdriver.RollbackResult{}, errors.Errorf("clear the unconfirmed rollback record: %w", err)
			}
		case !pending.Diverged && len(steps) == pending.Keep && pending.sameTarget(req.Target):
			// It landed, and AO has not recorded it: finish it without
			// reverting again. The record stays until AO's rows follow.
			return acpdriver.RollbackResult{Emptied: countInputs(steps) == 0}, nil
		case !pending.Diverged && len(steps) == pending.Keep:
			return acpdriver.RollbackResult{}, refuse("an earlier rollback went through in agy but not in this chat; roll that turn back again to finish it first")
		default:
			return r.reconcile(ctx, base, journal, *pending, steps, req)
		}
	}
	// A record for another provider conversation, or none, is overwritten below.

	target, ok := turnStep(steps, req.Target.UserMessages, req.Target.MaybeUndelivered)
	if !ok {
		return acpdriver.RollbackResult{}, refuse("agy's history does not line up with this chat, so the turn cannot be found to roll back")
	}
	if target == len(steps) {
		// Every message from the turn on failed before agy recorded it, so agy
		// holds nothing to drop. With no input of its own left either, the
		// next prompt is its first and must carry the standing instructions,
		// which the failed first prompt spent.
		return acpdriver.RollbackResult{Emptied: countInputs(steps) == 0}, nil
	}
	return r.revert(ctx, base, journal, steps, target, req, nil)
}

// revert drops agy's steps from target on, and decides the outcome from what
// agy holds afterwards: even a failed call may have reverted.
//
// recovering is the record of an earlier revert that left agy apart from AO, or
// nil. agy's history is then already not AO's, so it is never the baseline: the
// record keeps the earlier one's, stays diverged, and blocks prompts until agy
// is seen to hold exactly the steps before the turn. A revert that changes
// nothing leaves agy as apart as before.
func (r *rewinder) revert(ctx context.Context, base, journal string, steps []trajectoryStep, target int, req acpdriver.RollbackRequest, recovering *pendingRewind) (acpdriver.RollbackResult, error) {
	record := pendingRewind{
		CascadeID: req.SessionID, Before: len(steps), Keep: target,
		Messages: req.Target.UserMessages, MaybeUndelivered: req.Target.MaybeUndelivered,
		ProviderTurnID: req.Target.ProviderTurnID, ClientMessageID: req.Target.ClientMessageID,
		Inputs: inputTexts(steps), InputSteps: inputIndexes(steps),
	}
	settled := record
	if recovering != nil {
		record.Before, record.Inputs, record.InputSteps = recovering.Before, recovering.Inputs, recovering.InputSteps
		record.Diverged = true
	}
	if err := writePendingRewind(journal, record); err != nil {
		return acpdriver.RollbackResult{}, refuse("AO could not record the rollback before asking agy: %v", err)
	}
	var reverted json.RawMessage
	revertErr := r.call(ctx, base, "RevertToCascadeStep", map[string]any{
		"cascadeId":        req.SessionID,
		"stepIndex":        target - 1,
		"conversationOnly": true,
	}, &reverted)

	after, readErr := r.confirm(ctx, base, req.SessionID)
	if readErr != nil {
		return acpdriver.RollbackResult{}, errors.Errorf("%w: agy's conversation could not be read back: %w", ports.ErrChatRollbackUnconfirmed, readErr)
	}
	switch {
	case len(after) == target:
		// The record stays until AO's rows follow. The first turn's prompt
		// carried AO's standing instructions.
		if recovering != nil {
			// agy is back in line with AO's turns before this one; from here the
			// record is an ordinary one AO's write clears.
			if err := writePendingRewind(journal, settled); err != nil {
				return acpdriver.RollbackResult{}, errors.Errorf("%w: update the rollback record: %w", ports.ErrChatRollbackDiverged, err)
			}
		}
		return acpdriver.RollbackResult{Emptied: target == 0}, nil
	case recovering != nil:
		// The record, still diverged, keeps prompts blocked.
		return acpdriver.RollbackResult{}, errors.Errorf("%w: agy holds %d steps after reverting to step %d, not the %d before this turn, "+
			"so its history is still apart from this chat's. Roll back to an earlier turn to bring them back in line", ports.ErrChatRollbackDiverged,
			len(after), target-1, target)
	case len(after) == len(steps):
		// Nothing changed, so agy's history still matches AO's.
		if err := clearPendingRewind(journal); err != nil {
			return acpdriver.RollbackResult{}, errors.Errorf("%w: clear the rollback record: %w", ports.ErrChatRollbackUnconfirmed, err)
		}
		if revertErr != nil {
			return acpdriver.RollbackResult{}, revertErr
		}
		return acpdriver.RollbackResult{}, refuse("agy kept every step after reverting to step %d; the timeline was left unchanged", target-1)
	default:
		record.Diverged = true
		if err := writePendingRewind(journal, record); err != nil {
			return acpdriver.RollbackResult{}, errors.Errorf("%w: record the diverged rollback: %w", ports.ErrChatRollbackDiverged, err)
		}
		return acpdriver.RollbackResult{}, errors.Errorf("%w: agy kept %d of its %d steps after reverting to step %d, not the %d before this turn; "+
			"the timeline was left unchanged. Roll back to an earlier turn to bring them back in line", ports.ErrChatRollbackDiverged,
			len(after), len(steps), target-1, target)
	}
}

// reconcile handles a rollback asked for while an earlier revert left agy's
// history apart from AO's, or in a state its record does not describe. The
// turn is placed among the user inputs agy held before that revert; agy now
// holds some prefix of them. When it holds exactly the steps before the turn,
// AO's rollback finishes with no revert; when it holds the turn's input too,
// agy is reverted to it; when it holds less, such as part of the previous
// turn's reply, the user must roll back further.
func (r *rewinder) reconcile(ctx context.Context, base, journal string, pending pendingRewind, steps []trajectoryStep, req acpdriver.RollbackRequest) (acpdriver.RollbackResult, error) {
	diverged := func(format string, args ...any) (acpdriver.RollbackResult, error) {
		if !pending.Diverged {
			pending.Diverged = true
			_ = writePendingRewind(journal, pending)
		}
		return acpdriver.RollbackResult{}, errors.Errorf("%w: "+format, append([]any{ports.ErrChatRollbackDiverged}, args...)...)
	}
	original := make([]trajectoryStep, 0, len(pending.Inputs))
	for _, text := range pending.Inputs {
		original = append(original, inputStep(text))
	}
	at, ok := turnStep(original, req.Target.UserMessages, req.Target.MaybeUndelivered)
	if !ok {
		return diverged("this turn cannot be found among the messages agy held before the earlier rollback")
	}
	held := inputTexts(steps)
	if !isPrefix(held, pending.Inputs) {
		return diverged("agy holds messages it did not hold before the earlier rollback")
	}
	// boundary is where the turn began in agy's history before that revert.
	boundary := pending.Before
	if at < len(pending.InputSteps) {
		boundary = pending.InputSteps[at]
	}
	switch {
	case len(held) < at || len(held) == at && len(steps) != boundary:
		return diverged("agy has lost part of the conversation before this turn; roll back to an earlier turn")
	case len(held) == at:
		// agy already holds exactly the turns before this one.
		pending.Diverged = false
		pending.Before, pending.Keep = -1, len(steps)
		pending.Messages, pending.MaybeUndelivered = req.Target.UserMessages, req.Target.MaybeUndelivered
		pending.ProviderTurnID, pending.ClientMessageID = req.Target.ProviderTurnID, req.Target.ClientMessageID
		pending.Inputs, pending.InputSteps = held, inputIndexes(steps)
		if err := writePendingRewind(journal, pending); err != nil {
			return acpdriver.RollbackResult{}, errors.Errorf("%w: update the rollback record: %w", ports.ErrChatRollbackDiverged, err)
		}
		return acpdriver.RollbackResult{Emptied: at == 0}, nil
	default:
		return r.revert(ctx, base, journal, steps, inputIndexes(steps)[at], req, &pending)
	}
}

// confirm reads agy's steps after a revert, retrying a failed read.
func (r *rewinder) confirm(ctx context.Context, base, cascadeID string) ([]trajectoryStep, error) {
	var lastErr error
	for try := 0; try < max(r.confirmTries, 1); try++ {
		if try > 0 {
			select {
			case <-ctx.Done():
				return nil, errors.Join(lastErr, ctx.Err())
			case <-time.After(r.confirmWait):
			}
		}
		steps, err := r.steps(context.WithoutCancel(ctx), base, cascadeID)
		if err == nil {
			return steps, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

// inputIndexes is the index of each user-input step.
func inputIndexes(steps []trajectoryStep) []int {
	var indexes []int
	for i, step := range steps {
		if step.Type == userInputStepType {
			indexes = append(indexes, i)
		}
	}
	return indexes
}

func countInputs(steps []trajectoryStep) int { return len(inputIndexes(steps)) }

// inputTexts is the normalized text of each user-input step, in order.
func inputTexts(steps []trajectoryStep) []string {
	indexes := inputIndexes(steps)
	texts := make([]string, 0, len(indexes))
	for _, i := range indexes {
		texts = append(texts, normalizeText(steps[i].text()))
	}
	return texts
}

// isPrefix reports whether held is the start of all.
func isPrefix(held, all []string) bool {
	return len(held) <= len(all) && slices.Equal(held, all[:len(held)])
}

// inputStep is a user-input step holding text.
func inputStep(text string) trajectoryStep {
	return trajectoryStep{Type: userInputStepType, UserInput: &userInput{UserResponse: text}}
}

// trajectoryStep is the part of one agy step rollback reads.
type trajectoryStep struct {
	Type      string     `json:"type"`
	UserInput *userInput `json:"userInput"`
}

// userInput is what agy recorded of a prompt.
type userInput struct {
	Items        []userInputItem `json:"items"`
	UserResponse string          `json:"userResponse"`
}

type userInputItem struct {
	Text string `json:"text"`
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

// steps reads the conversation's steps. The answer must hold a trajectory: an
// empty conversation is a trajectory with no steps, which Connect's JSON writes
// without the empty list, but an answer with no trajectory at all says nothing
// about the conversation, and read as no steps it would confirm a revert that
// emptied it.
func (r *rewinder) steps(ctx context.Context, base, cascadeID string) ([]trajectoryStep, error) {
	var resp struct {
		Trajectory *struct {
			Steps []trajectoryStep `json:"steps"`
		} `json:"trajectory"`
	}
	if err := r.call(ctx, base, "GetCascadeTrajectory", map[string]any{"cascadeId": cascadeID}, &resp); err != nil {
		return nil, err
	}
	if resp.Trajectory == nil {
		return nil, errors.New("agy answered GetCascadeTrajectory without a trajectory")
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
	inputs := inputIndexes(steps)
	if len(sent) == 0 {
		return 0, false
	}
	// Texts are normalized once, not on every alignment tried.
	held := make([]string, len(inputs))
	for i, step := range inputs {
		held[i] = normalizeText(steps[step].text())
	}
	wants := make([]string, len(sent))
	// Each message that must be there takes exactly one step, so fewer steps
	// than those messages can never line up.
	mandatory := 0
	for i, text := range sent {
		wants[i] = normalizeText(text)
		if i >= len(maybeMissing) || !maybeMissing[i] {
			mandatory++
		}
	}
	found, fits := 0, 0
	for count := mandatory; count <= len(sent) && count <= len(inputs); count++ {
		if !linesUp(held[len(held)-count:], wants, maybeMissing) {
			continue
		}
		fits++
		found = len(steps)
		if count > 0 {
			found = inputs[len(inputs)-count]
		}
	}
	return found, fits == 1
}

// linesUp reports whether the sent messages, normalized as wants, leaving out
// only ones that may be missing, are exactly the normalized user inputs tail,
// in order.
func linesUp(tail, wants []string, maybeMissing []bool) bool {
	// reached[j]: the messages so far can account for the first j tail inputs.
	reached := make([]bool, len(tail)+1)
	next := make([]bool, len(tail)+1)
	reached[0] = true
	for i, want := range wants {
		optional := i < len(maybeMissing) && maybeMissing[i]
		clear(next)
		for j, ok := range reached {
			if !ok {
				continue
			}
			if optional {
				next[j] = true
			}
			if j < len(tail) && (want == "" || strings.Contains(tail[j], want)) {
				next[j+1] = true
			}
		}
		reached, next = next, reached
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
// server, wins. The two windows overlap, so a line cut by the first is read
// whole by the second, and only whole lines count: a cut line could end in
// "for HTTP" while naming another port.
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
	size := info.Size()
	port, err := lastLoggedPort(file, 0, min(size, maxLogScan), size)
	if err != nil {
		return 0, err
	}
	if size > maxLogScan {
		later, err := lastLoggedPort(file, max(size-maxLogScan, maxLogScan-logOverlap), size, size)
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

// lastLoggedPort is the last language server HTTP port logged on a whole line
// within [from, to) of a file of size bytes, or 0. A line the window cuts at
// either end is skipped.
func lastLoggedPort(file io.ReaderAt, from, to, size int64) (int, error) {
	port := 0
	reader := bufio.NewReaderSize(io.NewSectionReader(file, from, to-from), 64<<10)
	// The window's first line is cut unless the window starts a line.
	first := from > 0
	if first {
		previous := make([]byte, 1)
		if _, err := file.ReadAt(previous, from-1); err != nil {
			return 0, err
		}
		first = previous[0] != '\n'
	}
	for {
		line, err := reader.ReadString('\n')
		whole := strings.HasSuffix(line, "\n") || to == size
		if line != "" && whole && !first && strings.Contains(line, "for HTTP") {
			if match := listeningPattern.FindStringSubmatch(strings.TrimRight(line, "\r\n")); match != nil {
				if parsed, convErr := strconv.Atoi(match[1]); convErr == nil && parsed > 0 && parsed < 65536 {
					port = parsed
				}
			}
		}
		first = false
		if errors.Is(err, io.EOF) {
			return port, nil
		}
		if err != nil {
			return 0, err
		}
	}
}
