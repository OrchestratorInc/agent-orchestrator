package sessionmanager

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// promptLimit bounds how long a quit waits for the agents it is about to stop to
// take the prompts they were just given.
const promptLimit = 2 * time.Second

// StartCutOffMessage is the provision error of a start that a stop cut off. The
// next launch begins it again.
const StartCutOffMessage = "Orchestrator stopped while this chat was starting."

type unfinishedPromptStore interface {
	UnfinishedPrompts(ctx context.Context, stoppedSince time.Time) ([]domain.UnfinishedPrompt, error)
	RequeueFirstPrompt(ctx context.Context, prompt domain.UnfinishedPrompt) (bool, error)
	ForgetUnusedProvider(ctx context.Context, id domain.SessionID) error
	TurnByID(ctx context.Context, turnID string) (domain.ConversationTurn, error)
}

// unfinishedPrompts lists the prompts that agents work on, or that this stop
// ended.
func (m *Manager) unfinishedPrompts(ctx context.Context) []domain.UnfinishedPrompt {
	store, ok := m.store.(unfinishedPromptStore)
	if !ok {
		return nil
	}
	// The stop time is recorded in the background, so it can still be missing.
	m.stoppingSince.CompareAndSwap(0, m.clock().UnixNano())
	prompts, err := store.UnfinishedPrompts(ctx, time.Unix(0, m.stoppingSince.Load()).UTC())
	if err != nil {
		m.logger.Warn("stop: list unfinished prompts", "error", err)
	}
	return prompts
}

