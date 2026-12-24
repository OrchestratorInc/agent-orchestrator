package sessionmanager

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// firstPromptLimit bounds how long a quit waits for the agents it is about to
// stop to take their first prompt.
const firstPromptLimit = 2 * time.Second

const startCutOffMessage = "Orchestrator stopped while this chat was starting."

type firstPromptStore interface {
	UnfinishedFirstPrompts(ctx context.Context, stoppedSince time.Time) ([]domain.FirstPrompt, error)
	RequeueFirstPrompt(ctx context.Context, prompt domain.FirstPrompt) (bool, error)
	ForgetUnusedProvider(ctx context.Context, id domain.SessionID) error
	TurnByID(ctx context.Context, turnID string) (domain.ConversationTurn, error)
}

// unfinishedFirstPrompts lists the first prompts that agents work on, or that
// this stop ended.
func (m *Manager) unfinishedFirstPrompts(ctx context.Context) []domain.FirstPrompt {
	store, ok := m.store.(firstPromptStore)
	if !ok {
		return nil
	}
	prompts, err := store.UnfinishedFirstPrompts(ctx, time.Unix(0, m.stoppingSince.Load()).UTC())
	if err != nil {
		m.logger.Warn("stop: list first prompts", "error", err)
	}
	return prompts
}

// waitFirstPromptsTaken waits until each agent on its first prompt has it in
// its own history, or the limit is over.
func (m *Manager) waitFirstPromptsTaken(ctx context.Context) {
	prompts := m.unfinishedFirstPrompts(ctx)
	ctx, cancel := context.WithTimeout(ctx, firstPromptLimit)
	defer cancel()
	for _, prompt := range prompts {
		for !m.firstPromptTaken(ctx, prompt) {
			select {
			case <-ctx.Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
}

// firstPromptTaken reports whether the agent's own history has the prompt. When
// that cannot be told it reports true: asking twice is worse than not asking.
func (m *Manager) firstPromptTaken(ctx context.Context, prompt domain.FirstPrompt) bool {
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
	history, err := os.ReadFile(path) //nolint:gosec // the agent adapter found this file
	if err != nil {
		return true
	}
	if rec.Harness == domain.HarnessClaudeCode {
		return bytes.Contains(history, []byte(`"type":"user"`))
	}
	line, _, _ := strings.Cut(strings.TrimSpace(prompt.Text), "\n")
	var text bytes.Buffer
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(line); err != nil {
		return true
	}
	return bytes.Contains(history, bytes.Trim(text.Bytes(), "\"\n"))
}

// keepFirstPrompts makes the next launch go on with each first prompt the quit
// cut off: an agent that has it is asked to continue, any other starts again
// with the prompt back in its queue.
func (m *Manager) keepFirstPrompts(ctx context.Context, prompts []domain.FirstPrompt) error {
	store, _ := m.store.(firstPromptStore)
	var errs []error
	for _, prompt := range prompts {
		if m.firstPromptTaken(ctx, prompt) {
			turn, err := store.TurnByID(ctx, prompt.TurnID)
			if err == nil && turn.State != domain.TurnStateCompleted {
				err = m.noteResumeAfterQuit(prompt.SessionID)
			}
			errs = append(errs, err)
			continue
		}
		requeued, err := store.RequeueFirstPrompt(ctx, prompt)
		if err != nil || !requeued {
			errs = append(errs, err)
			continue
		}
		_, err = m.setProvisionState(ctx, prompt.SessionID, domain.SessionProvisionFailed, startCutOffMessage)
		m.clearResumeAfterQuit(prompt.SessionID)
		errs = append(errs, err, m.noteStartAfterRestart(prompt.SessionID))
	}
	return errors.Join(errs...)
}

// beginAgainAfterRestart marks a start the stop cut off.
func (m *Manager) beginAgainAfterRestart(ctx context.Context, id domain.SessionID) error {
	prompts := slices.DeleteFunc(m.unfinishedFirstPrompts(ctx), func(prompt domain.FirstPrompt) bool { return prompt.SessionID != id })
	err := m.keepFirstPrompts(ctx, prompts)
	if store, ok := m.store.(firstPromptStore); ok {
		err = errors.Join(err, store.ForgetUnusedProvider(ctx, id))
	}
	return errors.Join(err, m.noteStartAfterRestart(id))
}

// StopAgentsForQuit releases processes without terminating sessions or removing
// worktrees. An agent stopped mid-turn is recorded so the next launch resumes
// it (see ResumeAfterQuit).
func (m *Manager) StopAgentsForQuit(ctx context.Context) error {
	m.waitFirstPromptsTaken(ctx)
	records, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("stop agents for quit: %w", err)
	}
	errs := make(chan error, len(records))
	var workers sync.WaitGroup
	for _, rec := range records {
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
	return errors.Join(append(failures, m.keepFirstPrompts(ctx, m.unfinishedFirstPrompts(ctx)))...)
}
