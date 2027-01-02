package chat

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/sessionfork"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionmove"
)

// SessionTurns returns every turn AO holds for a session, oldest first: the
// completed Chat exchanges merged by time with the stored Terminal UI turns.
// A turn is written to one of the two stores only, so merging never repeats it.
// A session that has never been in Chat simply has no conversation.
func (s *Service) SessionTurns(ctx context.Context, id domain.SessionID) ([]domain.HandoffTurn, error) {
	turns, _, err := s.sessionTurns(ctx, id, false, time.Time{}, nil)
	return turns, err
}

func (s *Service) sessionTurns(ctx context.Context, id domain.SessionID, currentContext bool, upTo time.Time, forkTurn *domain.ConversationTurn) ([]domain.HandoffTurn, bool, error) {
	var turns []domain.HandoffTurn
	var resetAt time.Time
	var resetSequence int64
	conversation, err := s.store.ConversationForSession(ctx, id)
	switch {
	case errors.Is(err, domain.ErrNoConversation):
	case err != nil:
		return nil, false, err
	case s.reader != nil:
		rows, readErr := s.reader.LoadConversationSnapshot(ctx, conversation.ID)
		if readErr != nil {
			return nil, false, errors.Errorf("load conversation %s turns: %w", conversation.ID, readErr)
		}
		var lastSequence int64
		if forkTurn != nil {
			lastSequence = forkTurn.ReleasedAfterSequence
			index := slices.IndexFunc(rows.Turns, func(turn domain.ConversationTurn) bool { return turn.ID == forkTurn.ID })
			if index < 0 {
				return nil, false, domain.ErrNoConversationTurn
			}
			rows.Turns = rows.Turns[:index+1]
			for _, message := range rows.Messages {
				if message.TurnID == forkTurn.ID {
					lastSequence = max(lastSequence, message.Sequence)
				}
			}
		}
		if currentContext {
			for _, activity := range rows.Activities {
				var detail providerSwitchActivityDetail
				if activity.Kind == domain.ActivityKindSystem && json.Unmarshal(activity.Detail, &detail) == nil && detail.Event == "context_reset" && activity.Sequence > resetSequence && ((forkTurn != nil && activity.Sequence <= lastSequence) || (forkTurn == nil && (upTo.IsZero() || !activity.CreatedAt.After(upTo)))) {
					resetSequence, resetAt = activity.Sequence, activity.CreatedAt
				}
			}
			if resetSequence > 0 {
				rows.Messages = messagesAfterContextReset(rows.Messages, rows.Turns, resetSequence)
			}
		}
		turns = chatHandoffTurns(rows.Turns, rows.Messages, rows.Activities)
	}
	stored, err := s.store.ListTerminalTurns(ctx, id)
	if err != nil {
		return nil, false, err
	}
	for _, turn := range stored {
		if resetSequence == 0 || turn.At.After(resetAt) {
			turns = append(turns, turn)
		}
	}
	sort.SliceStable(turns, func(i, j int) bool { return turns[i].At.Before(turns[j].At) })
	return turns, resetSequence > 0, nil
}

func messagesAfterContextReset(messages []domain.ConversationMessage, turns []domain.ConversationTurn, sequence int64) []domain.ConversationMessage {
	released := make(map[string]int64, len(turns))
	for _, turn := range turns {
		released[turn.ID] = turn.ReleasedAfterSequence
	}
	visible := messages[:0]
	for _, message := range messages {
		if message.Sequence > sequence || released[message.TurnID] >= sequence {
			visible = append(visible, message)
		}
	}
	return visible
}

