package bridgeacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// liveEnvelope is one line of memcode's stream-json control protocol.
type liveEnvelope struct {
	Version string          `json:"version"`
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	TurnID  string          `json:"turn_id,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// liveProcess is one long-running provider that serves every turn of a Chat session.
type liveProcess struct {
	cmd    *exec.Cmd
	mode   ports.PermissionMode
	stop   context.CancelFunc
	events chan liveEnvelope
	exited chan struct{}
	quit   chan struct{}
	closed sync.Once
	stderr *bytes.Buffer

	writeMu sync.Mutex
	stdin   io.WriteCloser
}

// liveCancelGrace is how long a cancelled turn may take to report its result before the process is stopped.
const liveCancelGrace = 10 * time.Second

func (a *agent) startLive(turn Turn) (*liveProcess, error) {
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil {
		return nil, err
	}
	ctx, stop := context.WithCancel(context.Background())
	cmd := aoprocess.CommandContext(ctx, a.cfg.Provider, invocation.Args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = turn.Cwd
	cmd.Env = mergeEnv(os.Environ(), invocation.Env)
	stderr := &bytes.Buffer{}
	cmd.Stderr = &limitedWriter{w: stderr, n: 64 << 10}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		stop()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stop()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		stop()
		return nil, errors.Errorf("start %s: %w", filepath.Base(a.cfg.Provider), err)
	}
	p := &liveProcess{
		cmd: cmd, mode: turn.Mode, stop: stop, stdin: stdin, stderr: stderr,
		events: make(chan liveEnvelope, 64), exited: make(chan struct{}), quit: make(chan struct{}),
	}
	go func() {
		defer close(p.exited)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 0, 64<<10), maxLine)
		for scanner.Scan() {
			var env liveEnvelope
			if json.Unmarshal(scanner.Bytes(), &env) != nil || env.Type == "" {
				continue
			}
			select {
			case p.events <- env:
			case <-p.quit:
			}
		}
		_, _ = io.Copy(io.Discard, stdout)
		_ = cmd.Wait()
	}()
	init := map[string]string{"cwd": turn.Cwd}
	if model := strings.TrimSpace(turn.Model); model != "" {
		init["pin"] = model
	}
	if err := p.send("initialize", "", init); err != nil {
		p.close()
		return nil, err
	}
	return p, nil
}

func (p *liveProcess) send(kind, id string, data any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	line, err := json.Marshal(liveEnvelope{Version: "1", Type: kind, ID: id, Data: raw})
	if err != nil {
		return err
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, err = p.stdin.Write(append(line, '\n'))
	return err
}

func (p *liveProcess) alive() bool {
	select {
	case <-p.exited:
		return false
	default:
		return true
	}
}

func (p *liveProcess) close() {
	p.closed.Do(func() {
		close(p.quit)
		_ = p.stdin.Close()
		p.stop()
	})
	<-p.exited
}

func (p *liveProcess) failure() error {
	detail := strings.TrimSpace(p.stderr.String())
	if detail == "" {
		detail = "the provider exited during the turn"
	}
	return errors.Errorf("%s exited: %s", filepath.Base(p.cmd.Path), lastLines(detail, 20))
}

// runLive sends one turn to the session's provider process, starting it when needed. A process
// started for a session that already has turns, after a restart, first gets the earlier transcript.
func (a *agent) runLive(ctx context.Context, s *session, turn Turn, sink *notifySink) error {
	s.mu.Lock()
	p := s.live
	if p != nil && (!p.alive() || p.mode != turn.Mode) {
		s.live = nil
		s.mu.Unlock()
		p.close()
		s.mu.Lock()
		p = nil
	}
	history := s.state.Transcript
	s.mu.Unlock()
	text := turn.Prompt
	if p == nil {
		started, err := a.startLive(turn)
		if err != nil {
			return err
		}
		p = started
		s.mu.Lock()
		s.live = p
		s.mu.Unlock()
		text = withHistory(history, text)
	}
	if err := p.send("user_turn", "", map[string]string{"text": text}); err != nil {
		return p.failure()
	}
	tools := liveTools{}
	var cancelled <-chan time.Time
	done := ctx.Done()
	for {
		select {
		case <-done:
			done = nil
			_ = p.send("cancel", "", struct{}{})
			cancelled = time.After(liveCancelGrace)
		case <-cancelled:
			a.dropLive(s, p)
			return ctx.Err()
		case <-p.exited:
			a.dropLive(s, p)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return p.failure()
		case env := <-p.events:
			finished, err := liveEvent(p, env, sink, &tools)
			if err != nil {
				return err
			}
			if finished {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return nil
			}
		}
	}
}

func (a *agent) dropLive(s *session, p *liveProcess) {
	s.mu.Lock()
	if s.live == p {
		s.live = nil
	}
	s.mu.Unlock()
	p.close()
}

// liveTools pairs memcode's tool_result, which names only the tool, with its open tool_call.
type liveTools struct {
	serial int
	open   []liveTool
}

type liveTool struct{ id, name string }

func liveEvent(p *liveProcess, env liveEnvelope, sink *notifySink, tools *liveTools) (bool, error) {
	var data map[string]any
	_ = json.Unmarshal(env.Data, &data)
	switch env.Type {
	case "assistant_delta":
		sink.Text(stringField(data, "text"))
	case "tool_call":
		tools.serial++
		id := "memcode-tool-" + strconv.Itoa(tools.serial)
		name := firstNonEmpty(stringField(data, "name"), "tool")
		tools.open = append(tools.open, liveTool{id: id, name: name})
		title := name
		if target := stringField(data, "target"); target != "" {
			title += " " + target
		}
		sink.ToolStarted(id, title, firstNonNil(data["detail"]))
	case "tool_result":
		name := stringField(data, "name")
		for i := len(tools.open) - 1; i >= 0; i-- {
			if tools.open[i].name == name {
				sink.ToolFinished(tools.open[i].id, "", strings.EqualFold(stringField(data, "status"), "failed"))
				tools.open = append(tools.open[:i], tools.open[i+1:]...)
				break
			}
		}
	case "permission_request":
		// Chat runs bridged harnesses without interactive approvals, so anything memcode still asks about is refused.
		if err := p.send("permission_response", env.ID, map[string]any{
			"allow": false, "reason": "Orchestrator Chat cannot ask for approval; this action was not run.",
		}); err != nil {
			return false, p.failure()
		}
	case "ask_request":
		if err := p.send("ask_response", env.ID, map[string]string{"answer": ""}); err != nil {
			return false, p.failure()
		}
	case "error":
		sink.Failed(firstNonEmpty(stringField(data, "message"), "the provider reported an error"))
		return true, nil
	case "result":
		if sink.reply.Len() == 0 {
			sink.Text(stringField(data, "text"))
		}
		return true, nil
	}
	return false, nil
}

// withHistory gives a fresh provider process the conversation it is continuing.
func withHistory(history []transcriptRow, prompt string) string {
	if len(history) == 0 {
		return prompt
	}
	var b strings.Builder
	b.WriteString("<previous_conversation>\nThis conversation was restored. Earlier turns, oldest first:\n\n")
	for _, row := range history {
		b.WriteString("[" + row.Role + "]\n" + row.Text + "\n\n")
	}
	b.WriteString("</previous_conversation>\n\n")
	b.WriteString(prompt)
	return b.String()
}
