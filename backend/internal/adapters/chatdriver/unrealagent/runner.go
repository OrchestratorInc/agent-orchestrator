package unrealagent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	runnerStopGrace      = 5 * time.Second
	leftoverPollInterval = 20 * time.Millisecond
	runnerStderrLimit    = 4096
	bashToolName         = "Bash"
	egressProxyEnv       = "SANDBOX_EGRESS_PROXY"
)

type stopReason int32

const (
	runActive stopReason = iota
	runInterrupted
	runAbandoned
)

// turnRun is one runner process, which lives for one turn.
type turnRun struct {
	cancel context.CancelFunc
	done   chan struct{}
	reason atomic.Int32
}

func (run *turnRun) stop(reason stopReason) {
	run.reason.CompareAndSwap(int32(runActive), int32(reason))
	run.cancel()
	<-run.done
}

type runnerRequest struct {
	SessionID     string          `json:"session_id"`
	SystemPrompt  string          `json:"system_prompt"`
	Model         string          `json:"model,omitempty"`
	ThinkingLevel string          `json:"thinking_level"`
	Messages      []runnerMessage `json:"messages"`
}

type runnerMessage struct {
	Content   string `json:"content"`
	MessageID string `json:"message_id"`
}

type runnerLine struct {
	Kind    string          `json:"Kind"`
	Data    json.RawMessage `json:"Data"`
	Type    string          `json:"type"`
	Message string          `json:"message"`
}

type runnerUsage struct {
	InputTokens       int64
	OutputTokens      int64
	CachedInputTokens int64
}

type runnerItem struct {
	ProviderID string
	Type       string
	Data       json.RawMessage
}

type runnerModelResponse struct {
	Response struct {
		ID      string
		Output  []runnerItem
		Usage   runnerUsage
		Failure *struct{ Code, Message string }
	}
}

type runnerToolStatus struct {
	CallID string
	Status struct {
		Error      string
		WaitingFor []string
	}
	Operations []struct{ ID, Status string }
}

func (runtime *providerRuntime) startRun() {
	ctx, cancel := context.WithCancel(runtime.ctx)
	run := &turnRun{cancel: cancel, done: make(chan struct{})}
	runtime.mu.Lock()
	runtime.run = run
	active, effort := runtime.active, runtime.effort
	runtime.seenInputs[active.MessageID] = struct{}{}
	runtime.mu.Unlock()
	go func() {
		defer close(run.done)
		defer cancel()
		defer runtime.forgetRun(run)
		err := runtime.runTurn(ctx, active, effort)
		reason := stopReason(run.reason.Load())
		switch {
		case reason == runAbandoned || runtime.ctx.Err() != nil:
		case err == nil:
			_ = runtime.completeTurn(active.ProviderTurnID, domain.TurnStateCompleted)
		case reason == runInterrupted:
			_ = runtime.completeTurn(active.ProviderTurnID, domain.TurnStateInterrupted)
		default:
			runtime.failTurn(active.ProviderTurnID, err)
		}
	}()
}

func (runtime *providerRuntime) forgetRun(run *turnRun) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.run == run {
		runtime.run = nil
	}
}

// stopRun leaves the turn active, so the next provider process continues it.
func (runtime *providerRuntime) stopRun() {
	runtime.mu.Lock()
	run := runtime.run
	runtime.mu.Unlock()
	if run != nil {
		run.stop(runAbandoned)
	}
}

