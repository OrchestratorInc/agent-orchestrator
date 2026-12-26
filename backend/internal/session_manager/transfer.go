package sessionmanager

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/box"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/nativetransfer"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentruntime"
)

var (
	// ErrTransferUnsupported refuses a session this build cannot move.
	ErrTransferUnsupported = errors.New("session: this session cannot be moved")
	// ErrTransferAgentBusy refuses to move a session whose agent is mid-turn.
	ErrTransferAgentBusy = errors.New("the agent is in the middle of a turn; move the session when it finishes")
	// ErrTransferRepoMismatch refuses a project of a different repository.
	ErrTransferRepoMismatch = errors.New("session: the project here is a different repository")
	// ErrTransferOrchestratorExists refuses a second orchestrator for a project.
	ErrTransferOrchestratorExists = errors.New("session: this project already has an orchestrator here")
	// ErrTransferPreservedMismatch refuses uncommitted work captured on another head.
	ErrTransferPreservedMismatch = errors.New("session: the moved uncommitted work does not belong to the moved head")
	// ErrTransferArchive reports a missing or damaged conversation archive.
	ErrTransferArchive = errors.New("session: the moved work is missing or damaged")
	// ErrSessionMovedToHost refuses to run a session that continues on another computer.
	ErrSessionMovedToHost = errors.New("session: moved to another computer")
	// ErrSpawnTransfer is the spawn stage that applies moved state.
	ErrSpawnTransfer = errors.New("transfer")
	// ErrTransferPending refuses to run a session whose move did not finish.
	ErrTransferPending = errors.New("a move of this session to another computer did not finish")
	// ErrTransferDestinationConflict identifies a pending move to a different host or project.
	ErrTransferDestinationConflict = errors.Errorf("%w", ErrTransferPending)
	// ErrTransferNotPending refuses to finish a move that is no longer pending.
	ErrTransferNotPending = errors.New("this move was cancelled on the source computer, where the session still runs")
	// ErrTransferUnconfirmed reports a receive whose session may still run here.
	ErrTransferUnconfirmed = errors.New("the session may have started on that computer")
	// ErrTransferDefaultBranch refuses a session working on the default branch.
	ErrTransferDefaultBranch = errors.New("the session works on the project's default branch, which the project folder on that computer normally uses; switch the session to a new branch, then move it")
)

// transferStaleAfter is when an unfinished transfer's files are swept.
const transferStaleAfter = 7 * 24 * time.Hour