// chatHandoffTurns reduces a conversation to one request and its latest response
// per turn the agent took up. A request is what a person typed or what was sent
// to the session through AO; the daemon's own messages are not requests.
//
// A turn that ended before the agent finished it (interrupted or failed) is kept
// and marked unfinished, with or without a response: it is often the very
// request the next agent is asked to continue. A failed turn's error follows
// its response, so a request the provider rejected reads as failed. A recovered turn's outcome is
// unknown, so it is marked unfinished only when it has no response. Queued, running,
// and withdrawn turns are left out, as are queued messages Stop swept to
// interrupted before they reached the provider (see continuationRelevantTurn).
//
// Each turn is credited to the provider that answered it: the one the newest
// switch marker before it brought in. Turns before the first marker were the
// first source's. Sequences are the conversation's, so an edit's new branch,
// whose turns come after the marker of the agent it runs on, is credited too.
func chatHandoffTurns(turns []domain.ConversationTurn, messages []domain.ConversationMessage, activities []domain.ConversationActivity) []domain.HandoffTurn {
	type marker struct {
		sequence int64
		target   domain.AgentHarness
	}
	var markers []marker
	var firstSource domain.AgentHarness
	for _, activity := range activities {
		var detail providerSwitchActivityDetail
		if activity.Kind != domain.ActivityKindSystem || json.Unmarshal(activity.Detail, &detail) != nil || (detail.Event != "provider_switch" && detail.Event != "context_reset") {
			continue
		}
		if len(markers) == 0 {
			firstSource = detail.SourceHarness
		}
		markers = append(markers, marker{sequence: activity.Sequence, target: detail.TargetHarness})
	}
	sort.Slice(markers, func(i, j int) bool { return markers[i].sequence < markers[j].sequence })
	answeredBy := func(sequence int64) domain.AgentHarness {
		harness := firstSource
		for _, m := range markers {
			if m.sequence < sequence {
				harness = m.target
			}
		}
		return harness
	}
	type exchange struct {
		user, assistant *domain.ConversationMessage
		state           domain.TurnState
		// failure is a failed turn's error, if it recorded one, shown after its response.
		failure string
	}
	exchanges := make(map[string]*exchange, len(turns))
	for _, turn := range turns {
		if !continuationRelevantTurn(turn) {
			continue
		}
		switch turn.State {
		case domain.TurnStateCompleted, domain.TurnStateInterrupted, domain.TurnStateFailed, domain.TurnStateRecovered:
			exchanges[turn.ID] = &exchange{state: turn.State}
			if turn.State == domain.TurnStateFailed {
				exchanges[turn.ID].failure = strings.TrimSpace(turn.ErrorMessage)
			}
		}
	}
	for index := range messages {
		message := &messages[index]
		pair := exchanges[message.TurnID]
		if pair == nil || message.Streaming {
			continue
		}
		switch message.Role {
		case domain.MessageRoleUser:
			asked := message.Origin == domain.MessageOriginHuman || message.Origin == domain.MessageOriginAutomation
			if asked && (pair.user == nil || message.Sequence < pair.user.Sequence) {
				pair.user = message
			}
		case domain.MessageRoleAssistant:
			if pair.assistant == nil || message.Sequence > pair.assistant.Sequence {
				pair.assistant = message
			}
		}
	}
	complete := make([]*exchange, 0, len(exchanges))
	for _, pair := range exchanges {
		if pair.user != nil && (pair.assistant != nil || pair.state != domain.TurnStateCompleted) && strings.TrimSpace(pair.user.Text) != "" {
			complete = append(complete, pair)
		}
	}
	sort.Slice(complete, func(i, j int) bool { return complete[i].user.Sequence < complete[j].user.Sequence })
	out := make([]domain.HandoffTurn, 0, len(complete))
	for _, pair := range complete {
		var response string
		if pair.assistant != nil {
			response = pair.assistant.Text
		}
		if pair.failure != "" {
			response = strings.TrimSpace(response + "\n\n(turn failed: " + pair.failure + ")")
		}
		unfinished := pair.state == domain.TurnStateInterrupted || pair.state == domain.TurnStateFailed ||
			(pair.state == domain.TurnStateRecovered && pair.assistant == nil)
		out = append(out, domain.HandoffTurn{UserRequest: domain.WithoutSlackReply(pair.user.Text), AgentResponse: response, At: pair.user.CreatedAt, Harness: answeredBy(pair.user.Sequence), Unfinished: unfinished})
	}
	return out
}

// HandoffNote builds the note a provider receives when it takes over record's
// session. It reads AO's own stores and the workspace only: no provider is
// asked to summarise, and nothing is written.
func (s *Service) HandoffNote(ctx context.Context, record domain.SessionRecord, target domain.AgentHarness, switchID string) (string, error) {
	input, err := s.handoffNoteInput(ctx, record, target, switchID)
	if err != nil {
		return "", err
	}
	input.ChangedFiles = handoffChangedFiles(ctx, record.Metadata.WorkspacePath, record.Metadata.DiffBaseSHA)
	return domain.BuildHandoffNote(input), nil
}

