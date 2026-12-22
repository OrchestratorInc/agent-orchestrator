package bridgeacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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
	stderr *lockedBuffer
	// readErr is set before exited closes when stdout could not be read, such as a line over maxLine.
	readErr error

	writeMu sync.Mutex
	stdin   io.WriteCloser
}

const (
	// liveCancelGrace is how long a cancelled turn may take to report its result before the process is stopped.
	liveCancelGrace = 10 * time.Second
	// liveLineLimit keeps every message under memcode's 1 MiB stdin line limit.
	liveLineLimit = 1<<20 - 1
)

var errSessionClosed = errors.New("the Chat session was closed")

func (a *agent) startLive(ctx context.Context, turn Turn) (*liveProcess, error) {
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil {
		return nil, err
	}
	procCtx, stop := context.WithCancel(context.Background())
	cmd := aoprocess.CommandContext(procCtx, a.cfg.Provider, invocation.Args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = turn.Cwd
	cmd.Env = mergeEnv(agentlaunch.EnvironmentFor("", os.Environ()), invocation.Env)
	stderr := &lockedBuffer{}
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
		if err := scanner.Err(); err != nil {
			// The rest of the stream can no longer be framed, so the process is stopped and the turn fails.
			p.readErr = errors.Errorf("read %s output: %w", filepath.Base(cmd.Path), err)
			stop()
		}
		_, _ = io.Copy(io.Discard, stdout)
		_ = cmd.Wait()
	}()
	init := map[string]string{"cwd": turn.Cwd}
	if model := strings.TrimSpace(turn.Model); model != "" {
		init["pin"] = model
	}
	if err := p.send(ctx, "initialize", "", init); err != nil {
		p.close()
		return nil, err
	}
	return p, nil
}

func envelopeLine(kind, id string, data any) ([]byte, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	line, err := json.Marshal(liveEnvelope{Version: "1", Type: kind, ID: id, Data: raw})
	if err != nil {
		return nil, err
	}
	return append(line, '\n'), nil
}

func (p *liveProcess) send(ctx context.Context, kind, id string, data any) error {
	line, err := envelopeLine(kind, id, data)
	if err != nil {
		return err
	}
	return p.write(ctx, line)
}

// write sends one line without letting a provider that stopped reading stdin block the turn: cancellation
// stops the process, which closes the pipe under the pending write.
func (p *liveProcess) write(ctx context.Context, line []byte) error {
	done := make(chan error, 1)
	go func() {
		p.writeMu.Lock()
		defer p.writeMu.Unlock()
		_, err := p.stdin.Write(line)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			return p.failure()
		}
		return nil
	case <-ctx.Done():
		p.close()
		return ctx.Err()
	case <-p.exited:
		return p.failure()
	}
}

