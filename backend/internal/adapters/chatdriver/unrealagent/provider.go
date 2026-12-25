package unrealagent

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const defaultSystemPrompt = `You are an AI agent running inside an isolated workspace.

Work directly in the workspace, use tools when useful, and report the completed result concisely.`

type activeTurnState struct {
	ProviderTurnID string `json:"providerTurnId"`
	MessageID      string `json:"messageId"`
	Text           string `json:"text,omitempty"`
	RunnerPID      int    `json:"runnerPid,omitempty"`
}

type providerRuntime struct {
	ctx     context.Context
	cfg     providerConfig
	journal *eventJournal

	mu           sync.Mutex
	active       activeTurnState
	run          *turnRun
	effort       string
	pendingTools map[string]domain.ActivityKind
	seenInputs   map[string]struct{}

	usage ports.ChatUsage
}

// RunProvider serves AO's private JSONL protocol and runs the installed Unreal
// Agent runner once per turn.
func RunProvider(ctx context.Context, configPath string, input io.Reader, output io.Writer) error {
	cfg, err := readProviderConfig(configPath)
	if err != nil {
		return err
	}
	return runProvider(ctx, cfg, input, output)
}

func runProvider(ctx context.Context, cfg providerConfig, input io.Reader, output io.Writer) error {
	journal, err := newEventJournal(providerStatePath(cfg, "journals"), output)
	if err != nil {
		return err
	}
	runtime := &providerRuntime{
		ctx: ctx, cfg: cfg, journal: journal, effort: normalizeEffort(cfg.Effort),
		pendingTools: make(map[string]domain.ActivityKind),
	}
	if runtime.active, err = runtime.readActiveTurn(); err != nil {
		return err
	}
	if err := stopLeftoverRunner(runtime.active.RunnerPID, cfg); err != nil {
		return err
	}
	if runtime.usage, err = runtime.readUsage(); err != nil {
		return err
	}
	if runtime.seenInputs, err = nativeInputIDs(cfg.DataDir, cfg.ProviderConversationID); err != nil {
		return err
	}
	if runtime.active.ProviderTurnID != "" && journal.hasTurnCompletion(runtime.active.ProviderTurnID) {
		if err := runtime.clearActiveTurn(); err != nil {
			return err
		}
	}
	defer runtime.stopRun()
	if err := journal.writeControl(frame{Version: protocolVersion, Type: "ready"}); err != nil {
		return err
	}
	runtime.continueActiveTurn()

	commands := make(chan command)
	decodeErrors := make(chan error, 1)
	go decodeCommands(input, commands, decodeErrors)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-decodeErrors:
			if errors.Is(err, io.EOF) {
				return nil
			}
			return errors.Errorf("decode Unreal Agent command: %w", err)
		case cmd := <-commands:
			err := runtime.handleCommand(cmd)
			if writeErr := journal.writeControl(resultFrame(cmd.RequestID, err)); writeErr != nil {
				return writeErr
			}
		}
	}
}

func decodeCommands(input io.Reader, commands chan<- command, result chan<- error) {
	decoder := json.NewDecoder(bufio.NewReader(input))
	for {
		var cmd command
		if err := decoder.Decode(&cmd); err != nil {
			result <- err
			return
		}
		commands <- cmd
	}
}

func resultFrame(requestID string, err error) frame {
	result := frame{Version: protocolVersion, Type: "result", RequestID: requestID}
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func (runtime *providerRuntime) handleCommand(cmd command) error {
	if cmd.Version != protocolVersion || strings.TrimSpace(cmd.RequestID) == "" {
		return errors.New("invalid Unreal Agent command envelope")
	}
	switch cmd.Type {
	case "turn":
		return runtime.submitTurn(cmd)
	case "interrupt":
		return runtime.interrupt(cmd.ProviderTurnID)
	case "ack":
		return runtime.journal.ack(cmd.EventID)
	case "replay":
		return runtime.journal.replay()
	default:
		return errors.Errorf("unsupported Unreal Agent command %q", cmd.Type)
	}
}

func (runtime *providerRuntime) submitTurn(cmd command) error {
	turnID, messageID := strings.TrimSpace(cmd.ProviderTurnID), strings.TrimSpace(cmd.MessageID)
	if turnID == "" || messageID == "" {
		return errors.New("unreal agent turn and message ids are required")
	}
	runtime.mu.Lock()
	if runtime.active.ProviderTurnID != "" && runtime.active.ProviderTurnID != turnID {
		runtime.mu.Unlock()
		return errors.New("unreal agent already has an active turn")
	}
	if runtime.active.ProviderTurnID == turnID && runtime.active.MessageID != messageID {
		runtime.mu.Unlock()
		return errors.New("unreal agent active turn has a different message id")
	}
	if _, seen := runtime.seenInputs[messageID]; seen {
		runtime.mu.Unlock()
		return nil
	}
	if runtime.active.ProviderTurnID == turnID {
		runtime.mu.Unlock()
		return nil
	}
	runtime.active = activeTurnState{ProviderTurnID: turnID, MessageID: messageID, Text: cmd.Text}
	if effort := strings.TrimSpace(cmd.Effort); effort != "" {
		runtime.effort = normalizeEffort(effort)
	}
	runtime.mu.Unlock()
	if err := runtime.writeActiveTurn(); err != nil {
		return errors.Join(err, runtime.clearActiveTurn())
	}
	if err := runtime.emit(wireEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turnID}); err != nil {
		return err
	}
	if err := runtime.emit(wireEvent{Kind: ports.ChatEventControllerState, ProviderTurnID: turnID, ControllerState: ports.ChatControllerBusy}); err != nil {
		return err
	}
	runtime.startRun()
	return nil
}