// ForkHandoffNote builds the note a text-handoff fork's fresh agent starts
// with: source's conversation as AO recorded it, pointed at the fork's own
// worktree and artifact folder. terminalOutput is the end of source's
// terminal screen, for a terminal session. A non-zero upTo leaves out turns
// asked after it, so the note stops at the turn the fork copies.
func (s *Service) ForkHandoffNote(ctx context.Context, source domain.SessionRecord, target ports.ForkTarget, terminalOutput string, upTo time.Time) (string, error) {
	return s.forkHandoffNote(ctx, source, target, terminalOutput, upTo, nil)
}

func (s *Service) forkHandoffNote(ctx context.Context, source domain.SessionRecord, target ports.ForkTarget, terminalOutput string, upTo time.Time, forkTurn *domain.ConversationTurn) (string, error) {
	input, err := s.handoffNoteInputAtTurn(ctx, source, source.Harness, "", upTo, forkTurn)
	if err != nil {
		return "", err
	}
	if !upTo.IsZero() {
		kept := input.Turns[:0]
		for _, turn := range input.Turns {
			if !turn.At.After(upTo) {
				kept = append(kept, turn)
			}
		}
		input.Turns = kept
	}
	input.Fork = &domain.HandoffFork{SourceSessionID: source.ID, SourceTitle: sessionfork.Title(source)}
	// The fork's own name, worktree, and branch are in its standing
	// instructions; the original's would send it to the wrong place.
	input.SessionTitle, input.Branch = "", ""
	input.WorkspacePath = target.WorkspacePath
	if target.SessionID != "" {
		input.ArtifactDir = filepath.ToSlash(sessionartifacts.Dir(s.dataDir, target.SessionID))
	}
	input.TerminalOutput = terminalOutput
	// A source that was itself a text-copy fork keeps its conversation from
	// before it in its saved note, not in its own turns. A terminal source
	// may have no conversation at all.
	conversation, err := s.store.ConversationForSession(ctx, source.ID)
	switch {
	case errors.Is(err, domain.ErrNoConversation):
	case err != nil:
		return "", errors.Errorf("read conversation of %s: %w", source.ID, err)
	default:
		branchID := conversation.ActiveBranchID
		if forkTurn != nil {
			branchID = forkTurn.BranchID
		}
		branch, err := s.store.ConversationBranch(ctx, conversation.ID, branchID)
		if err != nil {
			return "", errors.Errorf("read conversation branch of %s: %w", source.ID, err)
		}
		input.Inherited = branch.HandoffNote
	}
	if forkTurn == nil {
		input.ChangedFiles = handoffChangedFiles(ctx, source.Metadata.WorkspacePath, source.Metadata.DiffBaseSHA)
	} else {
		input.Artifacts, input.HistoryFiles = nil, nil
	}
	return domain.BuildHandoffNote(input), nil
}

// MoveNote builds the note a session starts from after it moves to another
// machine. It leaves out what only exists on movedFrom, writes paths under the
// user's home folder with a placeholder, and keeps within maxBytes when the
// destination sets a smaller prompt limit.
//
// wipCommit is the commit the move made of the uncommitted work, or "" when
// there was none; the note names it, so the agent does not take it for its own.
func (s *Service) MoveNote(ctx context.Context, record domain.SessionRecord, movedFrom, wipCommit string, artifactsCopied bool, maxBytes int) (string, error) {
	input, err := s.handoffNoteInput(ctx, record, record.Harness, "")
	if err != nil {
		return "", err
	}
	input.ChangedFiles = handoffChangedFiles(ctx, record.Metadata.WorkspacePath, record.Metadata.DiffBaseSHA)
	if files, err := sessionartifacts.ListAll(ctx, input.ArtifactDir); err == nil {
		input.Artifacts = newestArtifacts(files)
	}
	input.MovedFrom, input.MovedWIP, input.MaxBytes = movedFrom, wipCommit != "", maxBytes
	input.MovedArtifactsCopied = artifactsCopied
	if wipCommit != "" {
		input.MovedWIPCommit, input.MovedWIPSHA = sessionmove.WIPCommitSubject, wipCommit
	}
	if home, err := os.UserHomeDir(); err == nil {
		input.HomeDir = home
	}
	return domain.BuildHandoffNote(input), nil
}

// handoffNoteInput is the note's input without the changed files, which need
// git and can run while the outgoing provider stops.
func (s *Service) handoffNoteInput(ctx context.Context, record domain.SessionRecord, target domain.AgentHarness, switchID string) (domain.HandoffNoteInput, error) {
	return s.handoffNoteInputAtTurn(ctx, record, target, switchID, time.Time{}, nil)
}