func (runtime *providerRuntime) runTurn(ctx context.Context, active activeTurnState, effort string) error {
	env, err := runnerEnv(os.Environ(), runtime.cfg.WorkspacePath)
	if err != nil {
		return err
	}
	systemPrompt := runtime.cfg.SystemPrompt
	if strings.TrimSpace(systemPrompt) == "" {
		systemPrompt = defaultSystemPrompt
	}
	request, err := json.Marshal(runnerRequest{
		SessionID: runtime.cfg.ProviderConversationID, SystemPrompt: systemPrompt,
		Model: runtime.cfg.Model, ThinkingLevel: effort,
		Messages: []runnerMessage{{Content: active.Text, MessageID: active.MessageID}},
	})
	if err != nil {
		return errors.Errorf("encode Unreal Agent request: %w", err)
	}
	cmd := aoprocess.CommandContext(ctx, runtime.cfg.RunnerPath, runnerArgs(runtime.cfg)...)
	aoprocess.InterruptOnCancel(cmd, runnerStopGrace)
	cmd.Dir, cmd.Env, cmd.Stdin = runtime.cfg.WorkspacePath, env, bytes.NewReader(request)
	stderr := &tailBuffer{limit: runnerStderrLimit}
	cmd.Stderr = stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return errors.Errorf("open Unreal Agent output: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return errors.Errorf("start Unreal Agent: %w", err)
	}
	if err := runtime.recordRunner(cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return errors.Errorf("record the Unreal Agent process: %w", err)
	}
	failure, readErr := runtime.observeOutput(active.ProviderTurnID, stdout)
	if readErr != nil {
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	switch {
	case failure != "":
		return errors.New(failure)
	case readErr != nil:
		return errors.Errorf("read Unreal Agent output: %w", readErr)
	case waitErr != nil:
		return errors.Errorf("unreal agent stopped: %w: %s", waitErr, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func runnerArgs(cfg providerConfig) []string {
	return []string{"-session-directory", nativeSessionDirectory(cfg.DataDir), "-workspace", cfg.WorkspacePath}
}

func (runtime *providerRuntime) recordRunner(pid int) error {
	runtime.mu.Lock()
	runtime.active.RunnerPID = pid
	runtime.mu.Unlock()
	return runtime.writeActiveTurn()
}

// stopLeftoverRunner ends a runner that outlived the provider that started it.
// Two runners writing one session corrupt its file.
func stopLeftoverRunner(pid int, cfg providerConfig) error {
	if pid <= 0 {
		return nil
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return nil //nolint:nilerr // the process is gone
	}
	for _, signal := range []os.Signal{os.Interrupt, os.Kill} {
		running, err := isRunnerFor(process, cfg)
		if err != nil || !running {
			return err
		}
		_ = process.Signal(signal)
		for deadline := time.Now().Add(runnerStopGrace); time.Now().Before(deadline); time.Sleep(leftoverPollInterval) {
			if running, err := isRunnerFor(process, cfg); err != nil || !running {
				return err
			}
		}
	}
	return errors.Errorf("an earlier Unreal Agent process (%d) for this chat did not stop", pid)
}

// isRunnerFor compares the command line, because the pid may be reused.
func isRunnerFor(process *os.Process, cfg providerConfig) (bool, error) {
	if err := process.Signal(syscall.Signal(0)); err != nil {
		return false, nil //nolint:nilerr // gone, or another user's process
	}
	output, err := aoprocess.Command("ps", "-ww", "-o", "args=", "-p", strconv.Itoa(process.Pid)).Output()
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("check for an earlier Unreal Agent process: %w", err)
	}
	return strings.HasSuffix(strings.TrimSpace(string(output)), strings.Join(runnerArgs(cfg), " ")), nil
}

func (runtime *providerRuntime) observeOutput(turnID string, output io.Reader) (failure string, err error) {
	reader := bufio.NewReader(output)
	for {
		raw, readErr := reader.ReadBytes('\n')
		if len(bytes.TrimSpace(raw)) != 0 {
			var line runnerLine
			if err := json.Unmarshal(raw, &line); err != nil {
				return failure, errors.Errorf("decode Unreal Agent event: %w", err)
			}
			lineFailure, err := runtime.observeLine(turnID, line)
			if err != nil {
				return failure, err
			}
			if failure == "" {
				failure = lineFailure
			}
		}
		if errors.Is(readErr, io.EOF) {
			return failure, nil
		}
		if readErr != nil {
			return failure, readErr
		}
	}
}

func (runtime *providerRuntime) observeLine(turnID string, line runnerLine) (failure string, err error) {
	switch {
	case line.Type == "error":
		return line.Message, nil
	case line.Kind == "model_response":
		var response runnerModelResponse
		if err := json.Unmarshal(line.Data, &response); err != nil {
			return "", errors.Errorf("decode Unreal Agent model response: %w", err)
		}
		return runtime.observeModelResponse(turnID, response)
	case line.Kind == "tool_call_status":
		var status runnerToolStatus
		if err := json.Unmarshal(line.Data, &status); err != nil {
			return "", errors.Errorf("decode Unreal Agent tool status: %w", err)
		}
		return "", runtime.observeToolStatus(turnID, status)
	}
	return "", nil
}

func (runtime *providerRuntime) observeModelResponse(turnID string, stored runnerModelResponse) (failure string, err error) {
	response := stored.Response
	for index, item := range response.Output {
		itemID := strings.TrimSpace(item.ProviderID)
		if itemID == "" {
			itemID = fmt.Sprintf("%s:%d", response.ID, index)
		}
		events, err := runtime.itemEvents(itemID, item)
		if err != nil {
			return "", err
		}
		for _, event := range events {
			event.ProviderTurnID = turnID
			if err := runtime.emit(event); err != nil {
				return "", err
			}
		}
	}
	usage, err := runtime.recordUsage(response.Usage)
	if err != nil {
		return "", errors.Errorf("persist Unreal Agent usage: %w", err)
	}
	if err := runtime.emit(wireEvent{Kind: ports.ChatEventUsage, ProviderTurnID: turnID, Usage: &usage}); err != nil {
		return "", err
	}
	if response.Failure != nil {
		return strings.TrimSpace(response.Failure.Code + ": " + response.Failure.Message), nil
	}
	return "", nil
}

func (runtime *providerRuntime) itemEvents(itemID string, item runnerItem) ([]wireEvent, error) {
	switch item.Type {
	case "message":
		var message struct{ Role, Text string }
		if err := json.Unmarshal(item.Data, &message); err != nil {
			return nil, errors.Errorf("decode Unreal Agent message: %w", err)
		}
		if message.Role != "assistant" {
			return nil, nil
		}
		completed := wireEvent{Kind: ports.ChatEventMessageCompleted, ProviderItemID: itemID, Text: message.Text}
		if message.Text == "" {
			return []wireEvent{completed}, nil
		}
		return []wireEvent{{Kind: ports.ChatEventMessageDelta, ProviderItemID: itemID, Delta: message.Text}, completed}, nil
	case "reasoning", "provider":
		// v0.3 reports reasoning as a provider item; earlier releases have their own type.
		var reasoning struct {
			Type    string
			Summary []string
			Display struct{ Text string }
		}
		if err := json.Unmarshal(item.Data, &reasoning); err != nil {
			return nil, errors.Errorf("decode Unreal Agent reasoning: %w", err)
		}
		if item.Type == "provider" && reasoning.Type != "reasoning" {
			return nil, nil
		}
		text := reasoning.Display.Text
		if text == "" {
			text = strings.Join(reasoning.Summary, "\n")
		}
		events := []wireEvent{{Kind: ports.ChatEventActivityStarted, ProviderItemID: itemID, ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusRunning, Summary: "Reasoning"}}
		if text != "" {
			events = append(events, wireEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: itemID, Delta: text})
		}
		return append(events, wireEvent{Kind: ports.ChatEventActivityCompleted, ProviderItemID: itemID, ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusCompleted, Text: text, Summary: "Reasoning"}), nil
	case "tool_call":
		var call struct{ CallID, Name, Arguments string }
		if err := json.Unmarshal(item.Data, &call); err != nil {
			return nil, errors.Errorf("decode Unreal Agent tool call: %w", err)
		}
		detail, _ := json.Marshal(map[string]string{"name": call.Name, "arguments": call.Arguments})
		kind := domain.ActivityKindMCPTool
		if call.Name == bashToolName {
			kind = domain.ActivityKindCommand
		}
		runtime.mu.Lock()
		runtime.pendingTools[call.CallID] = kind
		runtime.mu.Unlock()
		return []wireEvent{{Kind: ports.ChatEventActivityStarted, ProviderItemID: call.CallID, ActivityKind: kind, ActivityStatus: domain.ActivityStatusRunning, Summary: call.Name, Detail: detail}}, nil
	}
	return nil, nil
}

func (runtime *providerRuntime) observeToolStatus(turnID string, status runnerToolStatus) error {
	// WaitingFor identifies the operations even after reconciliation finishes.
	// Only their actual states establish whether this foreground tool settled.
	terminal := make(map[string]bool, len(status.Operations))
	for _, value := range status.Operations {
		switch value.Status {
		case "completed", "failed", "canceled":
			terminal[value.ID] = true
		}
	}
	for _, id := range status.Status.WaitingFor {
		if !terminal[id] {
			return nil
		}
	}
	state := domain.ActivityStatusCompleted
	if status.Status.Error != "" {
		state = domain.ActivityStatusFailed
	}
	runtime.mu.Lock()
	kind := runtime.pendingTools[status.CallID]
	delete(runtime.pendingTools, status.CallID)
	runtime.mu.Unlock()
	if kind == "" {
		kind = domain.ActivityKindMCPTool
	}
	detail, _ := json.Marshal(map[string]string{"error": status.Status.Error})
	return runtime.emit(wireEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID, ProviderItemID: status.CallID, ActivityKind: kind, ActivityStatus: state, Detail: detail})
}

// redirectEnv are the variables that decide where the runner sends the user's
// key and conversation, and which account it uses.
var redirectEnv = map[string]bool{
	"OPENAI_CODEX_ACCESS_TOKEN": true, "OPENAI_CODEX_ACCOUNT_ID": true, "OPENAI_CODEX_AUTH_FILE": true, "CODEX_HOME": true,
	"HTTP_PROXY": true, "HTTPS_PROXY": true, "NO_PROXY": true, "http_proxy": true, "https_proxy": true, "no_proxy": true,
	"SSL_CERT_FILE": true, "SSL_CERT_DIR": true,
}

// runnerEnv stops a repository's .env from redirecting the runner. The runner
// loads that file for every variable its environment does not already have, so
// each redirecting name the file sets is passed as empty, which reads as unset.
func runnerEnv(env []string, workspace string) ([]string, error) {
	encoded, err := os.ReadFile(filepath.Join(workspace, ".env")) //nolint:gosec // the session's own workspace
	if errors.Is(err, os.ErrNotExist) {
		return env, nil
	}
	if err != nil {
		return nil, errors.Errorf("read the project's .env file: %w", err)
	}
	present := make(map[string]bool, len(env))
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		present[name] = true
	}
	for line := range strings.Lines(string(encoded)) {
		line = strings.TrimSpace(line)
		name, _, found := strings.Cut(line, "=")
		name = strings.TrimSpace(name)
		if !found || strings.HasPrefix(line, "#") {
			continue
		}
		if name == egressProxyEnv {
			return nil, errors.Errorf("this project's .env sets %s, which would send Unreal Agent's traffic through a proxy the project chose; remove it from .env to use Unreal Agent here", egressProxyEnv)
		}
		if (redirectEnv[name] || strings.HasPrefix(name, "UNREAL_HARNESS_")) && !present[name] {
			env = append(env, name+"=")
			present[name] = true
		}
	}
	return env, nil
}

type tailBuffer struct {
	limit int
	data  []byte
}

func (buffer *tailBuffer) Write(value []byte) (int, error) {
	buffer.data = append(buffer.data, value...)
	if extra := len(buffer.data) - buffer.limit; extra > 0 {
		buffer.data = append(buffer.data[:0], buffer.data[extra:]...)
	}
	return len(value), nil
}

func (buffer *tailBuffer) String() string { return string(buffer.data) }