// continueActiveTurn finishes a turn a previous provider process left behind.
// The runner ignores a message it already recorded and resumes its open work.
func (runtime *providerRuntime) continueActiveTurn() {
	runtime.mu.Lock()
	active := runtime.active
	_, seen := runtime.seenInputs[active.MessageID]
	runtime.mu.Unlock()
	if active.ProviderTurnID == "" {
		return
	}
	if !seen && active.Text == "" {
		runtime.failTurn(active.ProviderTurnID, errors.New("unreal agent stopped before it recorded the message; send it again"))
		return
	}
	runtime.startRun()
}

func (runtime *providerRuntime) interrupt(requested string) error {
	runtime.mu.Lock()
	active, run := runtime.active.ProviderTurnID, runtime.run
	runtime.mu.Unlock()
	if active == "" {
		return nil
	}
	if requested = strings.TrimSpace(requested); requested != "" && requested != active {
		return errors.Errorf("unreal agent active turn is %q, not %q", active, requested)
	}
	if run == nil {
		return runtime.completeTurn(active, domain.TurnStateInterrupted)
	}
	run.stop(runInterrupted)
	return nil
}

func (runtime *providerRuntime) failTurn(turnID string, err error) {
	_ = runtime.emit(wireEvent{Kind: ports.ChatEventError, ProviderTurnID: turnID, Error: err.Error()})
	_ = runtime.completeTurn(turnID, domain.TurnStateFailed)
}

func (runtime *providerRuntime) completeTurn(turnID string, state domain.TurnState) error {
	if runtime.activeTurnID() != turnID {
		return nil
	}
	completion := wireEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderConversationID: runtime.cfg.ProviderConversationID,
		ProviderTurnID: turnID, TurnState: state,
	}
	if err := runtime.journal.emitAfterPersist(completion, runtime.clearActiveTurn); err != nil {
		return err
	}
	if err := runtime.emit(wireEvent{Kind: ports.ChatEventControllerState, ProviderTurnID: turnID, ControllerState: ports.ChatControllerReady}); err != nil {
		return err
	}
	return nil
}

func (runtime *providerRuntime) emit(event wireEvent) error {
	event.ProviderConversationID = runtime.cfg.ProviderConversationID
	return runtime.journal.emit(event)
}

func (runtime *providerRuntime) activeTurnID() string {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.active.ProviderTurnID
}

func (runtime *providerRuntime) activeTurnPath() string {
	return providerStatePath(runtime.cfg, "active")
}

func (runtime *providerRuntime) usagePath() string {
	return providerStatePath(runtime.cfg, "usage")
}

func providerStatePath(cfg providerConfig, kind string) string {
	return filepath.Join(
		cfg.DataDir, "agent-runtime", string(domain.HarnessUnreal), kind,
		cfg.AOSessionID, cfg.ProviderConversationID+".json",
	)
}

func (runtime *providerRuntime) readActiveTurn() (activeTurnState, error) {
	encoded, err := os.ReadFile(runtime.activeTurnPath()) //nolint:gosec // AO-owned path from validated session id
	if errors.Is(err, os.ErrNotExist) {
		return activeTurnState{}, nil
	}
	if err != nil {
		return activeTurnState{}, errors.Errorf("read Unreal Agent active turn: %w", err)
	}
	var active activeTurnState
	if err := json.Unmarshal(encoded, &active); err != nil {
		return activeTurnState{}, errors.Errorf("decode Unreal Agent active turn: %w", err)
	}
	return active, nil
}