// discardStaleEvents drops what memcode sent after the previous turn's result (state and usage updates), so it is
// not read as part of the next turn.
func (p *liveProcess) discardStaleEvents() {
	for {
		select {
		case <-p.events:
		default:
			return
		}
	}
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
	select {
	case <-p.exited:
		if p.readErr != nil {
			return p.readErr
		}
	default:
	}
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
	// The message is built before a process starts, so a prompt memcode cannot accept leaves no fresh process
	// behind that would skip the restored transcript on the next turn.
	var restored []transcriptRow
	if p == nil {
		restored = history
	}
	line, err := userTurnLine(restored, turn.Prompt)
	if err != nil {
		return err
	}
	if p == nil {
		started, err := a.startLive(ctx, turn)
		if err != nil {
			return err
		}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			started.close()
			return errSessionClosed
		}
		s.live = started
		s.mu.Unlock()
		p = started
	}
	p.discardStaleEvents()
	if err := p.write(ctx, line); err != nil {
		a.dropLive(s, p)
		return err
	}
	state := liveTurn{}
	var cancelled <-chan time.Time
	done := ctx.Done()
	for {
		select {
		case <-done:
			done = nil
			graceCtx, cancelGrace := context.WithTimeout(context.Background(), liveCancelGrace)
			sendErr := p.send(graceCtx, "cancel", "", struct{}{})
			cancelGrace()
			if sendErr != nil {
				a.dropLive(s, p)
				return ctx.Err()
			}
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
			finished, err := liveEvent(ctx, p, env, sink, &state)
			if err != nil {
				a.dropLive(s, p)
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

// liveTurn is what one memcode turn has reported so far.
type liveTurn struct {
	serial int
	// open pairs memcode's tool_result, which names only the tool, with its open tool_call.
	open    []liveTool
	sawTool bool
	// display is the tail of memcode's rendered output, which carries notices such as a missing model.
	display string
}

type liveTool struct{ id, name string }

const maxDisplayTail = 4 << 10

func liveEvent(ctx context.Context, p *liveProcess, env liveEnvelope, sink *notifySink, turn *liveTurn) (bool, error) {
	var data map[string]any
	_ = json.Unmarshal(env.Data, &data)
	switch env.Type {
	case "assistant_delta":
		sink.Text(stringField(data, "text"))
	case "display":
		turn.display += stringField(data, "text")
		if len(turn.display) > maxDisplayTail {
			turn.display = turn.display[len(turn.display)-maxDisplayTail:]
		}
	case "tool_call":
		turn.serial++
		turn.sawTool = true
		id := "memcode-tool-" + strconv.Itoa(turn.serial)
		name := firstNonEmpty(stringField(data, "name"), "tool")
		turn.open = append(turn.open, liveTool{id: id, name: name})
		title := name
		if target := stringField(data, "target"); target != "" {
			title += " " + target
		}
		sink.ToolStarted(id, title, firstNonNil(data["detail"]))
	case "tool_result":
		name := stringField(data, "name")
		for i := len(turn.open) - 1; i >= 0; i-- {
			if turn.open[i].name == name {
				sink.ToolFinished(turn.open[i].id, "", strings.EqualFold(stringField(data, "status"), "failed"))
				turn.open = append(turn.open[:i], turn.open[i+1:]...)
				break
			}
		}
	case "permission_request":
		// Chat runs bridged harnesses without interactive approvals, so anything memcode still asks about is refused.
		if err := p.send(ctx, "permission_response", env.ID, map[string]any{
			"allow": false, "reason": "Orchestrator Chat cannot ask for approval; this action was not run.",
		}); err != nil {
			return false, err
		}
	case "ask_request":
		if err := p.send(ctx, "ask_response", env.ID, map[string]string{"answer": ""}); err != nil {
			return false, err
		}
	case "error":
		sink.Failed(firstNonEmpty(stringField(data, "message"), "the provider reported an error"))
		return true, nil
	case "result":
		if sink.reply.Len() == 0 {
			sink.Text(stringField(data, "text"))
		}
		// A turn that neither answered nor ran a tool only rendered a notice, such as "no model selected".
		if sink.reply.Len() == 0 && !turn.sawTool {
			if notice := plainText(turn.display); notice != "" {
				sink.Failed(notice)
			}
		}
		return true, nil
	}
	return false, nil
}

var terminalEscape = regexp.MustCompile(`\x1b\[[0-9;?]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[\x40-\x5f]`)

func plainText(rendered string) string {
	return strings.TrimSpace(terminalEscape.ReplaceAllString(rendered, ""))
}

const (
	historyOpen    = "<previous_conversation>\nThis conversation was restored. Earlier turns, oldest first:\n\n"
	historyGap     = "[earlier turns omitted]\n\n"
	historyClosing = "</previous_conversation>\n\n"
)

// userTurnLine builds the user_turn message. A restored conversation's transcript goes with it, trimmed to the
// newest turns (plus the first, which carries AO's standing instructions) that keep the line under memcode's limit.
func userTurnLine(history []transcriptRow, prompt string) ([]byte, error) {
	bare, err := envelopeLine("user_turn", "", map[string]string{"text": prompt})
	if err != nil {
		return nil, err
	}
	if len(bare) > liveLineLimit {
		return nil, errors.Errorf("the message is %d bytes; memcode accepts at most %d", len(bare), liveLineLimit)
	}
	if len(history) == 0 {
		return bare, nil
	}
	budget := liveLineLimit - len(bare) - escapedLen(historyOpen+historyGap+historyClosing)
	rows := make([]string, len(history))
	for i, row := range history {
		rows[i] = "[" + row.Role + "]\n" + row.Text + "\n\n"
	}
	first := 0
	if cost := escapedLen(rows[0]); cost <= budget {
		budget -= cost
		first = 1
	}
	newest := len(rows)
	for newest > first && escapedLen(rows[newest-1]) <= budget {
		newest--
		budget -= escapedLen(rows[newest])
	}
	var b strings.Builder
	b.WriteString(historyOpen)
	if first == 1 {
		b.WriteString(rows[0])
	}
	if newest > first {
		b.WriteString(historyGap)
	}
	for _, row := range rows[newest:] {
		b.WriteString(row)
	}
	b.WriteString(historyClosing)
	b.WriteString(prompt)
	line, err := envelopeLine("user_turn", "", map[string]string{"text": b.String()})
	if err != nil || len(line) > liveLineLimit {
		return bare, err
	}
	return line, nil
}

// escapedLen is the length of text inside a JSON string; JSON escapes rune by rune, so the costs of pieces add up.
func escapedLen(text string) int {
	encoded, _ := json.Marshal(text)
	return len(encoded) - 2
}

// lockedBuffer is a bytes.Buffer that the process's stderr copier and failure reports can share.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
