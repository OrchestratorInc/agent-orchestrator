package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeidentity"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ChatSendHolder makes messages for a session wait until release.
type ChatSendHolder interface {
	HoldSends(id domain.SessionID) (release func())
}

// moveToOpenCode2 moves an OpenCode 1 session, with its history, to OpenCode 2
// when only OpenCode 2 is installed. The caller releases the returned hold on
// OpenCode 2 once the session has started.
func (m *Manager) moveToOpenCode2(ctx context.Context, operation string, rec domain.SessionRecord, project domain.ProjectRecord, cwd string) (domain.SessionRecord, func(), error) {
	stay := func() {}
	chat := domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat
	if rec.Harness != domain.HarnessOpenCode || rec.NeedsImportResume() || chat && rec.Metadata.ProviderConversationID == "" {
		return rec, stay, nil
	}
	v1, _ := m.agents.Agent(domain.HarnessOpenCode)
	source, ok := v1.(interface {
		ports.AgentBinaryResolver
		ports.AgentNativeSessionConfigProvider
	})
	if !ok {
		return rec, stay, nil
	}
	_, err := source.ResolveBinary(ctx)
	var found *opencode.IncompatibleVersionError
	if !errors.As(err, &found) || found.FoundMajor != 2 {
		return rec, stay, nil
	}
	release, err := m.beginHarnessUse(domain.HarnessOpenCodeV2)
	if err != nil {
		return rec, stay, errors.Errorf("%s %s: %w", operation, rec.ID, err)
	}
	if holder, ok := m.chat.(ChatSendHolder); ok && chat {
		releaseUse, releaseSends := release, holder.HoldSends(rec.ID)
		release = func() {
			releaseUse()
			releaseSends()
		}
	}
	moved, err := m.moveHistoryToOpenCode2(ctx, source, rec, project, cwd)
	if err != nil {
		release()
		reason := ports.ErrOpenCodeHistoryNotMoved
		if errors.Is(err, opencode.ErrV1SessionGone) {
			reason = ports.ErrOpenCodeHistoryGone
		}
		return rec, stay, relaunchFailed("OpenCode 2 history", errors.Errorf("%s %s: %w: %w", operation, rec.ID, reason, err))
	}
	return moved, release, nil
}

func (m *Manager) moveHistoryToOpenCode2(ctx context.Context, source ports.AgentNativeSessionConfigProvider, rec domain.SessionRecord, project domain.ProjectRecord, cwd string) (domain.SessionRecord, error) {
	v2, _ := m.agents.Agent(domain.HarnessOpenCodeV2)
	importer, ok := v2.(interface {
		ImportOpenCode1(ctx context.Context, store, id, cwd string, env map[string]string) error
	})
	store, hasStore := m.store.(interface {
		MoveSessionHarness(ctx context.Context, expected domain.SessionRecord, target domain.AgentHarness, from, to string) error
	})
	if !ok || !hasStore {
		return rec, errors.New("OpenCode 2 history import is unavailable")
	}
	id := rec.Metadata.AgentSessionID
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		id = rec.Metadata.ProviderConversationID
		if err := persistenthost.Shutdown(ctx, m.dataDir, string(rec.ID)); err != nil {
			return rec, err
		}
	}
	moved := ""
	if id != "" {
		env := m.runtimeEnv(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env)
		dir, err := source.NativeSessionConfigDir(ctx, env)
		if err != nil {
			return rec, err
		}
		if err := importer.ImportOpenCode1(ctx, dir, id, cwd, env); err != nil {
			return rec, err
		}
		moved = opencodeidentity.Encode(domain.HarnessOpenCodeV2, id)
	}
	if err := store.MoveSessionHarness(ctx, rec, domain.HarnessOpenCodeV2, id, moved); err != nil {
		return rec, err
	}
	return m.getRecord(ctx, rec.ID)
}