func (runtime *providerRuntime) writeActiveTurn() error {
	runtime.mu.Lock()
	active := runtime.active
	runtime.mu.Unlock()
	return writeJSONAtomically(runtime.activeTurnPath(), active)
}

func (runtime *providerRuntime) clearActiveTurn() error {
	runtime.mu.Lock()
	runtime.active = activeTurnState{}
	clear(runtime.pendingTools)
	runtime.mu.Unlock()
	if err := os.Remove(runtime.activeTurnPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("clear Unreal Agent active turn: %w", err)
	}
	return nil
}

func (runtime *providerRuntime) readUsage() (ports.ChatUsage, error) {
	encoded, err := os.ReadFile(runtime.usagePath()) //nolint:gosec // AO-owned path from validated provider id
	if errors.Is(err, os.ErrNotExist) {
		return ports.ChatUsage{}, nil
	}
	if err != nil {
		return ports.ChatUsage{}, errors.Errorf("read Unreal Agent usage: %w", err)
	}
	var usage ports.ChatUsage
	if err := json.Unmarshal(encoded, &usage); err != nil {
		return ports.ChatUsage{}, errors.Errorf("decode Unreal Agent usage: %w", err)
	}
	return usage, nil
}

func (runtime *providerRuntime) recordUsage(delta runnerUsage) (ports.ChatUsage, error) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	previous := runtime.usage
	runtime.usage.InputTokens += delta.InputTokens
	runtime.usage.OutputTokens += delta.OutputTokens
	runtime.usage.CachedTokens += delta.CachedInputTokens
	runtime.usage.TotalTokens = runtime.usage.InputTokens + runtime.usage.OutputTokens
	runtime.usage.TotalsKnown = true
	if err := writeJSONAtomically(runtime.usagePath(), runtime.usage); err != nil {
		runtime.usage = previous
		return ports.ChatUsage{}, err
	}
	return runtime.usage, nil
}

type eventJournal struct {
	path   string
	output io.Writer
	mu     sync.Mutex
	frames []frame
}

func newEventJournal(path string, output io.Writer) (*eventJournal, error) {
	journal := &eventJournal{path: path, output: output}
	encoded, err := os.ReadFile(path) //nolint:gosec // AO-owned journal path
	if err == nil {
		if err := json.Unmarshal(encoded, &journal.frames); err != nil {
			return nil, errors.Errorf("decode Unreal Agent event journal: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("read Unreal Agent event journal: %w", err)
	}
	return journal, nil
}

func (journal *eventJournal) emit(event wireEvent) error {
	return journal.emitAfterPersist(event, nil)
}

func (journal *eventJournal) emitAfterPersist(event wireEvent, afterPersist func() error) error {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	current := frame{Version: protocolVersion, Type: "event", EventID: uuid.NewString(), Event: &event}
	journal.frames = append(journal.frames, current)
	if err := journal.persistLocked(); err != nil {
		journal.frames = journal.frames[:len(journal.frames)-1]
		return err
	}
	if afterPersist != nil {
		if err := afterPersist(); err != nil {
			return err
		}
	}
	return journal.writeLocked(current)
}

func (journal *eventJournal) ack(eventID string) error {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	for index := range journal.frames {
		if journal.frames[index].EventID == eventID {
			journal.frames = append(journal.frames[:index], journal.frames[index+1:]...)
			return journal.persistLocked()
		}
	}
	return nil
}

func (journal *eventJournal) replay() error {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	for _, current := range journal.frames {
		if err := journal.writeLocked(current); err != nil {
			return err
		}
	}
	return nil
}

func (journal *eventJournal) hasTurnCompletion(turnID string) bool {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	for _, current := range journal.frames {
		if current.Event != nil && current.Event.Kind == ports.ChatEventTurnCompleted && current.Event.ProviderTurnID == turnID {
			return true
		}
	}
	return false
}

func (journal *eventJournal) writeControl(current frame) error {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	return journal.writeLocked(current)
}

func (journal *eventJournal) writeLocked(current frame) error {
	encoded, err := json.Marshal(current)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if _, err := journal.output.Write(encoded); err != nil {
		return errors.Errorf("write Unreal Agent frame: %w", err)
	}
	return nil
}

func (journal *eventJournal) persistLocked() error {
	return writeJSONAtomically(journal.path, journal.frames)
}

func writeJSONAtomically(path string, value any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	temporary := path + ".tmp-" + uuid.NewString()
	if err := os.WriteFile(temporary, encoded, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	return nil
}