var (
	// sessionFilePattern admits every session ID, which starts with its project's ID, and no path.
	sessionFilePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	transferIDPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$`)
	commitSHAPattern   = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)
)

type sessionTransferStore interface {
	RecordPendingTransfer(ctx context.Context, id domain.SessionID, dest domain.SessionMovedTo, at time.Time) error
	CancelPendingTransfer(ctx context.Context, id domain.SessionID, transferID string) (bool, error)
	FinishPendingTransfer(ctx context.Context, id domain.SessionID, moved domain.SessionMovedTo, at time.Time) (bool, error)
	SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error)
}

func (m *Manager) transferDir(transferID string) (string, error) {
	if !transferIDPattern.MatchString(transferID) {
		return "", errors.Errorf("%w: invalid transfer id", ErrTransferUnsupported)
	}
	return filepath.Join(m.dataDir, "transfers", transferID), nil
}

func (m *Manager) transferStore() (sessionTransferStore, error) {
	store, ok := m.store.(sessionTransferStore)
	if !ok {
		return nil, errors.Errorf("%w: store cannot record transfers", ErrTransferUnsupported)
	}
	return store, nil
}

// lockTransfer waits for other work on the same session's move, or on the same
// received transfer, to end.
func (m *Manager) lockTransfer(ctx context.Context, key string) (unlock func(), err error) {
	done := make(chan struct{})
	for {
		other, busy := m.transferLocks.LoadOrStore(key, done)
		if !busy {
			return func() { m.transferLocks.Delete(key); close(done) }, nil
		}
		otherDone, _ := other.(chan struct{})
		select {
		case <-otherDone:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func preservedTransferRef(transferID string) string { return "refs/ao/preserved/" + transferID }

// readTransferPayload returns a prepared transfer of session id.
func (m *Manager) readTransferPayload(id domain.SessionID, transferID string) (domain.SessionTransfer, bool, error) {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return domain.SessionTransfer{}, false, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "payload.json"))
	if errors.Is(err, os.ErrNotExist) {
		return domain.SessionTransfer{}, false, nil
	}
	if err != nil {
		return domain.SessionTransfer{}, false, err
	}
	var t domain.SessionTransfer
	if err := json.Unmarshal(data, &t); err != nil {
		return domain.SessionTransfer{}, false, err
	}
	if t.Source.SessionID != id {
		return domain.SessionTransfer{}, false, errors.Errorf("%w: transfer %s belongs to another session", ErrTransferUnsupported, transferID)
	}
	return t, true, nil
}

// PrepareTransfer marks the session as being moved to dest, so it cannot run
// here until CommitTransfer or CancelTransfer, then stops its agent and puts
// what the destination needs into one file in the data dir: a git bundle of
// the work origin may not have, and the agent's conversation when it fits. A failure removes the
// mark. Calling it again with the same transfer id, or for an unfinished move
// to the same project, returns the earlier result. A mid-turn agent is refused
// unless stopTurn is set, which ends the turn.
func (m *Manager) PrepareTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination, stopTurn bool) (_ domain.SessionTransfer, err error) {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	store, err := m.transferStore()
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	unlock, err := m.lockTransfer(ctx, "session "+string(id))
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	defer unlock()
	retrying := false
	if state, ok, err := m.transferState(ctx, id); err != nil {
		return domain.SessionTransfer{}, err
	} else if ok && state.Pending() {
		if state.HostID != dest.HostID || state.ProjectID != dest.ProjectID {
			return domain.SessionTransfer{}, errors.Errorf("%w: finish the move to %s first", ErrTransferDestinationConflict, state.Label)
		}
		if t, ok, err := m.readTransferPayload(id, state.TransferID); err != nil || ok {
			return t, err
		}
		// An expired upload can already have a live session under the original ID.
		retrying, transferID = true, state.TransferID
		dir, err = m.transferDir(transferID)
		if err != nil {
			return domain.SessionTransfer{}, err
		}
	} else if _, exists, err := m.readTransferPayload(id, transferID); err != nil || exists {
		if err != nil {
			return domain.SessionTransfer{}, err
		}
		return domain.SessionTransfer{}, ErrTransferNotPending
	}
	m.sweepTransfers()
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	if err := transferable(rec, project); err != nil {
		return domain.SessionTransfer{}, err
	}
	if _, moved, err := m.sessionMovedTo(ctx, id); err != nil {
		return domain.SessionTransfer{}, err
	} else if moved {
		return domain.SessionTransfer{}, ErrSessionMovedToHost
	}
	git, ok := m.workspace.(ports.WorkspaceTransfer)
	if !ok {
		return domain.SessionTransfer{}, errors.Errorf("%w: workspace adapter cannot transfer", ErrTransferUnsupported)
	}
	branch, err := git.CheckTransfer(ctx, workspaceInfo(rec))
	if err != nil {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: %w", id, err)
	}
	renames, err := m.store.ListRepositoryRenames(ctx)
	if err != nil {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: repository renames: %w", id, err)
	}
	if rec.Kind != domain.KindOrchestrator && m.isDefaultBranch(ctx, project, branch) {
		return domain.SessionTransfer{}, ErrTransferDefaultBranch
	}
	if !stopTurn {
		if busy, err := m.midTurnForMove(ctx, rec); err != nil {
			return domain.SessionTransfer{}, err
		} else if busy {
			return domain.SessionTransfer{}, ErrTransferAgentBusy
		}
	}
	if err := store.RecordPendingTransfer(ctx, id, domain.SessionMovedTo{TransferID: transferID, HostID: dest.HostID, Label: dest.Label, ProjectID: dest.ProjectID}, m.clock()); err != nil {
		return domain.SessionTransfer{}, err
	}
	reopen := func() {}
	stopped := false
	defer func() {
		if err == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
		defer cancel()
		if !stopped {
			defer m.returnMovedQueue(id)
			defer reopen()
		}
		if retrying {
			err = errors.Join(ErrTransferUnconfirmed, err)
			return
		}
		m.removeSourceTransfer(transferID)
		if _, cancelErr := store.CancelPendingTransfer(ctx, id, transferID); cancelErr != nil {
			m.logger.Warn("transfer: could not release the session", "sessionID", id, "error", cancelErr)
			err = errors.Errorf("%w: %v", ErrTransferPending, err)
		}
	}()
	hold, err := m.holdChatForMove(ctx, rec, transferID, stopTurn)
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	reopen = hold
	if _, err := m.exitAgent(ctx, id, stopTurn, true); err != nil && !errors.Is(err, ErrAgentExited) {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: stop agent: %w", id, err)
	}
	stopped = true
	queue, err := m.readMovedQueue(id)
	if err != nil {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: queued messages: %w", id, err)
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return domain.SessionTransfer{}, err
	}
	var head string
	var uncommitted, bundled bool
	err = func() error {
		// A new session's branch is renamed under this gate once its title is
		// generated; read the branch and bundle it without a rename in between.
		defer m.acquireWorkspaceGate(rec.ProjectID)()
		if rec, err = m.getRecord(ctx, id); err != nil {
			return err
		}
		// An orchestrator starts on the destination's own orchestrator branch;
		// work in its folder stays here.
		if rec.Kind == domain.KindOrchestrator {
			head, err = git.RevParse(ctx, project.Path, "refs/heads/"+rec.Metadata.Branch)
			return err
		}
		ws := workspaceInfo(rec)
		if branch, err = git.CheckTransfer(ctx, ws); err != nil {
			return errors.Errorf("transfer %s: %w", id, err)
		}
		if m.isDefaultBranch(ctx, project, branch) {
			return ErrTransferDefaultBranch
		}
		ws.Branch = branch
		localRef, err := m.workspace.StashUncommitted(ctx, ws)
		if err != nil {
			return errors.Errorf("transfer %s: capture uncommitted work: %w", id, err)
		}
		if head, uncommitted, bundled, err = git.BundleTransfer(ctx, ws, localRef, preservedTransferRef(transferID), filepath.Join(dir, transferBundleName)); err != nil {
			return errors.Errorf("transfer %s: bundle: %w", id, err)
		}
		return nil
	}()
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	native, err := m.exportTransferConversation(ctx, rec, project, filepath.Join(dir, transferConversationName))
	if err != nil {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: export conversation: %w", id, err)
	}
	archive, withConversation, err := packTransfer(dir)
	if err != nil {
		return domain.SessionTransfer{}, errors.Errorf("transfer %s: %w", id, err)
	}
	if native != nil && !withConversation {
		m.logger.Warn("transfer: the conversation does not fit; the destination starts from the handoff note", "sessionID", id)
		native = nil
	}
	remoteRef := ""
	if uncommitted {
		remoteRef = preservedTransferRef(transferID)
	}
	// An orchestrator names no branch, so a destination that receives only
	// workers refuses it as incomplete.
	if rec.Kind == domain.KindOrchestrator {
		branch = ""
	}
	repoKey := domain.TransferRepoKey(project.RepoOriginURL)
	t := domain.SessionTransfer{
		TransferID:       transferID,
		Source:           domain.SessionTransferSource{SessionID: id},
		RepoKey:          repoKey,
		CurrentRepoKey:   domain.CurrentRepoKey(repoKey, renames),
		Branch:           branch,
		HeadSHA:          head,
		PreservedRef:     remoteRef,
		Archive:          archive,
		Bundle:           bundled,
		Native:           native,
		Mode:             rec.Mode,
		Harness:          rec.Harness,
		Kind:             rec.Kind,
		Model:            rec.Metadata.Model,
		Effort:           rec.Metadata.Effort,
		EffortPinned:     true,
		Permissions:      rec.Metadata.Permissions,
		DisplayName:      rec.DisplayName,
		IssueID:          rec.IssueID,
		RequestedOutput:  rec.RequestedOutput,
		BrowserTemporary: rec.BrowserTemporary,
	}
	t.QueuedMessages, t.OtherAgentMessages = queue.splitSendable()
	if err := writeFileAtomic(filepath.Join(dir, "payload.json"), t); err != nil {
		return domain.SessionTransfer{}, err
	}
	return t, nil
}

// CancelTransfer forgets an unfinished move so the session can run here again,
// and removes what the move left behind. The agent stays stopped.
func (m *Manager) CancelTransfer(ctx context.Context, id domain.SessionID, transferID string) error {
	if _, err := m.transferDir(transferID); err != nil {
		return err
	}
	store, err := m.transferStore()
	if err != nil {
		return err
	}
	unlock, err := m.lockTransfer(ctx, "session "+string(id))
	if err != nil {
		return err
	}
	defer m.returnMovedQueue(id)
	defer unlock()
	if _, err := store.CancelPendingTransfer(ctx, id, transferID); err != nil {
		return err
	}
	m.removeSourceTransfer(transferID)
	return nil
}

// removeSourceTransfer deletes a transfer's files. A failure is logged: the
// move itself is already settled.
func (m *Manager) removeSourceTransfer(transferID string) {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		m.logger.Warn("transfer: could not remove transfer files", "transferID", transferID, "error", err)
	}
}

// sweepTransfers removes transfer files left by moves that never finished.
// ponytail: runs on the next prepare or receive; add a daemon-start sweep if they pile up.
func (m *Manager) sweepTransfers() {
	root := filepath.Join(m.dataDir, "transfers")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, e := range entries {
		info, err := e.Info()
		if err != nil || !e.IsDir() {
			continue
		}
		// Uploads for a receive are redone on every attempt, so they go stale sooner.
		staleAfter := transferStaleAfter
		if _, err := os.Stat(filepath.Join(root, e.Name(), "payload.json")); errors.Is(err, os.ErrNotExist) {
			staleAfter = time.Hour
		}
		if _, err := os.Stat(filepath.Join(root, e.Name(), "cleanup.json")); !errors.Is(err, os.ErrNotExist) {
			continue
		}
		if m.clock().Sub(info.ModTime()) >= staleAfter {
			_ = os.RemoveAll(filepath.Join(root, e.Name()))
		}
	}
}

func (m *Manager) isDefaultBranch(ctx context.Context, project domain.ProjectRecord, branch string) bool {
	refresher, ok := m.workspace.(ports.WorkspaceDefaultBranchRefresher)
	if !ok {
		return false
	}
	def, err := refresher.ResolveDefaultBranch(ctx, project.Path, project.Config.WorktreeBaseBranch())
	return err == nil && def.Branch != "" && def.Branch == branch
}

func transferable(rec domain.SessionRecord, project domain.ProjectRecord) error {
	switch {
	case rec.IsTerminated:
		return errors.Errorf("%w: it has ended", ErrTransferUnsupported)
	case rec.Kind != domain.KindWorker && rec.Kind != domain.KindOrchestrator:
		return errors.Errorf("%w: only workers and orchestrators can move", ErrTransferUnsupported)
	case project.Kind.WithDefault() == domain.ProjectKindWorkspace:
		return errors.Errorf("%w: it is in a workspace of several repositories, and work in the others would stay behind", ErrTransferUnsupported)
	case rec.ProjectID == "" || project.Kind.WithDefault() != domain.ProjectKindSingleRepo:
		return errors.Errorf("%w: only single-repository projects can move", ErrTransferUnsupported)
	case box.Root(rec.Metadata.WorkspacePath) != "":
		return errors.Errorf("%w: a session walled off from this computer's files cannot move", ErrTransferUnsupported)
	case rec.Metadata.Branch == "" || rec.Metadata.WorkspacePath == "":
		return errors.Errorf("%w: the session has no worktree branch", ErrTransferUnsupported)
	}
	return nil
}

// exportTransferConversation writes the agent's own conversation to archive
// and describes it. Claude Code's, Codex's, OpenCode 2's and Cursor's can
// move; another agent, or one that never wrote a conversation, exports none
// and starts from the handoff note.
func (m *Manager) exportTransferConversation(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, archive string) (*domain.SessionTransferNative, error) {
	var write func(io.Writer) (domain.SessionTransferNative, error)
	switch rec.Harness {
	case domain.HarnessClaudeCode:
		opts, err := m.claudeConversation(ctx, rec, project)
		if err != nil {
			m.logger.Warn("transfer: no conversation to move; the destination starts from the handoff note", "sessionID", rec.ID, "error", err)
			return nil, nil
		}
		write = func(w io.Writer) (domain.SessionTransferNative, error) {
			manifest, err := nativetransfer.ExportClaude(ctx, w, opts)
			if err == nil {
				err = recordExportedTranscript(archive, manifest)
			}
			return domain.SessionTransferNative{NativeID: manifest.NativeID, SourceCwd: manifest.SourceCwd, CLIVersion: manifest.CLIVersion}, err
		}
	case domain.HarnessCodex, domain.HarnessOpenCodeV2, domain.HarnessCursor:
		// The file a move to Orchestrator Cloud carries; receive places it the same way.
		write = func(w io.Writer) (domain.SessionTransferNative, error) {
			id, err := m.WriteCloudTranscript(ctx, rec, project, w, MaxTransferArchiveBytes)
			return domain.SessionTransferNative{NativeID: id, SourceCwd: rec.Metadata.WorkspacePath}, err
		}
	default:
		return nil, nil
	}
	tmp := archive + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	native, exportErr := write(f)
	if err := f.Close(); exportErr == nil {
		exportErr = err
	}
	if exportErr != nil {
		_ = os.Remove(tmp)
		m.logger.Warn("transfer: no conversation to move; the destination starts from the handoff note", "sessionID", rec.ID, "error", exportErr)
		return nil, nil
	}
	if err := os.Rename(tmp, archive); err != nil {
		return nil, err
	}
	return &native, nil
}

// claudeConversation says where this computer keeps a Claude Code session's conversation.
func (m *Manager) claudeConversation(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) (nativetransfer.ClaudeExportOptions, error) {
	configDir, err := m.nativeConfigDir(ctx, rec.Harness, m.runtimeEnv(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env))
	if err != nil {
		return nativetransfer.ClaudeExportOptions{}, err
	}
	nativeID := rec.Metadata.AgentSessionID
	if nativeID == "" {
		nativeID = rec.Metadata.ProviderConversationID
	}
	if nativeID == "" {
		nativeID = agentruntime.ClaudeSessionID(string(rec.ID))
	}
	return nativetransfer.ClaudeExportOptions{ConfigDir: configDir, NativeID: nativeID, Cwd: rec.Metadata.WorkspacePath}, nil
}

type exportedTranscript struct {
	Path     string
	Size     int64
	Modified time.Time
}

func recordExportedTranscript(archive string, manifest nativetransfer.Manifest) error {
	path := filepath.Join(manifest.SourceProjectDir, manifest.NativeID+".jsonl")
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(filepath.Dir(archive), "transcript.json"), exportedTranscript{Path: path, Size: info.Size(), Modified: info.ModTime()})
}

func removeMovedConversation(dir string) error {
	data, err := os.ReadFile(filepath.Join(dir, "transcript.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var saved exportedTranscript
	if err := json.Unmarshal(data, &saved); err != nil {
		return err
	}
	info, err := os.Lstat(saved.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !strings.HasSuffix(saved.Path, ".jsonl") || info.Size() != saved.Size || !info.ModTime().Equal(saved.Modified) {
		return errors.New("the exported transcript changed")
	}
	if err := os.RemoveAll(strings.TrimSuffix(saved.Path, ".jsonl")); err != nil {
		return err
	}
	return os.Remove(saved.Path)
}

type receiveReceipt struct {
	Prompt     string
	ChatPrompt string `json:",omitempty"`
	SessionID  domain.SessionID
	Resumed    bool
	Completed  map[string]string
}

// ReceiveEffect records a warning or success so a retry skips completed work.
type ReceiveEffect struct {
	Key   string
	Apply func(allowTakeover bool) string
}

func (m *Manager) receiptPath(transferID string) string {
	return filepath.Join(m.dataDir, "transfer-receipts", transferID+".json")
}

// ConfirmReceive records launch and each follow-up separately under the receive lock.
func (m *Manager) ConfirmReceive(ctx context.Context, t domain.SessionTransfer, rec domain.SessionRecord, effects []ReceiveEffect) (bool, []string, error) {
	if t.Native == nil && len(effects) == 0 && len(t.QueuedMessages) == 0 {
		return false, nil, nil
	}
	unlock, err := m.lockTransfer(ctx, "receive "+t.TransferID)
	if err != nil {
		return false, nil, err
	}
	defer unlock()
	path := m.receiptPath(t.TransferID)
	data, err := os.ReadFile(path)
	if err != nil {
		return false, nil, err
	}
	var receipt receiveReceipt
	if err := json.Unmarshal(data, &receipt); err != nil {
		return false, nil, err
	}
	first := receipt.SessionID == ""
	if first {
		resumed := t.Native != nil && t.Native.NativeID != "" && rec.Metadata.AgentSessionID == t.Native.NativeID
		if resumed && rec.Harness == domain.HarnessClaudeCode && (receipt.Prompt == "" || !m.confirmClaudeResume(ctx, rec, receipt.Prompt)) {
			return false, nil, ErrTransferUnconfirmed
		}
		receipt.SessionID, receipt.Resumed, receipt.Prompt = rec.ID, resumed, ""
		if !resumed {
			receipt.ChatPrompt = ""
		}
		if err := writeFileAtomic(path, receipt); err != nil {
			return false, nil, err
		}
	} else if receipt.SessionID != rec.ID {
		return false, nil, ErrTransferUnconfirmed
	}
	if receipt.Completed == nil {
		receipt.Completed = make(map[string]string)
	}
	var warnings []string
	for _, effect := range effects {
		warning, done := receipt.Completed[effect.Key]
		if !done {
			if err := ctx.Err(); err != nil {
				return false, nil, err
			}
			// A previous attempt may have claimed the PR before its receipt was saved.
			warning = effect.Apply(first)
			if warning != "" && ctx.Err() != nil {
				return false, nil, ctx.Err()
			}
			receipt.Completed[effect.Key] = warning
			if err := writeFileAtomic(path, receipt); err != nil {
				return false, nil, err
			}
		}
		if warning != "" {
			warnings = append(warnings, warning)
		}
	}
	if receipt.ChatPrompt != "" {
		if err := m.SendWithClientMessageID(ctx, rec.ID, receipt.ChatPrompt, "transfer:"+t.TransferID); err != nil {
			if ctx.Err() != nil {
				return false, nil, ctx.Err()
			}
			warnings = append(warnings, fmt.Sprintf("Could not deliver the move note: %v", err))
		} else {
			receipt.ChatPrompt = ""
			if err := writeFileAtomic(path, receipt); err != nil {
				return false, nil, err
			}
		}
	}
	for i, message := range t.QueuedMessages {
		key := fmt.Sprintf("queued:%d", i)
		warning, done := receipt.Completed[key]
		if !done {
			current, err := m.getRecord(ctx, rec.ID)
			if err != nil {
				return false, nil, err
			}
			terminal := domain.NormalizeSessionMode(current.Mode) != domain.SessionModeChat
			sendKey := fmt.Sprintf("transfer:%s:%s", t.TransferID, key)
			// The chat may have taken it before the session became a terminal.
			if chat, ok := m.chat.(ChatMover); ok && terminal {
				taken, err := chat.HasChatMessage(ctx, rec.ID, sendKey)
				if err != nil {
					return false, nil, err
				}
				if taken {
					receipt.Completed[key] = ""
					continue
				}
			}
			// A terminal cannot tell a repeated message apart, so an unsure send is reported, not repeated.
			if terminal {
				receipt.Completed[key] = fmt.Sprintf("Check that the queued message %q arrived; the move was interrupted while sending it.", message.Text)
				if err := writeFileAtomic(path, receipt); err != nil {
					return false, nil, err
				}
			}
			if err := m.send(ctx, rec.ID, message.Text, sendKey, movedMessageOptions(message)); err != nil {
				if ctx.Err() != nil {
					return false, nil, ctx.Err()
				}
				warning = fmt.Sprintf("Could not deliver the queued message %q: %v", message.Text, err)
			}
			receipt.Completed[key] = warning
			if err := writeFileAtomic(path, receipt); err != nil {
				return false, nil, err
			}
		}
		if warning != "" {
			warnings = append(warnings, warning)
		}
	}
	return receipt.Resumed, warnings, nil
}

func (m *Manager) confirmClaudeResume(ctx context.Context, rec domain.SessionRecord, prompt string) bool {
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil {
		return false
	}
	opts, err := m.claudeConversation(ctx, rec, project)
	if err != nil || !filepath.IsLocal(opts.NativeID) || filepath.Base(opts.NativeID) != opts.NativeID {
		return false
	}
	name, err := nativetransfer.ClaudeProjectDirName(opts.Cwd)
	if err != nil {
		return false
	}
	path := filepath.Join(opts.ConfigDir, "projects", name, opts.NativeID+".jsonl")
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	var checked int64
	for {
		if info, err := os.Stat(path); err == nil && info.Size() != checked {
			checked = info.Size()
			if hasTransferPrompt(path, opts.NativeID, prompt, rec.CreatedAt) {
				return true
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
	}
}

func hasTransferPrompt(path, nativeID, prompt string, since time.Time) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	scan := bufio.NewScanner(f)
	scan.Buffer(nil, int(MaxTransferArchiveBytes))
	for scan.Scan() {
		var event struct {
			Type      string
			SessionID string
			Timestamp time.Time
			Message   struct{ Content string }
		}
		if json.Unmarshal(scan.Bytes(), &event) == nil && event.Type == "user" && event.SessionID == nativeID && !event.Timestamp.Before(since) && strings.Contains(event.Message.Content, prompt) {
			return true
		}
	}
	return false
}

// archiveMovedWorktree removes a worktree Kill kept for its uncommitted work.
// That work moved too; here it stays only in git, at the session's preserved ref.
func (m *Manager) archiveMovedWorktree(ctx context.Context, rec domain.SessionRecord, departure string) error {
	release, err := m.beginShellTerminalTeardown(ctx, rec.ID)
	if err != nil {
		return err
	}
	if release != nil {
		defer release()
	}
	ws := workspaceInfo(rec)
	if _, err := os.Stat(ws.Path); err == nil {
		if _, err := m.workspace.StashUncommitted(ctx, ws); err != nil {
			return err
		}
		if err := m.workspace.ForceDestroy(ctx, ws); err != nil {
			return err
		}
		m.cleanupAgentWorkspace(ctx, rec, ws.Path)
		m.recordSettledWorkspaceCleanup(ctx, rec, domain.DispositionRemoved)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return m.releaseTransferBranch(ctx, rec, departure)
}

// TransferArchivePath is the file session id's prepared transfer carries.
func (m *Manager) TransferArchivePath(id domain.SessionID, transferID string) (string, error) {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return "", err
	}
	if _, ok, err := m.readTransferPayload(id, transferID); err != nil || !ok {
		return "", errors.Errorf("%w: no prepared transfer %s for session %s", ErrTransferArchive, transferID, id)
	}
	path := filepath.Join(dir, transferArchiveName)
	if _, err := os.Stat(path); err != nil {
		return "", errors.Errorf("%w: %w", ErrTransferArchive, err)
	}
	return path, nil
}

// StoreTransferArchive keeps the file uploaded for a transfer, replacing an
// earlier upload.
func (m *Manager) StoreTransferArchive(transferID string, r io.Reader) error {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		return err
	}
	n, err := io.Copy(tmp, io.LimitReader(r, MaxTransferArchiveBytes+1))
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil && n > MaxTransferArchiveBytes {
		err = errors.Errorf("%w: larger than %d bytes", ErrTransferArchive, MaxTransferArchiveBytes)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, transferArchiveName))
}

// openTransferArchive checks the uploaded file against the transfer and
// unpacks it.
func (m *Manager) openTransferArchive(transferID string, archive domain.SessionTransferArchive) error {
	dir, err := m.transferDir(transferID)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, transferArchiveName)
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("%w: the work and conversation were not uploaded", ErrTransferArchive)
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	size, sum, err := transferDigest(f)
	if err != nil {
		return err
	}
	if size != archive.Size || sum != archive.SHA256 {
		return errors.Errorf("%w: size or checksum does not match", ErrTransferArchive)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	return unpackTransfer(f, dir)
}

func (m *Manager) stopReceivedChat(ctx context.Context, id domain.SessionID) error {
	if m.chat == nil {
		return ErrTransferUnconfirmed
	}
	if err := m.chat.StopChat(ctx, id); err != nil {
		return errors.Join(ErrTransferUnconfirmed, err)
	}
	if m.chat.HasLiveChatController(id) {
		return ErrTransferUnconfirmed
	}
	return nil
}

// CancelReceive serializes the refusal with receive, including retries after a restart.
func (m *Manager) CancelReceive(ctx context.Context, transferID string) error {
	if _, err := m.transferDir(transferID); err != nil {
		return err
	}
	unlock, err := m.lockTransfer(ctx, "receive "+transferID)
	if err != nil {
		return err
	}
	defer unlock()
	requestID := "transfer-" + transferID
	for attempt := 2; ; attempt++ {
		rec, found, err := m.store.GetSessionByClientRequestID(ctx, requestID)
		if err != nil {
			return errors.Join(ErrTransferUnconfirmed, err)
		}
		if !found {
			break
		}
		if !rec.IsTerminated {
			return ErrTransferUnconfirmed
		}
		if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
			if err := m.stopReceivedChat(ctx, rec.ID); err != nil {
				return err
			}
		}
		if rec.ClientRequestCommitted && rec.Metadata.RuntimeHandleID != "" {
			alive, err := m.runtime.IsAlive(ctx, runtimeHandle(rec.Metadata))
			if err != nil || alive {
				return errors.Join(ErrTransferUnconfirmed, err)
			}
		}
		requestID = fmt.Sprintf("transfer-%s-%d", transferID, attempt)
	}
	dir := filepath.Join(m.dataDir, "cancelled-receives")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, transferID), nil, 0o600)
}

// ReceiveTransfer starts one destination session and replays its receipt on retry.
func (m *Manager) ReceiveTransfer(ctx context.Context, projectID domain.ProjectID, t domain.SessionTransfer, prompt string) (rec domain.SessionRecord, err error) {
	dir, err := m.transferDir(t.TransferID)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	unlock, err := m.lockTransfer(ctx, "receive "+t.TransferID)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	defer unlock()
	if _, err := os.Stat(filepath.Join(m.dataDir, "cancelled-receives", t.TransferID)); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return domain.SessionRecord{}, errors.Join(ErrTransferUnconfirmed, err)
		}
		return domain.SessionRecord{}, errors.Errorf("%w: the move was cancelled", ErrTransferUnsupported)
	}
	defer func() {
		// A cut off receive is retried with the same upload.
		if err != nil && ctx.Err() == nil && !errors.Is(err, ErrTransferUnconfirmed) {
			_ = os.RemoveAll(dir)
		}
	}()
	if !commitSHAPattern.MatchString(t.HeadSHA) {
		return domain.SessionRecord{}, errors.Errorf("%w: invalid head %q", ErrTransferUnsupported, t.HeadSHA)
	}
	if ref, ok := strings.CutPrefix(t.PreservedRef, "refs/ao/preserved/"); t.PreservedRef != "" && (!ok || !transferIDPattern.MatchString(ref)) {
		return domain.SessionRecord{}, errors.Errorf("%w: invalid preserved ref %q", ErrTransferUnsupported, t.PreservedRef)
	}
	existing, clientRequestID, err := m.receivedSession(ctx, t)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if existing.ID != "" {
		_ = os.RemoveAll(dir)
		return existing, nil
	}
	m.sweepTransfers()
	project, err := m.loadProject(ctx, projectID)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if project.ID == "" {
		return domain.SessionRecord{}, errors.Errorf("%w: the project no longer exists on that computer", ErrTransferUnsupported)
	}
	renames, _ := m.store.ListRepositoryRenames(ctx)
	keys := []string{t.RepoKey, t.CurrentRepoKey, domain.CurrentRepoKey(t.RepoKey, renames)}
	repoPath, repoName := project.Path, ""
	switch project.Kind.WithDefault() {
	case domain.ProjectKindSingleRepo:
		key := domain.TransferRepoKey(project.RepoOriginURL)
		if !domain.RepoKeysMatch([]string{key, domain.CurrentRepoKey(key, renames)}, keys) {
			return domain.SessionRecord{}, ErrTransferRepoMismatch
		}
	case domain.ProjectKindWorkspace:
		if t.Kind == domain.KindOrchestrator {
			return domain.SessionRecord{}, errors.Errorf("%w: a workspace of several repositories cannot take another project's orchestrator", ErrTransferUnsupported)
		}
		var folder string
		if repoName, repoPath, folder, err = m.workspaceRepoFor(ctx, project, renames, keys); err != nil {
			return domain.SessionRecord{}, err
		}
		if folder != "" {
			note := fmt.Sprintf("This computer keeps the repository in a workspace with other repositories. The moved work is in the folder %s, and commands start one level above it: run `cd %s` first.\n\n", folder, folder)
			prompt, t.HandoffNote = note+prompt, note+t.HandoffNote
		}
	default:
		return domain.SessionRecord{}, errors.Errorf("%w: the project there has no repository", ErrTransferUnsupported)
	}
	if t.Archive == nil && (t.Bundle || t.Native != nil) {
		return domain.SessionRecord{}, errors.Errorf("%w: the transfer names no file", ErrTransferArchive)
	}
	bundle, conversation := "", ""
	if t.Archive != nil {
		if err := m.openTransferArchive(t.TransferID, *t.Archive); err != nil {
			return domain.SessionRecord{}, err
		}
		if t.Bundle {
			bundle = filepath.Join(dir, transferBundleName)
		}
		if t.Native != nil {
			conversation = filepath.Join(dir, transferConversationName)
		}
	}
	git, ok := m.workspace.(ports.WorkspaceTransfer)
	if !ok {
		return domain.SessionRecord{}, errors.Errorf("%w: workspace adapter cannot transfer", ErrTransferUnsupported)
	}
	releaseBranch, err := m.lockTransfer(ctx, "branch "+repoPath+"\x00"+t.Branch)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	defer releaseBranch()
	expectedHead := t.HeadSHA
	kind := domain.KindWorker
	if t.Kind == domain.KindOrchestrator {
		if t.Bundle || t.PreservedRef != "" {
			return domain.SessionRecord{}, errors.Errorf("%w: an orchestrator carries no git work", ErrTransferUnsupported)
		}
		if _, live, err := m.activeOrchestratorSessionID(ctx, projectID); err != nil {
			return domain.SessionRecord{}, err
		} else if live {
			return domain.SessionRecord{}, ErrTransferOrchestratorExists
		}
		kind = domain.KindOrchestrator
		expectedHead = ""
	} else {
		if repoName != "" {
			existed, probeErr := git.RefExists(ctx, repoPath, "refs/heads/"+t.Branch)
			if probeErr != nil {
				return domain.SessionRecord{}, probeErr
			}
			fetched := ports.WorkspaceInfo{RepoPath: repoPath, Branch: t.Branch, BaseSHA: t.HeadSHA, ProjectID: projectID}
			defer func() {
				if err != nil && !errors.Is(err, ErrTransferUnconfirmed) {
					m.dropReceivedRefs(ctx, git, fetched, t.PreservedRef, !existed)
				}
			}()
		}
		if err := git.FetchTransfer(ctx, repoPath, t.Branch, t.HeadSHA, bundle, t.PreservedRef); err != nil {
			return domain.SessionRecord{}, err
		}
		if err := git.AlignTransferBranch(ctx, repoPath, t.Branch, t.HeadSHA); err != nil {
			return domain.SessionRecord{}, err
		}
		if t.PreservedRef != "" {
			parent, err := git.RevParse(ctx, repoPath, t.PreservedRef+"^")
			if err != nil || parent != t.HeadSHA {
				return domain.SessionRecord{}, ErrTransferPreservedMismatch
			}
		}
	}
	if t.Native != nil || len(t.PullRequests) > 0 || len(t.QueuedMessages) > 0 {
		path := m.receiptPath(t.TransferID)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return domain.SessionRecord{}, err
		}
		receipt := receiveReceipt{Prompt: prompt}
		if t.Native != nil && t.Harness == domain.HarnessCodex && t.Mode == domain.SessionModeChat {
			// A launch prompt becomes a checkpoint before Codex can include it in Chat history.
			receipt = receiveReceipt{ChatPrompt: prompt}
			prompt = ""
		}
		if err := writeFileAtomic(path, receipt); err != nil {
			return domain.SessionRecord{}, err
		}
	}
	rec, _, _, err = m.Spawn(ctx, ports.SpawnConfig{
		ProjectID: projectID,
		IssueID:   t.IssueID,
		Kind:      kind,
		Harness:   t.Harness,
		Branch:    t.Branch,
		// Spawn resumes a moved conversation in the terminal; without one the
		// agent starts from the handoff note in the mode it had.
		RequestedMode:     t.Mode,
		Prompt:            prompt,
		DisplayName:       t.DisplayName,
		KeepDisplayName:   t.DisplayName != "",
		RequestedOutput:   t.RequestedOutput,
		BrowserTemporary:  t.BrowserTemporary,
		AgentConfig:       ports.AgentConfig{Model: t.Model, Effort: t.Effort, Permissions: t.Permissions},
		EffortOverride:    t.EffortPinned || t.Effort != "",
		ClientRequestID:   clientRequestID,
		ClientRequestHash: transferRequestHash(t),
		Transfer: &ports.SpawnTransfer{
			ExpectedHead:  expectedHead,
			RepoName:      repoName,
			PreservedRef:  t.PreservedRef,
			NativeArchive: conversation,
			// The note writes paths under the home folder with a placeholder.
			FallbackPrompt: nativetransfer.FillCloudHomeText(t.HandoffNote),
		},
	})
	if err != nil {
		// Nothing may run here once this fails: the source resumes the session.
		started, _, lookupErr := m.receivedSession(context.WithoutCancel(ctx), t)
		if lookupErr != nil {
			return domain.SessionRecord{}, errors.Errorf("%w: %w", lookupErr, err)
		}
		if started.ID == "" {
			return domain.SessionRecord{}, err
		}
		rec = started
	}
	_ = os.RemoveAll(dir)
	m.tellOrchestratorAboutArrival(ctx, rec, t)
	return rec, nil
}

// receivedSession is the session an earlier receive of t started, or the
// request id for starting it. Attempts that did not finish are ended.
func (m *Manager) receivedSession(ctx context.Context, t domain.SessionTransfer) (domain.SessionRecord, string, error) {
	requestID := "transfer-" + t.TransferID
	for attempt := 2; ; attempt++ {
		rec, found, err := m.store.GetSessionByClientRequestID(ctx, requestID)
		if err != nil {
			return domain.SessionRecord{}, "", errors.Errorf("%w: %w", ErrTransferUnconfirmed, err)
		}
		if !found {
			return domain.SessionRecord{}, requestID, nil
		}
		replay, err := replayClientRequest(rec, transferRequestHash(t))
		if err == nil && replay.IsTerminated {
			return domain.SessionRecord{}, "", errors.Errorf("%w: destination session %s has ended", ErrTransferUnconfirmed, replay.ID)
		}
		if errors.Is(err, ErrClientRequestConflict) {
			return domain.SessionRecord{}, "", errors.Join(ErrTransferUnconfirmed, err)
		}
		if !errors.Is(err, ErrClientRequestIncomplete) {
			return replay, requestID, err
		}
		rows, inWorkspace, err := m.workspaceProjectRows(ctx, rec)
		if err != nil {
			return domain.SessionRecord{}, "", errors.Errorf("%w: %w", ErrTransferUnconfirmed, err)
		}
		if !rec.IsTerminated {
			if _, err := m.Kill(ctx, rec.ID); err != nil && !errors.Is(err, ErrTerminated) {
				return domain.SessionRecord{}, "", errors.Errorf("%w: %w", ErrTransferUnconfirmed, err)
			}
		}
		if inWorkspace {
			if err := m.discardReceivedWorkspace(ctx, &ports.WorkspaceProjectInfo{Worktrees: rows}); err != nil {
				return domain.SessionRecord{}, "", errors.Join(ErrTransferUnconfirmed, err)
			}
			if err := m.store.DeleteSessionWorktrees(ctx, rec.ID); err != nil {
				return domain.SessionRecord{}, "", errors.Join(ErrTransferUnconfirmed, err)
			}
		} else if err := m.releaseTransferBranch(ctx, rec, ""); err != nil {
			return domain.SessionRecord{}, "", errors.Join(ErrTransferUnconfirmed, err)
		}
		requestID = fmt.Sprintf("transfer-%s-%d", t.TransferID, attempt)
	}
}

// releaseTransferBranch frees the branch an ended session's worktree still
// holds and records the commit it left at.
func (m *Manager) releaseTransferBranch(ctx context.Context, rec domain.SessionRecord, departure string) error {
	if git, ok := m.workspace.(ports.WorkspaceTransfer); ok {
		return git.ReleaseTransferBranch(ctx, workspaceInfo(rec), departure)
	}
	return nil
}

// ProjectOrchestrator is the project's live orchestrator session, if it has one.
func (m *Manager) ProjectOrchestrator(ctx context.Context, project domain.ProjectID) (domain.SessionID, bool, error) {
	return m.activeOrchestratorSessionID(ctx, project)
}

// tellOrchestratorAboutArrival lets the project's live orchestrator know that a
// worker it did not spawn now runs here. Delivery waits for the orchestrator,
// so it runs after the receive has answered.
func (m *Manager) tellOrchestratorAboutArrival(ctx context.Context, rec domain.SessionRecord, t domain.SessionTransfer) {
	orchestrator, ok, err := m.activeOrchestratorSessionID(ctx, rec.ProjectID)
	if err != nil || !ok || orchestrator == rec.ID {
		return
	}
	note := transferArrivalNote(rec.ID, t)
	m.runInBackground(func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
		if err := m.Send(ctx, orchestrator, note, nil); err != nil {
			m.logger.Warn("transfer: could not tell the orchestrator about an arrived worker", "sessionID", rec.ID, "orchestrator", orchestrator, "error", err)
		}
	})
}

func transferArrivalNote(id domain.SessionID, t domain.SessionTransfer) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Worker %s moved here from %s, where it was session %s.", id, t.Source.Label, t.Source.SessionID)
	if t.DisplayName != "" {
		fmt.Fprintf(&b, " Task: %s.", t.DisplayName)
	}
	fmt.Fprintf(&b, " Branch: %s.", t.Branch)
	if t.IssueID != "" {
		fmt.Fprintf(&b, " Issue: %s.", t.IssueID)
	}
	if len(t.PullRequests) > 0 {
		fmt.Fprintf(&b, " Pull requests: %s.", strings.Join(t.PullRequests, ", "))
	}
	b.WriteString(" It continues the same conversation and reports to you now. Do not respawn its work.")
	return b.String()
}

// CommitTransfer ends the source session and removes a worker's worktree.
// When dest resumed the conversation, this computer's copy is deleted. A live
// orchestrator of the project is told, so it does not start the work again.
// Only a pending move to dest can be committed; committing it twice succeeds.
func (m *Manager) CommitTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error) {
	store, err := m.transferStore()
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	dir, err := m.transferDir(transferID)
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	unlock, err := m.lockTransfer(ctx, "session "+string(id))
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	defer unlock()
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	if dest.SessionID == "" {
		return domain.SessionMovedTo{}, errors.Errorf("%w: the destination session is missing", ErrTransferUnsupported)
	}
	moved := domain.SessionMovedTo{TransferID: transferID, HostID: dest.HostID, Label: dest.Label, ProjectID: dest.ProjectID, SessionID: dest.SessionID}
	current, ok, err := store.SessionMovedTo(ctx, id)
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	if !ok || current.TransferID != transferID || current.HostID != dest.HostID || current.ProjectID != dest.ProjectID || (!current.Pending() && current.SessionID != dest.SessionID) {
		return domain.SessionMovedTo{}, ErrTransferNotPending
	}
	marker := filepath.Join(dir, "cleanup.json")
	if current.Pending() {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return domain.SessionMovedTo{}, err
		}
		if err := writeFileAtomic(marker, transferCleanup{Source: id, Destination: dest}); err != nil {
			return domain.SessionMovedTo{}, err
		}
	} else if _, err := os.Stat(marker); errors.Is(err, os.ErrNotExist) {
		return current, nil
	}
	if ok, err := store.FinishPendingTransfer(ctx, id, moved, m.clock()); err != nil {
		return domain.SessionMovedTo{}, err
	} else if !ok {
		return domain.SessionMovedTo{}, ErrTransferNotPending
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	m.returnMovedQueue(id)
	if dest.Resumed && rec.Harness == domain.HarnessClaudeCode {
		if err := removeMovedConversation(dir); err != nil {
			m.logger.Warn("transfer: kept the source conversation", "sessionID", id, "error", err)
		}
	}
	var payload domain.SessionTransfer
	var payloadErr error
	if rec.Kind != domain.KindOrchestrator {
		payload, _, payloadErr = m.readTransferPayload(id, transferID)
		if payloadErr == nil && payload.Branch != "" && payload.Branch != rec.Metadata.Branch {
			if updated, err := m.store.SetSessionTaskBranch(ctx, id, rec.Metadata.Branch, payload.Branch, map[string]string{domain.RootWorkspaceRepoName: payload.Branch}, m.clock()); err != nil || !updated {
				m.logger.Warn("transfer: could not record the moved branch", "sessionID", id, "branch", payload.Branch, "error", err)
			}
			rec.Metadata.Branch = payload.Branch
		}
	}
	if !rec.IsTerminated {
		cleanup := cleanupNow
		if rec.Kind == domain.KindOrchestrator {
			// The destination creates its own orchestrator folder. Even a clean source can contain ignored files.
			cleanup = keepWorkspace
		}
		if _, err := m.kill(ctx, id, cleanup, nil); err != nil && !errors.Is(err, ErrTerminated) {
			return moved, errors.Errorf("commit transfer %s: end session: %w", id, err)
		}
		if orchestrator, ok, err := m.activeOrchestratorSessionID(ctx, rec.ProjectID); err == nil && ok && orchestrator != id {
			note := fmt.Sprintf("Worker %s moved to %s and continues there as session %s. It cannot be messaged from here. Do not respawn its work.", id, moved.Label, moved.SessionID)
			if err := m.Send(ctx, orchestrator, note, nil); err != nil {
				m.logger.Warn("transfer: could not tell the orchestrator", "sessionID", id, "orchestrator", orchestrator, "error", err)
			}
		}
	}
	if rec.Kind != domain.KindOrchestrator {
		if payloadErr != nil {
			return moved, payloadErr
		}
		if err := m.archiveMovedWorktree(ctx, rec, payload.HeadSHA); err != nil {
			return moved, errors.Errorf("commit transfer %s: clean up worktree: %w", id, err)
		}
	}
	m.removeSourceTransfer(transferID)
	return moved, nil
}

type transferCleanup struct {
	Source      domain.SessionID
	Destination domain.SessionTransferDestination
}

// A restart can interrupt cleanup after the destination has been recorded.
func (m *Manager) retryTransferCleanup(ctx context.Context) {
	if m.dataDir == "" {
		return
	}
	root := filepath.Join(m.dataDir, "transfers")
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		if !entry.IsDir() || !transferIDPattern.MatchString(entry.Name()) || ctx.Err() != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, entry.Name(), "cleanup.json"))
		var cleanup transferCleanup
		if err != nil || json.Unmarshal(data, &cleanup) != nil {
			continue
		}
		moved, ok, err := m.sessionMovedTo(ctx, cleanup.Source)
		if err != nil || !ok || moved.TransferID != entry.Name() {
			continue
		}
		if _, err := m.CommitTransfer(ctx, cleanup.Source, entry.Name(), cleanup.Destination); err != nil {
			m.logger.Warn("transfer: cleanup remains pending", "sessionID", cleanup.Source, "error", err)
		}
	}
}

// SessionMovedTo reports where a moved session continues.
func (m *Manager) SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	return m.transferState(ctx, id)
}

func (m *Manager) sessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	state, ok, err := m.transferState(ctx, id)
	if err != nil || !ok || state.Pending() {
		return domain.SessionMovedTo{}, false, err
	}
	return state, true, nil
}

// transferState is the session's finished or pending move.
func (m *Manager) transferState(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	store, ok := m.store.(sessionTransferStore)
	if !ok {
		return domain.SessionMovedTo{}, false, nil
	}
	return store.SessionMovedTo(ctx, id)
}

// refuseMoved keeps a session that continues elsewhere from running here again.
func (m *Manager) refuseMoved(ctx context.Context, id domain.SessionID) error {
	state, ok, err := m.transferState(ctx, id)
	switch {
	case err != nil || !ok:
		return err
	case state.Pending():
		return errors.Errorf("%w: the move to %s is not finished; use Finish move or Keep it here on the session", ErrTransferPending, state.Label)
	default:
		return errors.Errorf("%w: continues on %s as %s", ErrSessionMovedToHost, state.Label, state.SessionID)
	}
}

// transferRequestHash binds a receive retry to the same transfer content.
func transferRequestHash(t domain.SessionTransfer) string {
	sum := sha256.Sum256([]byte(t.TransferID + "\x00" + t.Branch + "\x00" + t.HeadSHA + "\x00" + t.PreservedRef))
	return hex.EncodeToString(sum[:])
}

func fileDigest(path string) (int64, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = f.Close() }()
	return transferDigest(f)
}

func transferDigest(f io.Reader) (int64, string, error) {
	h := sha256.New()
	n, err := io.Copy(h, f)
	return n, hex.EncodeToString(h.Sum(nil)), err
}

func writeFileAtomic(path string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