func (s *Service) handoffNoteInputAtTurn(ctx context.Context, record domain.SessionRecord, target domain.AgentHarness, switchID string, upTo time.Time, forkTurn *domain.ConversationTurn) (domain.HandoffNoteInput, error) {
	turns, reset, err := s.sessionTurns(ctx, record.ID, true, upTo, forkTurn)
	if err != nil {
		return domain.HandoffNoteInput{}, err
	}
	artifactDir, artifacts := s.handoffArtifacts(ctx, record)
	input := domain.HandoffNoteInput{
		SwitchID:      switchID,
		SourceHarness: record.Harness,
		TargetHarness: target,
		SessionTitle:  record.DisplayName,
		Project:       string(record.ProjectID),
		WorkspacePath: record.Metadata.WorkspacePath,
		Branch:        record.Metadata.Branch,
		At:            s.now(),
		OriginalTask:  record.Metadata.Prompt,
		ArtifactDir:   artifactDir,
		Artifacts:     artifacts,
		Turns:         turns,
		Terminal:      domain.NormalizeSessionMode(record.Mode) == domain.SessionModeTUI,
		HistoryFiles:  s.handoffHistoryFiles(record, turns),
	}
	if reset {
		input.SessionTitle = ""
		input.OriginalTask = ""
		input.HistoryFiles = nil
	}
	return input, nil
}

// handoffArtifacts returns the session's artifact directory and its files,
// most recently updated first. A directory that cannot be read lists none.
func (s *Service) handoffArtifacts(ctx context.Context, record domain.SessionRecord) (string, []domain.SessionArtifactFile) {
	dir := cmp.Or(record.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, record.ID))
	files, err := sessionartifacts.List(ctx, dir)
	if err != nil {
		s.log.Debug("list artifacts for handoff note", "session", record.ID, "error", err)
		return filepath.ToSlash(dir), nil
	}
	return filepath.ToSlash(dir), newestArtifacts(files)
}

func newestArtifacts(files []domain.SessionArtifactFile) []domain.SessionArtifactFile {
	sort.SliceStable(files, func(i, j int) bool { return files[i].UpdatedAt.After(files[j].UpdatedAt) })
	return files
}

// SessionHistory returns one page of a session's turns, newest first, with the
// total number AO holds. It backs `ao session history`, which lets the agent
// that took over read what the handoff note left out.
func (s *Service) SessionHistory(ctx context.Context, id domain.SessionID, offset, limit int) ([]domain.HandoffTurn, int, error) {
	if _, found, err := s.sessions.GetSession(ctx, id); err != nil {
		return nil, 0, err
	} else if !found {
		return nil, 0, ports.ErrSessionNotFound
	}
	turns, err := s.SessionTurns(ctx, id)
	if err != nil {
		return nil, 0, err
	}
	total := len(turns)
	page := make([]domain.HandoffTurn, 0, limit)
	for index := total - 1 - offset; index >= 0 && len(page) < limit; index-- {
		page = append(page, turns[index])
	}
	return page, total, nil
}

// handoffChangedFiles lists what the session changed in its workspace: tracked
// files that differ from the diff base, then untracked ones. It is the note's
// view of what is on disk, since tool calls are not carried. A workspace git
// cannot read yields no list; that must never block a switch.
func handoffChangedFiles(ctx context.Context, workspace, base string) []string {
	if strings.TrimSpace(workspace) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	seen := make(map[string]bool)
	var files []string
	for _, args := range [][]string{
		{"diff", "--name-only", "-z", cmp.Or(strings.TrimSpace(base), "HEAD")},
		{"ls-files", "-z", "-o", "--exclude-standard"},
	} {
		globalArgs := []string{"--no-pager", "--no-optional-locks", "-c", "core.hooksPath=" + os.DevNull, "-c", "core.fsmonitor=false", "-C", workspace}
		cmd := aoprocess.CommandContext(ctx, "git", append(globalArgs, args...)...)
		cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
		// A child git leaves holding the pipe open must not stretch the timeout.
		cmd.WaitDelay = time.Second
		out, err := cmd.Output()
		if err != nil {
			continue
		}
		for _, name := range bytes.Split(out, []byte{0}) {
			if file := string(name); file != "" && !seen[file] {
				seen[file] = true
				files = append(files, file)
			}
		}
	}
	return files
}