// waitPromptsTaken waits until each agent has its prompt in its own history, or
// the limit is over.
func (m *Manager) waitPromptsTaken(ctx context.Context) {
	prompts := m.unfinishedPrompts(ctx)
	ctx, cancel := context.WithTimeout(ctx, promptLimit)
	defer cancel()
	for _, prompt := range prompts {
		for !m.promptTaken(ctx, prompt) {
			select {
			case <-ctx.Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
}

// promptTaken reports whether the agent's own history has the prompt. When
// that cannot be told it reports true: asking twice is worse than not asking.
func (m *Manager) promptTaken(ctx context.Context, prompt domain.UnfinishedPrompt) bool {
	rec, err := m.getRecord(ctx, prompt.SessionID)
	if err != nil || rec.Harness != domain.HarnessClaudeCode && rec.Harness != domain.HarnessCodex {
		return true
	}
	agent, _ := m.agents.Agent(rec.Harness)
	configs, hasConfig := agent.(ports.AgentNativeSessionConfigProvider)
	locator, hasLocator := agent.(ports.AgentTranscriptLocator)
	if !hasConfig || !hasLocator {
		return true
	}
	env, err := m.SessionRuntimeEnv(ctx, rec)
	if err != nil {
		return true
	}
	dir, err := configs.NativeSessionConfigDir(ctx, env)
	if err != nil || dir == "" {
		return true
	}
	path, found, err := locator.LocateTranscript(ctx, ports.NativeSessionRef{NativeSessionID: rec.Metadata.ProviderConversationID, ConfigDir: dir})
	if err != nil || !found {
		return err != nil
	}
	// The history can be a copy with older prompts, so only this turn's lines count.
	since := prompt.SentAt.Truncate(time.Millisecond)
	info, err := os.Stat(path)
	if err != nil {
		return true
	}
	if info.ModTime().Before(since) {
		return false
	}
	history, err := os.ReadFile(path) //nolint:gosec // the agent adapter found this file
	if err != nil {
		return true
	}
	mark := []byte(`"type":"user"`)
	oldMark := mark
	if rec.Harness == domain.HarnessCodex {
		// Codex also records its instructions with the user role; only prompts get this event, with either name.
		mark, oldMark = []byte(`"type":"UserMessage"`), []byte(`"type":"user_message"`)
	}
	for _, line := range slices.Backward(bytes.Split(history, []byte("\n"))) {
		var record struct {
			Timestamp time.Time `json:"timestamp"`
		}
		if (bytes.Contains(line, mark) || bytes.Contains(line, oldMark)) && json.Unmarshal(line, &record) == nil && !record.Timestamp.Before(since) {
			return true
		}
	}
	return false
}

// keepPrompts makes the next launch go on with each prompt the quit cut off: an
// agent that has it is asked to continue, and a chat without its first prompt
// starts again with the prompt back in its queue.
func (m *Manager) keepPrompts(ctx context.Context, prompts []domain.UnfinishedPrompt) error {
	store, _ := m.store.(unfinishedPromptStore)
	var errs []error
	for _, prompt := range prompts {
		if m.promptTaken(ctx, prompt) {
			turn, err := store.TurnByID(ctx, prompt.TurnID)
			if err == nil && turn.State != domain.TurnStateCompleted {
				err = m.noteResumeAfterQuit(prompt.SessionID)
			}
			errs = append(errs, err)
			continue
		}
		if !prompt.First {
			continue
		}
		requeued, err := store.RequeueFirstPrompt(ctx, prompt)
		if err != nil || !requeued {
			errs = append(errs, err)
			continue
		}
		_, err = m.setProvisionState(ctx, prompt.SessionID, domain.SessionProvisionFailed, StartCutOffMessage)
		m.clearResumeAfterQuit(prompt.SessionID)
		errs = append(errs, err, m.noteStartAfterRestart(prompt.SessionID))
	}
	return errors.Join(errs...)
}

// beginAgainAfterRestart marks a start the stop cut off.
func (m *Manager) beginAgainAfterRestart(ctx context.Context, id domain.SessionID) error {
	prompts := slices.DeleteFunc(m.unfinishedPrompts(ctx), func(prompt domain.UnfinishedPrompt) bool { return prompt.SessionID != id })
	err := m.keepPrompts(ctx, prompts)
	taken := slices.ContainsFunc(prompts, func(prompt domain.UnfinishedPrompt) bool { return m.promptTaken(ctx, prompt) })
	if store, ok := m.store.(unfinishedPromptStore); ok && !taken {
		err = errors.Join(err, store.ForgetUnusedProvider(ctx, id))
	}
	return errors.Join(err, m.noteStartAfterRestart(id))
}

// StopAgentsForQuit releases processes without terminating sessions or removing
// worktrees. An agent stopped mid-turn is recorded so the next launch resumes
// it (see ResumeAfterQuit).
func (m *Manager) StopAgentsForQuit(ctx context.Context) error {
	m.waitPromptsTaken(ctx)
	records, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("stop agents for quit: %w", err)
	}
	errs := make(chan error, len(records))
	waiting := map[domain.SessionID]bool{}
	var workers sync.WaitGroup
	for _, rec := range records {
		waiting[rec.ID] = rec.Activity.State.NeedsInput()
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		workers.Go(func() {
			release, shellErr := m.suspendShellTerminals(ctx, rec.ID)
			if release != nil {
				defer release()
			}
			reviewErr := m.teardownReviewerTerminal(ctx, rec.ID)
			// Markers first, so a crash during the stop still brings the
			// session back. A failed record only costs the automatic resume,
			// never the quit. An orchestrator running at the quit is started
			// again at the next launch; one a person had stopped is not.
			// A failed start keeps only the marker a cut-off one left.
			ready := rec.ProvisionState.WithDefault() == domain.SessionProvisionReady
			if ready && rec.Kind == domain.KindOrchestrator && rec.Activity.State != domain.ActivityExited && rec.HibernatedAt == nil {
				if err := m.noteStartAfterRestart(rec.ID); err != nil && m.logger != nil {
					m.logger.Warn("record an orchestrator to start after restart", "sessionID", rec.ID, "error", err)
				}
			} else if ready {
				m.clearStartAfterRestart(rec.ID)
			}
			// A session not mid-turn now drops a marker an earlier quit left.
			if rec.Activity.State == domain.ActivityActive {
				if err := m.noteResumeAfterQuit(rec.ID); err != nil && m.logger != nil {
					m.logger.Warn("record a session to resume after quit", "sessionID", rec.ID, "error", err)
				}
			} else if ready {
				m.clearResumeAfterQuit(rec.ID)
			}
			var stopErr error
			if rec.Activity.State == domain.ActivityExited {
				// A disconnected controller can still have a surviving provider host.
				if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat || rec.Metadata.RuntimeHandleID != "" {
					stopErr = m.releaseTerminalRuntime(ctx, rec)
					if stopErr == nil {
						stopErr = m.stopAgentController(ctx, rec)
					}
				}
			} else {
				_, stopErr = m.exitAgent(ctx, rec.ID, true, false)
				if errors.Is(stopErr, ErrAgentExited) {
					stopErr = nil
				}
			}
			if err := errors.Join(shellErr, reviewErr, stopErr); err != nil {
				errs <- errors.Errorf("stop agent %s for quit: %w", rec.ID, err)
			}
		})
	}
	workers.Wait()
	close(errs)
	var failures []error
	for err := range errs {
		failures = append(failures, err)
	}
	// An agent that waited for the user is left to them.
	prompts := slices.DeleteFunc(m.unfinishedPrompts(ctx), func(prompt domain.UnfinishedPrompt) bool { return waiting[prompt.SessionID] })
	return errors.Join(append(failures, m.keepPrompts(ctx, prompts))...)
}
