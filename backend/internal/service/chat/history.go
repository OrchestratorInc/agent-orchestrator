package chat

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const nativeEditHandoffLimit = 45 * time.Second

// Conversation history operations: rollback, fork, and the thread title.
//
// The three share one property that shapes everything here: they change the
// provider's own record of the conversation, not AO's view of it. Rollback is the
// sharp one — it changes what the agent REMEMBERS — so AO's durable rows have to
// follow, or the timeline goes on showing prose the agent cannot recall.
//
// Each is optional on the driver and feature-detected, following the Models
// precedent: a provider that cannot do one of these gets a typed refusal the client
// can render as an absent affordance rather than a failed request.

// Typed outcomes for the history operations. Each one distinguishes a permanent
// answer from something worth retrying, because "this agent cannot undo" and "stop
// the agent first" ask completely different things of the person reading it.
var (
	// ErrRollbackUnsupported reports a provider that cannot discard history.
	ErrRollbackUnsupported = errors.New("chat driver cannot roll back history")
	// ErrRollbackOutOfOrder refuses a rollback of a turn the provider did not
	// take in the order AO wrote it, because the queue was reordered: the agent
	// would discard different turns than the timeline hides. Nothing was changed.
	ErrRollbackOutOfOrder = errors.New("chat rollback crosses messages the agent received out of order")
	// ErrForkUnsupported reports a provider that cannot branch a conversation.
	ErrForkUnsupported = errors.New("chat driver cannot fork a conversation")
	// ErrRenameUnsupported reports a provider whose thread carries no title.
	ErrRenameUnsupported = errors.New("chat driver cannot set a thread title")
	// ErrOrchestratorRename refuses a title for the project orchestrator's
	// conversation: the orchestrator is never renamed.
	ErrOrchestratorRename = errors.New("the project orchestrator cannot be renamed")
	// ErrTurnRunning refuses a rollback while the agent is working. Retryable once
	// the turn ends, which is why it is separate from every other refusal here.
	ErrTurnRunning = errors.New("cannot roll back while a turn is running")
	// ErrTurnNotRollbackable reports a turn the provider never accepted. There is
	// no provider history to discard, so an undo would only hide AO's own rows and
	// leave the agent remembering more than the timeline shows.
	ErrTurnNotRollbackable = errors.New("turn was never dispatched to the provider")
	// ErrTurnProviderMismatch reports a durable turn owned by an earlier agent
	// provider. Its opaque provider turn id is invalid in the current controller.
	ErrTurnProviderMismatch = errors.New("conversation turn belongs to a different agent provider")
	// ErrFilesNotRestorable refuses a rollback asked to restore files AO has no
	// way to put back. Nothing was changed; a conversation-only rollback still works.
	ErrFilesNotRestorable = errors.New("chat rollback cannot restore files")
	// ErrFilesChanged refuses a file restore whose preview no longer matches the
	// worktree: files changed after the user was shown the list. Nothing was
	// changed; a fresh preview lists what a restore would do now.
	ErrFilesChanged = errors.New("the worktree changed since the rollback preview")
	// ErrTitleRequired refuses a blank thread title. The provider refuses one too,
	// and reporting it here keeps the error about the caller's input.
	ErrTitleRequired = errors.New("thread title is required")
	// ErrProviderRefused reports something the provider declined on its own terms
	// while the conversation stayed healthy. It is a conflict, never an internal
	// failure: the message it carries is the provider's own explanation.
	ErrProviderRefused = errors.New("the agent refused the request")
	// ErrEditTurnInvalid reports a prompt that cannot be safely reconstructed from
	// durable history, including malformed legacy structured content.
	ErrEditTurnInvalid = errors.New("conversation turn cannot be edited")
	// ErrEditDeliveryUncertain means AO reserved the edit handle but cannot prove
	// whether provider delivery and the durable branch result committed together.
	ErrEditDeliveryUncertain = errors.New("edit delivery is uncertain")
	// ErrEditIdempotencyConflict refuses reuse of one edit handle for a different
	// source prompt or replacement payload.
	ErrEditIdempotencyConflict = errors.New("edit idempotency handle belongs to a different request")
	// ErrEditDeliveryRejected reports a durably rejected generic failure, including
	// local preparation failures that prove the replacement prompt was not sent.
	// Ambiguous failures after provider dispatch remain reserved.
	ErrEditDeliveryRejected = errors.New("edit delivery was rejected")
	// ErrBranchProviderMismatch refuses a historical branch whose opaque provider
	// conversation id belongs to an earlier agent ownership epoch.
	ErrBranchProviderMismatch = errors.New("conversation branch belongs to a different agent provider")
)

// providerRefusal is satisfied by driver errors that mean "the provider said no"
// rather than "the call did not get through".
//
// Declared here and satisfied structurally, so this package needs no import of any
// adapter and no adapter needs to know this package's vocabulary. Without the
// distinction every ordinary refusal would surface as a 500.
type providerRefusal interface {
	ChatRefusal() bool
}

// classify folds a driver error into the typed vocabulary above.
func classify(err error) error {
	if err == nil {
		return nil
	}
	var refusal providerRefusal
	if errors.As(err, &refusal) && refusal.ChatRefusal() {
		return errors.Errorf("%w: %w", ErrProviderRefused, err)
	}
	return err
}

// maxTitleRunes bounds a thread title, matching the automatic-semantic-task-titles
// design's contract. Longer output is treated as generation failure rather than
// truncated into something that reads like a sentence someone cut off.
const maxTitleRunes = 80

// Rollback discards a turn and everything after it, from the agent's memory and
// from AO's timeline. With filePlanID, the PlanID of the RollbackPreview the user
// confirmed, it also puts the session's worktree back to the snapshot taken when
// that turn was sent, and refuses with ErrFilesChanged if the files changed since.
//
// Refused while a turn is running, and refused BEFORE the provider is asked. The
// provider refuses this too, but relying on that alone would make the outcome a
// race: AO would have already decided to hide rows by the time it learned it could
// not. The controller holds its dispatch lock across the check and the call, so
// within AO the answer cannot change underneath.
func (s *Service) Rollback(ctx context.Context, id domain.SessionID, turnID, filePlanID string) (int, error) {
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return 0, err
	}
	defer release()
	if !ports.SupportsRollback(controller.conv) {
		return 0, ErrRollbackUnsupported
	}
	return controller.Rollback(ctx, turnID, filePlanID)
}

// ForkConversation branches this session's provider conversation and returns the
// new provider handle.
//
// Deliberately not reachable over HTTP yet, and the reason is not effort. AO's
// schema allows one conversation per session, so a fork has to become a second AO
// session — and a second session gets a fresh worktree, while the provider's own
// documentation is explicit that a fork copies conversation history and does NOT
// revert or copy the file changes the agent made. The forked agent would remember
// editing files that are not in its tree, which is a worse failure than the absent
// feature: it would look like it worked.
//
// Landing a fork therefore needs the spawn path to adopt the source session's
// worktree state, which is a workspace decision and not a chat one. Until then this
// exists so the provider call is written, tested, and honest about what it returns,
// rather than half-wired into a UI that cannot be correct.
func (s *Service) ForkConversation(ctx context.Context, id domain.SessionID) (string, error) {
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return "", err
	}
	defer release()
	forker, ok := controller.conv.(ports.ChatForker)
	if !ok {
		return "", ErrForkUnsupported
	}
	forked, err := forker.Fork(ctx, nil)
	if err != nil {
		return "", classify(errors.Errorf("fork conversation for %s: %w", id, err))
	}
	return forked, nil
}

// EditMessage forks immediately before one durable human prompt, swaps the live
// controller to that provider branch, then sends the edited text with the exact
// structured content stored for the original prompt.
func (s *Service) EditMessage(
	ctx context.Context,
	id domain.SessionID,
	turnID string,
	msg ports.ChatUserMessage,
) (EditMessageResult, error) {
	requestJSON, err := encodeEditDeliveryRequest(turnID, msg)
	if err != nil {
		return EditMessageResult{}, err
	}
	if msg.ClientMessageID != "" {
		conversation, loadErr := s.store.ConversationForSession(ctx, id)
		if loadErr != nil {
			return EditMessageResult{}, errors.Errorf("%w: load conversation: %w", ErrEditDeliveryUncertain, loadErr)
		}
		delivery, found, loadErr := s.store.EditDelivery(ctx, conversation.ID, msg.ClientMessageID)
		if loadErr != nil {
			return EditMessageResult{}, errors.Errorf("%w: load prior result: %w", ErrEditDeliveryUncertain, loadErr)
		}
		if found && (delivery.RequestJSON != requestJSON || delivery.State != domain.ConversationEditReserved || delivery.ProviderWorkStarted) {
			if delivery.RequestJSON == requestJSON && delivery.State == domain.ConversationEditReserved {
				if err := s.store.RecoverCompletedEditDelivery(ctx, conversation.ID, msg.ClientMessageID, s.now()); err != nil {
					return EditMessageResult{}, errors.Errorf("%w: %w", ErrEditDeliveryUncertain, err)
				}
				delivery, _, loadErr = s.store.EditDelivery(ctx, conversation.ID, msg.ClientMessageID)
				if loadErr != nil {
					return EditMessageResult{}, errors.Errorf("%w: %w", ErrEditDeliveryUncertain, loadErr)
				}
			}
			return replayEditDelivery(delivery, requestJSON)
		}
	}
	_, release, err := s.workingController(ctx, id)
	if err != nil {
		return EditMessageResult{}, err
	}
	defer release()
	gate := s.controllerGate(domain.SessionConversationOwner(id))
	if err := gate.lock(ctx); err != nil {
		return EditMessageResult{}, err
	}
	defer gate.unlock()
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return EditMessageResult{}, err
	}
	source, err := s.Controller(id)
	if err != nil {
		return EditMessageResult{}, err
	}
	if msg.ClientMessageID != "" {
		delivery, created, reserveErr := s.store.ReserveEditDelivery(
			ctx, source.conversation.ID, msg.ClientMessageID, requestJSON, s.now())
		if reserveErr != nil {
			return EditMessageResult{}, errors.Errorf("%w: reserve delivery: %w",
				ErrEditDeliveryUncertain, reserveErr)
		}
		if !created && (delivery.RequestJSON != requestJSON || delivery.State != domain.ConversationEditReserved || delivery.ProviderWorkStarted) {
			return replayEditDelivery(delivery, requestJSON)
		}
	}
	reject := func(result EditMessageResult, cause error) (EditMessageResult, error) {
		return s.rejectEditDelivery(ctx, source.conversation.ID, msg.ClientMessageID, result, cause)
	}
	forker, canFork := source.conv.(ports.ChatForker)
	canReplay := supportsApproximateReplay(source.conv)
	anchor, err := s.store.ConversationEditAnchor(ctx, source.conversation.ID, turnID)
	if err != nil {
		if !errors.Is(err, domain.ErrNoConversationTurn) {
			return EditMessageResult{}, errors.Errorf("%w: load edit anchor: %w", ErrEditDeliveryUncertain, err)
		}
		return reject(EditMessageResult{}, errors.Errorf("%w: %w", ErrEditTurnInvalid, err))
	}
	var content []ports.ChatContent
	if anchor.OriginalDeliveryContentJSON != "" {
		if err := json.Unmarshal([]byte(anchor.OriginalDeliveryContentJSON), &content); err != nil {
			return reject(EditMessageResult{}, errors.Errorf("%w: decode stored prompt content: %w", ErrEditTurnInvalid, err))
		}
	}
	msg.Content = s.withoutRemovedImages(ctx, id, withoutInternalReplayContent(content), anchor.OriginalText, msg.Text)
	if anchor.RetryActiveBranch {
		if msg.ClientMessageID != "" {
			if err := s.store.BeginEditProviderWork(ctx, source.conversation.ID, msg.ClientMessageID, source.generation); err != nil {
				return EditMessageResult{}, errors.Errorf("%w: %w", ErrEditDeliveryUncertain, err)
			}
		}
		branch, err := s.store.ConversationBranch(ctx, source.conversation.ID, anchor.SourceBranchID)
		if err != nil {
			return reject(EditMessageResult{}, errors.Errorf("load pending edited conversation: %w", err))
		}
		if domain.NormalizeConversationBranchStrategy(branch.Strategy) == domain.ConversationBranchStrategyApproximateContext {
			if !canReplay {
				return s.rejectUndispatchedEditDelivery(
					ctx, source.conversation.ID, msg.ClientMessageID,
					ErrForkUnsupported)
			}
			replay, _, replayErr := s.approximateReplayContent(
				ctx, source.conversation.ID, anchor.ReplayFloorSequence, branch.ReplayCutoffSequence)
			if replayErr != nil {
				return s.rejectUndispatchedEditDelivery(
					ctx, source.conversation.ID, msg.ClientMessageID,
					errors.Errorf("prepare edited conversation retry: %w", replayErr))
			}
			msg.Content = append([]ports.ChatContent{replay}, msg.Content...)
		}
		return s.sendEditedMessage(ctx, branch.ParentBranchID, branch.ID, source, msg, true)
	}
	sourceBranch, err := s.store.ConversationBranch(ctx, source.conversation.ID, anchor.SourceBranchID)
	if err != nil {
		return reject(EditMessageResult{}, errors.Errorf("load source conversation branch: %w", err))
	}
	canNativeFork := anchor.PreviousProviderTurnID != "" && canFork
	needsPriorContext := anchor.HasPriorContext
	needsReplay := !canNativeFork && needsPriorContext
	if needsReplay && !canReplay {
		return reject(EditMessageResult{}, ErrForkUnsupported)
	}
	if err := source.beginEditBranchHandoff(ctx); err != nil {
		return reject(EditMessageResult{}, err)
	}
	abortSource := true
	defer func() {
		if abortSource {
			source.AbortHandoff()
		}
	}()

	cfg, driver, err := s.branchLaunchConfig(ctx, source)
	if err != nil {
		return reject(EditMessageResult{}, err)
	}
	var providerConversationID string
	var provider ports.ChatConversation
	var replayContent ports.ChatContent
	var replayTruncated bool
	var providerScopeID string
	operationCtx := ctx
	sourceStopInitiated := false
	if msg.ClientMessageID != "" {
		if err := s.store.BeginEditProviderWork(ctx, source.conversation.ID, msg.ClientMessageID, source.generation); err != nil {
			return EditMessageResult{}, errors.Errorf("%w: %w", ErrEditDeliveryUncertain, err)
		}
	}
	if canNativeFork {
		forkAnchor := anchor.PreviousProviderTurnID
		providerConversationID, err = forker.Fork(ctx, &forkAnchor)
		if err == nil {
			// Fork succeeded, so closing the source writer is now irreversible.
			// Finish or recover this boundary independently of request cancellation.
			detachedCtx, cancel := context.WithTimeout(
				context.WithoutCancel(ctx), nativeEditHandoffLimit)
			defer cancel()
			operationCtx = detachedCtx
			sourceStopInitiated = true
			// Codex loads a fork into the source app-server, which remains that
			// child's active writer until the process exits. Close the fenced, idle
			// source before another driver process resumes the child.
			if closeErr := source.closeForBranchHandoff(operationCtx); closeErr != nil {
				err = errors.Errorf("close source writer after fork: %w", closeErr)
			} else {
				launchEnv, prepareErr := s.prepareBranchControllerEnv(operationCtx, cfg)
				if prepareErr != nil {
					err = prepareErr
				} else {
					provider, err = driver.Resume(operationCtx, ports.ChatResumeConfig{
						SessionID: cfg.SessionID, ProviderConversationID: providerConversationID,
						DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Env: launchEnv,
						Model: cfg.Model, Effort: cfg.Effort,
						Permissions: cfg.Permissions, NoFileEdits: cfg.NoFileEdits, SystemPrompt: withHandoffNote(cfg.SystemPrompt, sourceBranch.HandoffNote),
						ProviderScopeID:       sourceBranch.ProviderScopeID,
						ProviderIDsScoped:     sourceBranch.ProviderIDsScoped,
						AdditionalDirectories: cfg.AdditionalDirectories, MCPServers: cfg.MCPServers,
					})
				}
			}
		}
	} else {
		// Every Start owns a fresh namespace for provider-issued turn/item IDs,
		// even when editing the first prompt requires no replay payload.
		providerScopeID = s.newID()
		if needsReplay {
			var replayErr error
			replayContent, replayTruncated, replayErr = s.approximateReplayContent(
				ctx, source.conversation.ID, anchor.ReplayFloorSequence, anchor.ForkAfterSequence)
			if replayErr != nil {
				return s.rejectUndispatchedEditDelivery(
					ctx, source.conversation.ID, msg.ClientMessageID,
					errors.Errorf("prepare edited conversation: %w", replayErr))
			}
		}
		// A fresh replay process is also a controller replacement. Stop the old
		// bearer holder before rotating its verifier and launching the child.
		detachedCtx, cancel := context.WithTimeout(
			context.WithoutCancel(ctx), nativeEditHandoffLimit)
		defer cancel()
		operationCtx = detachedCtx
		sourceStopInitiated = true
		if closeErr := source.closeForBranchHandoff(operationCtx); closeErr != nil {
			err = errors.Errorf("close source writer before edited conversation: %w", closeErr)
		} else {
			launchEnv, prepareErr := s.prepareBranchControllerEnv(operationCtx, cfg)
			if prepareErr != nil {
				err = prepareErr
			} else {
				provider, err = driver.Start(operationCtx, ports.ChatStartConfig{
					SessionID: cfg.SessionID, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath,
					Env: launchEnv, Model: cfg.Model, Effort: cfg.Effort,
					Permissions:  cfg.Permissions,
					SystemPrompt: withHandoffNote(cfg.SystemPrompt, sourceBranch.HandoffNote), AdditionalDirectories: cfg.AdditionalDirectories,
					MCPServers: cfg.MCPServers, ProviderScopeID: providerScopeID, ProviderIDsScoped: true,
				})
				if err == nil {
					providerConversationID = provider.ProviderConversationID()
				}
			}
		}
	}
	if err != nil {
		prepareErr := classify(errors.Errorf("prepare edited conversation: %w", err))
		if sourceStopInitiated {
			if restoreErr := s.restoreClosedSourceController(
				ctx, id, source, sourceBranch, cfg, driver); restoreErr != nil {
				prepareErr = errors.Join(prepareErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return reject(EditMessageResult{}, prepareErr)
	}
	if provider == nil || providerConversationID == "" {
		if provider != nil {
			_ = provider.Close()
		}
		prepareErr := errors.New("replacement provider conversation is not ready")
		if sourceStopInitiated {
			if restoreErr := s.restoreClosedSourceController(
				ctx, id, source, sourceBranch, cfg, driver); restoreErr != nil {
				prepareErr = errors.Join(prepareErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return reject(EditMessageResult{}, prepareErr)
	}
	if replayContent.Type != "" && !supportsApproximateReplay(provider) {
		_ = provider.Close()
		unsupportedErr := ErrForkUnsupported
		if sourceStopInitiated {
			if restoreErr := s.restoreClosedSourceController(
				ctx, id, source, sourceBranch, cfg, driver); restoreErr != nil {
				unsupportedErr = errors.Join(unsupportedErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return s.rejectUndispatchedEditDelivery(
			ctx, source.conversation.ID, msg.ClientMessageID, unsupportedErr)
	}

	branchID := s.newID()
	generation := s.newID()
	branch := domain.ConversationBranch{
		ID: branchID, ConversationID: source.conversation.ID, SessionID: id,
		ProviderConversationID: providerConversationID, ParentBranchID: anchor.SourceBranchID,
		ReplacedTurnID: anchor.ReplacedTurnID, ForkAfterSequence: anchor.ForkAfterSequence,
		CreatedAt: s.now(), Strategy: domain.ConversationBranchStrategyNative,
		ProviderScopeID:   providerScopeID,
		ProviderIDsScoped: providerScopeID != "" || sourceBranch.ProviderIDsScoped,
		// An edit after a switch is still on the agent the switch brought in.
		HandoffNote: sourceBranch.HandoffNote,
	}
	if replayContent.Type != "" {
		branch.Strategy = domain.ConversationBranchStrategyApproximateContext
		branch.ReplayCutoffSequence = anchor.ForkAfterSequence
		branch.ReplayTruncated = replayTruncated
	}
	conversation := source.conversation
	// The snapshot holds the settings the source started with; the picker
	// reads the replacement's, so give it the ones chosen since (#6759).
	conversation.Settings = source.Settings()
	conversation.ActiveBranchID = branchID
	replacement := newController(id, source.owner(), conversation, generation, source.harness, source.workspacePath, provider, s.store, s.activity, s.log, s.newID, s.now, s.onAccountChanged, s.recheckAccount, s.prChanged, s.onInterrupt, s.prCreated, s.onCodexCapacityChanged, s.runQueuedSwitch, s.reader)
	replacement.artifactDir, replacement.dataDir = source.artifactDir, source.dataDir
	replacement.artifactTurns = source.artifactTurns
	replacement.workspaceDir = source.workspaceDir
	replacement.turnsDispatched = source.turnsDispatched
	replacement.queuedDeliveryCheck = source.queuedDeliveryCheck
	replacement.telemetry = source.telemetry
	replacement.onUsageLimitResetMissing = source.onUsageLimitResetMissing
	replacement.onTurnFinished = source.onTurnFinished
	replacement.onChatDelta = func(delta domain.ChatDeltaEvent) { s.notifyChatDelta(replacement, delta) }
	replacement.onUrgentWrite = s.notifyUrgentWrite
	if err := s.store.CreateAndActivateConversationBranch(
		operationCtx, id, branch, generation, s.now(),
	); err != nil {
		_ = provider.Close()
		activateErr := errors.Errorf("activate edited conversation: %w", err)
		if sourceStopInitiated {
			if restoreErr := s.restoreClosedSourceController(
				ctx, id, source, sourceBranch, cfg, driver); restoreErr != nil {
				activateErr = errors.Join(activateErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return reject(EditMessageResult{}, activateErr)
	}
	// Consume the replacement privately while its bootstrap prompt is recorded.
	// The source remains the registry owner with its intake fence installed, so a
	// concurrent ordinary send cannot become the first turn on the new branch.
	replacement.start()
	if replayContent.Type != "" {
		msg.Content = append([]ports.ChatContent{replayContent}, msg.Content...)
	}
	result, sendErr := s.sendEditedMessage(
		operationCtx, anchor.SourceBranchID, branchID, replacement, msg, false)
	if result.Turn.ID == "" || errors.Is(sendErr, ErrProviderRefused) {
		if err := s.store.ActivateConversationBranch(operationCtx, id, source.conversation.ID,
			anchor.SourceBranchID, source.ProviderConversationID(), source.generation, s.now()); err != nil {
			sendErr = errors.Join(sendErr, errors.Errorf("restore source after rejected edit: %w", err))
			// The durable head still belongs to the child. Publish its controller
			// rather than reopening a source generation the store just rejected.
			if installErr := s.installStartedBranchController(
				operationCtx, id, source, replacement, anchor.SourceBranchID); installErr != nil {
				return result, errors.Join(sendErr, installErr)
			}
			abortSource = false
			return result, sendErr
		}
		if err := replacement.Close(operationCtx); err != nil {
			sendErr = errors.Join(sendErr, errors.Errorf("close rejected edited conversation: %w", err))
		}
		if sourceStopInitiated {
			if restoreErr := s.restoreClosedSourceController(
				ctx, id, source, sourceBranch, cfg, driver); restoreErr != nil {
				sendErr = errors.Join(sendErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return result, sendErr
	}
	if err := s.installStartedBranchController(
		operationCtx, id, source, replacement, anchor.SourceBranchID); err != nil {
		return result, errors.Join(sendErr, err)
	}
	abortSource = false
	return result, sendErr
}

// approximateReplayContent renders only the durable textual transcript before the
// edited prompt. Tool calls, approvals, and file changes are intentionally not
// replayed: doing so could repeat side effects. Providers that support native
// fork remain on that exact-history path instead.
const approximateReplayBudget = 24 * 1024

func (s *Service) approximateReplayContent(
	ctx context.Context,
	conversationID string,
	floor, cutoff int64,
) (ports.ChatContent, bool, error) {
	if s.reader == nil {
		return ports.ChatContent{}, false, errors.New("conversation snapshot reader is unavailable")
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return ports.ChatContent{}, false, errors.Errorf("load conversation for replay: %w", err)
	}
	seed, truncated, err := buildApproximateReplayContext(rows.Messages, floor, cutoff)
	if err != nil {
		return ports.ChatContent{}, false, err
	}
	return ports.ChatContent{
		Type: "resource", URI: ports.ChatInternalReplayResourceURI, Name: "approximate conversation context",
		MIMEType: "application/json", Text: seed, Internal: true,
	}, truncated, nil
}

func supportsApproximateReplay(conversation ports.ChatConversation) bool {
	capabilities := conversation.Capabilities()
	return capabilities.Has(ports.ChatCapabilityPromptReplay) &&
		capabilities.Has(ports.ChatCapabilityEmbeddedContext)
}

func buildApproximateReplayContext(rows []domain.ConversationMessage, floor, cutoff int64) (string, bool, error) {
	type replayMessage struct {
		Sequence int64              `json:"sequence"`
		Role     domain.MessageRole `json:"role"`
		Text     string             `json:"text"`
		plain    string
		captures []ports.ChatContent
	}
	type replayEnvelope struct {
		Kind      string          `json:"kind"`
		Messages  []replayMessage `json:"messages"`
		Truncated bool            `json:"truncated"`
		Warning   string          `json:"warning,omitempty"`
	}
	omitted := false
	encode := func(selected []replayMessage, truncated bool) ([]byte, error) {
		warning := ""
		if omitted {
			warning = "Some captured file context was omitted because it was invalid or exceeded the replay limit. Use only the available context; do not infer the missing code."
		}
		return json.Marshal(replayEnvelope{
			Warning: warning,
			Kind:    "approximate_conversation_context", Messages: selected, Truncated: truncated,
		})
	}
	messages := make([]replayMessage, 0, len(rows))
	for _, message := range rows {
		if message.Sequence <= floor || message.Sequence > cutoff || message.Streaming {
			continue
		}
		switch message.Role {
		case domain.MessageRoleUser, domain.MessageRoleAssistant:
		default:
			continue
		}
		text := strings.TrimSpace(message.Text)
		var captures []ports.ChatContent
		if message.Role == domain.MessageRoleUser && message.DeliveryContentJSON != "" {
			var incomplete bool
			captures, incomplete = replayFileReferences(message.DeliveryContentJSON)
			omitted = omitted || incomplete
		}
		text = excerptDeliveryMessage(ports.ChatUserMessage{Text: text, Content: captures}).Text
		if strings.TrimSpace(text) == "" {
			continue
		}
		messages = append(messages, replayMessage{Sequence: message.Sequence, Role: message.Role, Text: text, plain: strings.TrimSpace(message.Text), captures: captures})
	}
	sort.SliceStable(messages, func(i, j int) bool { return messages[i].Sequence < messages[j].Sequence })
	selected := make([]replayMessage, 0, len(messages))
	truncated := omitted
	for index := len(messages) - 1; index >= 0; index-- {
		candidate := make([]replayMessage, len(selected)+1)
		candidate[0] = messages[index]
		copy(candidate[1:], selected)
		encoded, marshalErr := encode(candidate, true)
		if marshalErr != nil {
			return "", false, errors.Errorf("encode replay context: %w", marshalErr)
		}
		for len(encoded) > approximateReplayBudget && len(candidate[0].captures) > 0 {
			omitted, truncated = true, true
			candidate[0].captures = candidate[0].captures[:len(candidate[0].captures)-1]
			candidate[0].Text = excerptDeliveryMessage(ports.ChatUserMessage{Text: candidate[0].plain, Content: candidate[0].captures}).Text
			encoded, marshalErr = encode(candidate, true)
			if marshalErr != nil {
				return "", false, marshalErr
			}
		}
		if len(encoded) > approximateReplayBudget {
			truncated = true
			continue
		}
		selected = candidate
	}
	encoded, err := encode(selected, truncated)
	if err != nil {
		return "", false, errors.Errorf("encode replay context: %w", err)
	}
	// The all-messages envelope uses `false`, which is one byte larger than the
	// pessimistic `true` admission check above. Drop oldest context if that final
	// byte crosses the hard wire budget.
	for len(encoded) > approximateReplayBudget && len(selected) > 0 {
		selected = selected[1:]
		truncated = true
		encoded, err = encode(selected, true)
		if err != nil {
			return "", false, errors.Errorf("encode replay context: %w", err)
		}
	}
	return string(encoded), truncated, nil
}

func withoutInternalReplayContent(content []ports.ChatContent) []ports.ChatContent {
	filtered := make([]ports.ChatContent, 0, len(content))
	for _, item := range content {
		if item.Internal {
			continue
		}
		filtered = append(filtered, item)
	}
	return filtered
}

var stagedImageReference = regexp.MustCompile(
	`(?mi)^- (\.ao/attachments/(?:attachment|image)-[a-z0-9][a-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp))$`)

// AttachmentFiles reads the files attached to a session's messages;
// *attachmentstore.Store satisfies it.
type AttachmentFiles interface {
	Open(ctx context.Context, id domain.SessionID, name string) (*os.File, fs.FileInfo, error)
}

// withoutRemovedImages drops the image blocks whose staged path the edit took out
// of the prompt. Blocks carry no path, and a message edited in the queue can hold
// a block with none, so each is matched to its file by its bytes. When a removed
// file cannot be read, unlistedImages falls back to the order they are recorded in.
func (s *Service) withoutRemovedImages(ctx context.Context, id domain.SessionID, content []ports.ChatContent, original, edited string) []ports.ChatContent {
	references := stagedImageReference.FindAllStringSubmatch(original, -1)
	listed := make([]string, 0, len(references))
	var removed []string
	for _, match := range references {
		listed = append(listed, match[1])
		if !namesAttachment(edited, match[1]) {
			removed = append(removed, match[1])
		}
	}
	if len(removed) == 0 || !slices.ContainsFunc(content, isImageContent) {
		return content
	}
	drop := make(map[int]bool, len(removed))
	for _, path := range removed {
		data, err := s.readAttachment(ctx, id, path)
		if err != nil {
			drop = unlistedImages(content, listed, removed)
			break
		}
		for index, item := range content {
			if !isImageContent(item) || drop[index] {
				continue
			}
			if block, err := base64.StdEncoding.DecodeString(strings.TrimSpace(item.Data)); err == nil && bytes.Equal(block, data) {
				drop[index] = true
				break
			}
		}
	}
	filtered := make([]ports.ChatContent, 0, len(content))
	for index, item := range content {
		if !drop[index] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

// namesAttachment reports whether text names path itself, not a longer path that
// contains it, by the editors' rule (INLINE_IMAGE_PATH in messageAttachments.ts).
func namesAttachment(text, path string) bool {
	for {
		before, after, found := strings.Cut(text, path)
		if !found {
			return false
		}
		if !strings.HasSuffix(before, "/") && !attachmentNameContinues.MatchString(after) {
			return true
		}
		text = after
	}
}

var attachmentNameContinues = regexp.MustCompile(`^\.?[A-Za-z0-9_-]`)

func isImageContent(item ports.ChatContent) bool { return item.Type == "image" }

// maxNativeImageBytes is the largest image a message can carry as data.
const maxNativeImageBytes = 10 << 20

// readAttachment returns a stored file's bytes, or none for one too large to have
// been sent as an image block.
func (s *Service) readAttachment(ctx context.Context, id domain.SessionID, path string) ([]byte, error) {
	if s.attachments == nil {
		return nil, fs.ErrNotExist
	}
	file, info, err := s.attachments.Open(ctx, id, path[strings.LastIndexByte(path, '/')+1:])
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	if info.Size() > maxNativeImageBytes {
		return nil, nil
	}
	return io.ReadAll(file)
}

// unlistedImages pairs blocks with the paths the prompt listed, in order. With
// fewer blocks than paths that pairing is unknown, so every block goes: the agent
// can still open the images the edit keeps from the paths in the text.
func unlistedImages(content []ports.ChatContent, listed, removed []string) map[int]bool {
	var blocks []int
	for index, item := range content {
		if isImageContent(item) {
			blocks = append(blocks, index)
		}
	}
	drop := make(map[int]bool, len(blocks))
	for order, index := range blocks {
		drop[index] = len(blocks) < len(listed) || order < len(listed) && slices.Contains(removed, listed[order])
	}
	return drop
}

// sendEditedMessage always attaches the attempted replacement to its branch. A
// transport error is ambiguous: the provider may have accepted the prompt before
// the connection failed, so deleting and blindly retrying it could execute the
// work twice. Keeping the failed turn makes that uncertainty durable and leaves
// both alternatives navigable after restart. A provider-declared refusal is
// conclusive, so AO safely returns the user to the source branch.
func (s *Service) sendEditedMessage(
	ctx context.Context,
	sourceBranchID, activeBranchID string,
	controller *Controller,
	msg ports.ChatUserMessage,
	restoreConclusiveFailure bool,
) (EditMessageResult, error) {
	turn, sendErr := controller.Send(ctx, msg)
	result := EditMessageResult{
		SourceBranchID: sourceBranchID,
		ActiveBranchID: activeBranchID,
		Turn:           turn,
	}
	if turn.ID == "" {
		// Nothing durable was created, so the provider was never dispatched. This
		// includes a duplicate client-message id: treating the controller's empty
		// no-op result as a successful edit would leave an invisible active child.
		if sendErr == nil {
			sendErr = errors.New("edited message was not dispatched")
		}
		if restoreConclusiveFailure {
			if _, err := s.activateBranchLocked(ctx, controller.sessionID, sourceBranchID); err != nil {
				sendErr = errors.Join(sendErr, errors.Errorf("restore source after undispatched edit: %w", err))
			}
		}
		return s.rejectEditDelivery(
			ctx, controller.conversation.ID, msg.ClientMessageID, result, classify(sendErr))
	}
	if sendErr != nil {
		if err := s.store.UpdateConversationBranchReplacement(ctx, activeBranchID, turn.ID); err != nil {
			sendErr = errors.Join(sendErr, errors.Errorf("record failed edited turn: %w", err))
		}
		var refusal providerRefusal
		if restoreConclusiveFailure && errors.As(sendErr, &refusal) && refusal.ChatRefusal() {
			if _, err := s.activateBranchLocked(ctx, controller.sessionID, sourceBranchID); err != nil {
				sendErr = errors.Join(sendErr, errors.Errorf("restore source after refused edit: %w", err))
			}
		}
		return s.rejectEditDelivery(
			ctx, controller.conversation.ID, msg.ClientMessageID, result, classify(sendErr))
	}
	if msg.ClientMessageID != "" {
		if err := s.store.CompleteEditDelivery(
			context.WithoutCancel(ctx), controller.conversation.ID, msg.ClientMessageID,
			sourceBranchID, activeBranchID, turn, s.now()); err != nil {
			return result, errors.Errorf("%w: complete delivery: %w", ErrEditDeliveryUncertain, err)
		}
	} else if err := s.store.UpdateConversationBranchReplacement(ctx, activeBranchID, turn.ID); err != nil {
		return result, err
	}
	return result, nil
}

// EditMessageResult identifies the source, selected child, and replacement turn.
type EditMessageResult struct {
	SourceBranchID string
	ActiveBranchID string
	Turn           domain.ConversationTurn
}

type editDeliveryRequest struct {
	SourceTurnID string                  `json:"sourceTurnId"`
	Text         string                  `json:"text"`
	Content      []ports.ChatContent     `json:"content,omitempty"`
	Origin       domain.MessageOrigin    `json:"origin"`
	Settings     deliveryRequestSettings `json:"settings"`
}

func encodeEditDeliveryRequest(turnID string, msg ports.ChatUserMessage) (string, error) {
	encoded, err := json.Marshal(editDeliveryRequest{
		SourceTurnID: turnID, Text: msg.Text, Content: msg.Content,
		Origin: normalizeOrigin(msg.Origin),
		Settings: deliveryRequestSettings{
			Model: msg.Settings.Model, Effort: msg.Settings.Effort, Approval: msg.Settings.Approval,
		},
	})
	if err != nil {
		return "", errors.Errorf("encode edit delivery request: %w", err)
	}
	return string(encoded), nil
}

func replayEditDelivery(
	delivery domain.ConversationEditDelivery,
	requestJSON string,
) (EditMessageResult, error) {
	if delivery.RequestJSON != requestJSON {
		return EditMessageResult{}, ErrEditIdempotencyConflict
	}
	switch delivery.State {
	case domain.ConversationEditAccepted:
		return EditMessageResult{
			SourceBranchID: delivery.SourceBranchID,
			ActiveBranchID: delivery.ActiveBranchID,
			Turn:           delivery.Turn,
		}, nil
	case domain.ConversationEditRejected:
		return EditMessageResult{}, replayEditRejection(delivery)
	case domain.ConversationEditReserved:
		return EditMessageResult{}, ErrEditDeliveryUncertain
	default:
		return EditMessageResult{}, errors.Errorf("%w: invalid durable state %q",
			ErrEditDeliveryUncertain, delivery.State)
	}
}

type storedEditRejection struct {
	message string
	cause   error
}

func (e storedEditRejection) Error() string { return e.message }
func (e storedEditRejection) Unwrap() error { return e.cause }

func replayEditRejection(delivery domain.ConversationEditDelivery) error {
	var cause error
	switch delivery.RejectionKind {
	case domain.ConversationEditRejectedMissingTurn:
		cause = errors.Join(ErrEditTurnInvalid, domain.ErrNoConversationTurn)
	case domain.ConversationEditRejectedInvalid:
		cause = ErrEditTurnInvalid
	case domain.ConversationEditRejectedUnsupported:
		cause = ErrForkUnsupported
	case domain.ConversationEditRejectedBusy:
		cause = ErrTurnRunning
	case domain.ConversationEditRejectedInterfaceTransition:
		cause = ErrControllerHandoff
	case domain.ConversationEditRejectedByProvider:
		cause = ErrProviderRefused
	case domain.ConversationEditRejectedProviderFailure:
		cause = ErrEditDeliveryRejected
	default:
		return errors.Errorf("%w: invalid durable rejection %q",
			ErrEditDeliveryUncertain, delivery.RejectionKind)
	}
	return storedEditRejection{message: delivery.RejectionMessage, cause: cause}
}

// classifyEditRejection separates facts that prove no provider delivery occurred
// from generic errors whose delivery outcome the Controller.Send contract cannot
// establish. Only the former may settle a reservation as rejected.
func classifyEditRejection(
	err error,
) (domain.ConversationEditRejectionKind, bool, error) {
	err = classify(err)
	switch {
	case errors.Is(err, domain.ErrNoConversationTurn):
		return domain.ConversationEditRejectedMissingTurn, true, err
	case errors.Is(err, ErrEditTurnInvalid):
		return domain.ConversationEditRejectedInvalid, true, err
	case errors.Is(err, ErrForkUnsupported):
		return domain.ConversationEditRejectedUnsupported, true, err
	case errors.Is(err, ErrControllerHandoff):
		return domain.ConversationEditRejectedInterfaceTransition, true, err
	case errors.Is(err, ErrTurnRunning):
		return domain.ConversationEditRejectedBusy, true, err
	case errors.Is(err, ErrProviderRefused):
		return domain.ConversationEditRejectedByProvider, true, err
	default:
		return "", false, err
	}
}

func (s *Service) rejectEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
	result EditMessageResult,
	cause error,
) (EditMessageResult, error) {
	if clientMessageID == "" {
		return result, cause
	}
	kind, definitive, classified := classifyEditRejection(cause)
	if !definitive {
		return result, errors.Errorf("%w: %w", ErrEditDeliveryUncertain, classified)
	}
	return s.persistRejectedEditDelivery(
		ctx, conversationID, clientMessageID, result, kind, classified)
}

// rejectUndispatchedEditDelivery settles a reserved edit after local preparation
// proves that the edited prompt never reached Controller.Send. Generic provider
// and transport errors after Send remain uncertain; local replay/capability
// failures are safe to record as rejected so the same delivery ID cannot become
// permanently reserved after a lost response or restart.
func (s *Service) rejectUndispatchedEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
	cause error,
) (EditMessageResult, error) {
	if clientMessageID == "" {
		return EditMessageResult{}, cause
	}
	kind, definitive, classified := classifyEditRejection(cause)
	if !definitive {
		kind = domain.ConversationEditRejectedProviderFailure
		diagnostic := classify(cause)
		classified = storedEditRejection{
			message: diagnostic.Error(),
			cause:   ErrEditDeliveryRejected,
		}
	}
	return s.persistRejectedEditDelivery(
		ctx, conversationID, clientMessageID, EditMessageResult{}, kind, classified)
}

func (s *Service) persistRejectedEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
	result EditMessageResult,
	kind domain.ConversationEditRejectionKind,
	cause error,
) (EditMessageResult, error) {
	if err := s.store.RejectEditDelivery(
		context.WithoutCancel(ctx), conversationID, clientMessageID,
		kind, cause.Error(), s.now()); err != nil {
		return result, errors.Errorf("%w: persist rejected result: %w",
			ErrEditDeliveryUncertain, err)
	}
	return result, cause
}

// ActivateBranch resumes a durable provider branch in the same worktree and
// swaps controllers without sending a new prompt.
func (s *Service) ActivateBranch(ctx context.Context, id domain.SessionID, branchID string) (string, error) {
	_, release, err := s.workingController(ctx, id)
	if err != nil {
		return "", err
	}
	defer release()
	gate := s.controllerGate(domain.SessionConversationOwner(id))
	if err := gate.lock(ctx); err != nil {
		return "", err
	}
	defer gate.unlock()
	return s.activateBranchLocked(ctx, id, branchID)
}

func (s *Service) activateBranchLocked(ctx context.Context, id domain.SessionID, branchID string) (string, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return "", err
	}
	source, err := s.Controller(id)
	if err != nil {
		return "", err
	}
	branch, err := s.store.ConversationBranch(ctx, source.conversation.ID, branchID)
	if err != nil {
		return "", err
	}
	activeBranch, err := s.store.ConversationBranch(
		ctx, source.conversation.ID, source.conversation.ActiveBranchID)
	if err != nil {
		return "", errors.Errorf("load active conversation branch: %w", err)
	}
	if branch.Active {
		return branch.ID, nil
	}
	cfg, driver, err := s.branchLaunchConfig(ctx, source)
	if err != nil {
		return "", err
	}
	if branch.ProviderBindingID != activeBranch.ProviderBindingID {
		// Provider scopes may differ between approximate siblings, but their
		// durable binding epoch must match. Crossing it could hand an opaque
		// conversation handle to a different adapter/configuration owner.
		return "", ErrBranchProviderMismatch
	}
	if err := source.BeginIdleBranchHandoff(ctx); err != nil {
		return "", err
	}
	abortSource := true
	defer func() {
		if abortSource {
			source.AbortHandoff()
		}
	}()
	operationCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
	defer cancel()
	if err := source.closeForBranchHandoff(operationCtx); err != nil {
		closeErr := errors.Errorf("close source before branch activation: %w", err)
		if source.State() == ports.ChatControllerStopped {
			if restoreErr := s.restoreClosedSourceController(
				operationCtx, id, source, activeBranch, cfg, driver); restoreErr != nil {
				closeErr = errors.Join(closeErr, restoreErr)
			} else {
				abortSource = false
			}
		}
		return "", closeErr
	}
	launchEnv, err := s.prepareBranchControllerEnv(operationCtx, cfg)
	if err != nil {
		if restoreErr := s.restoreClosedSourceController(
			operationCtx, id, source, activeBranch, cfg, driver); restoreErr != nil {
			err = errors.Join(err, restoreErr)
		} else {
			abortSource = false
		}
		return "", err
	}
	provider, err := driver.Resume(operationCtx, ports.ChatResumeConfig{
		SessionID: cfg.SessionID, ProviderConversationID: branch.ProviderConversationID,
		DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Env: launchEnv,
		Model: cfg.Model, Effort: cfg.Effort,
		Permissions: cfg.Permissions, NoFileEdits: cfg.NoFileEdits, SystemPrompt: withHandoffNote(cfg.SystemPrompt, branch.HandoffNote),
		ProviderScopeID:       branch.ProviderScopeID,
		ProviderIDsScoped:     branch.ProviderIDsScoped,
		AdditionalDirectories: cfg.AdditionalDirectories, MCPServers: cfg.MCPServers,
	})
	if err != nil {
		resumeErr := errors.Errorf("resume conversation branch %s: %w", branchID, err)
		if restoreErr := s.restoreClosedSourceController(
			operationCtx, id, source, activeBranch, cfg, driver); restoreErr != nil {
			resumeErr = errors.Join(resumeErr, restoreErr)
		} else {
			abortSource = false
		}
		return "", resumeErr
	}
	generation := s.newID()
	conversation := source.conversation
	conversation.Settings = source.Settings() // as for an edit: the live settings
	conversation.ActiveBranchID = branch.ID
	replacement := newController(id, source.owner(), conversation, generation, source.harness, source.workspacePath, provider, s.store, s.activity, s.log, s.newID, s.now, s.onAccountChanged, s.recheckAccount, s.prChanged, s.onInterrupt, s.prCreated, s.onCodexCapacityChanged, s.runQueuedSwitch, s.reader)
	replacement.artifactDir, replacement.dataDir = source.artifactDir, source.dataDir
	replacement.artifactTurns = source.artifactTurns
	replacement.workspaceDir = source.workspaceDir
	replacement.turnsDispatched = source.turnsDispatched
	replacement.queuedDeliveryCheck = source.queuedDeliveryCheck
	replacement.telemetry = source.telemetry
	replacement.onUsageLimitResetMissing = source.onUsageLimitResetMissing
	replacement.onTurnFinished = source.onTurnFinished
	replacement.onChatDelta = func(delta domain.ChatDeltaEvent) { s.notifyChatDelta(replacement, delta) }
	replacement.onUrgentWrite = s.notifyUrgentWrite
	if err := s.store.ActivateConversationBranch(operationCtx, id, conversation.ID, branch.ID,
		branch.ProviderConversationID, generation, s.now()); err != nil {
		_ = cleanupUnpublishedConversation(provider, true)
		activateErr := err
		if restoreErr := s.restoreClosedSourceController(
			operationCtx, id, source, activeBranch, cfg, driver); restoreErr != nil {
			activateErr = errors.Join(activateErr, restoreErr)
		} else {
			abortSource = false
		}
		return "", activateErr
	}
	if err := s.installBranchController(operationCtx, id, source, replacement, source.conversation.ActiveBranchID); err != nil {
		return "", err
	}
	abortSource = false
	return branch.ID, nil
}

func (s *Service) branchLaunchConfig(
	ctx context.Context,
	source *Controller,
) (StartConfig, ports.ChatDriver, error) {
	s.mu.RLock()
	cfg, ok := s.startConfigs[source.owner()]
	// Controllers are registered by typed owner. Session history operations still
	// address the worker by session id, so use the source's owner here rather
	// than treating the legacy session index as the authority. In particular, a
	// branch replacement must update the typed entry before the old controller's
	// cleanup goroutine runs, otherwise that goroutine can remove the new
	// session controller.
	current := s.ownerControllers[source.owner()]
	s.mu.RUnlock()
	if !ok || current != source {
		return StartConfig{}, nil, ErrControllerHandoff
	}
	driver, err := s.drivers.Driver(cfg.Harness)
	if err != nil {
		return StartConfig{}, nil, errors.Errorf("chat driver for %s: %w", cfg.Harness, err)
	}
	// The registered config is what the session was spawned with. A provider a
	// branch launches, or a restored source, continues this conversation, so it
	// runs with the model, effort and approval mode chosen since, as a
	// controller rebuilt after a restart does (#6759).
	launch := cloneStartConfig(cfg)
	applyConversationSettings(&launch, s.releasedSettings(ctx, source))
	return launch, driver, nil
}

func (s *Service) prepareBranchControllerEnv(ctx context.Context, cfg StartConfig) (map[string]string, error) {
	if cfg.PrepareControllerEnv == nil {
		return cloneStartConfig(cfg).Env, nil
	}
	env, err := cfg.PrepareControllerEnv(ctx, cfg.ExpectedControllerOwner)
	if err != nil {
		return nil, errors.Errorf("prepare replacement controller environment: %w", err)
	}
	return env, nil
}

// restoreClosedSourceController reopens the original provider branch when a
// native edit had to release its writer but the replacement could not be kept.
// The new generation fences any late events from the process that was closed.
func (s *Service) restoreClosedSourceController(
	ctx context.Context,
	id domain.SessionID,
	source *Controller,
	branch domain.ConversationBranch,
	cfg StartConfig,
	driver ports.ChatDriver,
) (returnErr error) {
	defer func() {
		if returnErr != nil {
			source.reportFailedBranchHandoff(ctx)
		}
	}()
	recoveryCtx, cancel := context.WithTimeout(
		context.WithoutCancel(ctx), nativeEditHandoffLimit)
	defer cancel()
	// A closed event stream can project "stopped" before host termination
	// succeeds. Preserve any termination error before rotating its credentials.
	if err := source.closeForBranchHandoff(recoveryCtx); err != nil {
		return errors.Errorf("confirm source stopped before failed native edit recovery: %w", err)
	}
	providerConversationID := source.ProviderConversationID()
	launchEnv, err := s.prepareBranchControllerEnv(recoveryCtx, cfg)
	if err != nil {
		return errors.Errorf("rotate source browser capability after failed native edit: %w", err)
	}
	// The source comes back with the settings it had when it stopped, not the
	// ones it was launched with: the user may have changed them since.
	conversation := source.conversation
	conversation.Settings = s.releasedSettings(recoveryCtx, source)
	provider, err := driver.Resume(recoveryCtx, ports.ChatResumeConfig{
		SessionID: cfg.SessionID, ProviderConversationID: providerConversationID,
		// A branch whose agent never answered may have no native session to resume.
		FreshIfMissing: s.branchUnanswered(recoveryCtx, id, conversation.ID, branch),
		DataDir:        cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Env: launchEnv,
		Model: cmp.Or(conversation.Settings.Model, cfg.Model), Effort: conversation.Settings.ReasoningEffort,
		Permissions:           cmp.Or(conversation.Settings.ApprovalMode, cfg.Permissions),
		NoFileEdits:           cfg.NoFileEdits,
		SystemPrompt:          withHandoffNote(cfg.SystemPrompt, branch.HandoffNote),
		ProviderScopeID:       branch.ProviderScopeID,
		ProviderIDsScoped:     branch.ProviderIDsScoped,
		AdditionalDirectories: cfg.AdditionalDirectories, MCPServers: cfg.MCPServers,
	})
	if err != nil {
		return errors.Errorf("resume source after failed native edit: %w", err)
	}
	// A fresh start in place of the missing session has its own id, and the
	// branch must name it before it can be activated.
	if fresh := provider.ProviderConversationID(); fresh != "" && fresh != providerConversationID {
		if rebinder, ok := s.store.(branchProviderRebinder); ok {
			if err := rebinder.RebindUnansweredBranchProvider(recoveryCtx, conversation.ID, branch.ID, providerConversationID, fresh); err != nil {
				_ = provider.Close()
				return errors.Errorf("rebind source after failed native edit: %w", err)
			}
		}
		providerConversationID = fresh
	}
	generation := s.newID()
	conversation.ActiveBranchID = branch.ID
	replacement := newController(
		id, source.owner(), conversation, generation, source.harness, source.workspacePath, provider, s.store, s.activity, s.log, s.newID, s.now, s.onAccountChanged, s.recheckAccount, s.prChanged, s.onInterrupt, s.prCreated, s.onCodexCapacityChanged, s.runQueuedSwitch, s.reader)
	replacement.artifactDir, replacement.dataDir = source.artifactDir, source.dataDir
	replacement.artifactTurns = source.artifactTurns
	replacement.workspaceDir = source.workspaceDir
	replacement.turnsDispatched = source.turnsDispatched
	replacement.queuedDeliveryCheck = source.queuedDeliveryCheck
	replacement.telemetry = source.telemetry
	replacement.onUsageLimitResetMissing = source.onUsageLimitResetMissing
	replacement.onTurnFinished = source.onTurnFinished
	replacement.onChatDelta = func(delta domain.ChatDeltaEvent) { s.notifyChatDelta(replacement, delta) }
	replacement.onUrgentWrite = s.notifyUrgentWrite
	if err := s.store.ActivateConversationBranch(recoveryCtx, id, conversation.ID, branch.ID,
		providerConversationID, generation, s.now()); err != nil {
		_ = provider.Close()
		return errors.Errorf("reactivate source after failed native edit: %w", err)
	}
	if err := s.installBranchController(recoveryCtx, id, source, replacement, branch.ID); err != nil {
		return errors.Errorf("install source after failed native edit: %w", err)
	}
	return nil
}

func (s *Service) installBranchController(
	ctx context.Context,
	id domain.SessionID,
	source, replacement *Controller,
	sourceBranchID string,
) error {
	replacement.start()
	return s.installStartedBranchController(ctx, id, source, replacement, sourceBranchID)
}

// installStartedBranchController publishes a controller whose provider event
// stream is already being consumed. Edit bootstraps use this after recording the
// replacement prompt privately; ordinary branch activation starts and delegates
// through installBranchController above.
func (s *Service) installStartedBranchController(
	ctx context.Context,
	id domain.SessionID,
	source, replacement *Controller,
	sourceBranchID string,
) error {
	owner := source.owner()
	s.mu.Lock()
	if s.ownerControllers[owner] != source {
		s.mu.Unlock()
		_ = replacement.Terminate(ctx)
		if err := s.store.ActivateConversationBranch(ctx, id, source.conversation.ID,
			sourceBranchID, source.ProviderConversationID(), source.generation, s.now()); err != nil {
			return errors.Errorf("restore source branch after controller swap conflict: %w", err)
		}
		return ErrControllerHandoff
	}
	source.prepareBranchHandoffStop()
	s.ownerControllers[owner] = replacement
	// Keep the session index as the backwards-compatible lookup path used by
	// worker chat commands. Review owners never share this index, so replacing a
	// worker controller cannot affect a reviewer controller for the same session.
	if owner.Kind == domain.ConversationOwnerSession {
		s.controllers[id] = replacement
	}
	if cfg, ok := s.startConfigs[owner]; ok {
		// Mirror the owner ActivateConversationBranchSession just made durable,
		// agent-session identity included. A stale field here fails the next
		// credential rotation's ownership fence, so a second edit or activation
		// would report an uncertain delivery and stop the session.
		cfg.ExpectedControllerOwner.Harness = cfg.Harness
		cfg.ExpectedControllerOwner.Mode = domain.SessionModeChat
		cfg.ExpectedControllerOwner.IsTerminated = false
		cfg.ExpectedControllerOwner.RuntimeLaunchID = ""
		cfg.ExpectedControllerOwner.AgentSessionID = replacement.ProviderConversationID()
		cfg.ExpectedControllerOwner.AgentSessionIDLaunchID = ""
		cfg.ExpectedControllerOwner.ProviderConversationID = replacement.ProviderConversationID()
		cfg.ExpectedControllerOwner.ControllerGeneration = replacement.Generation()
		s.startConfigs[owner] = cfg
	}
	s.mu.Unlock()
	if owner.Kind == domain.ConversationOwnerSession {
		s.watchBackgroundTasks(replacement)
		s.publishBackgroundTasksChanged(id)
	}

	go func() {
		replacement.Wait()
		replacement.waitForBranchHandoff()
		s.mu.Lock()
		if current := s.ownerControllers[owner]; current == replacement {
			delete(s.ownerControllers, owner)
			if owner.Kind == domain.ConversationOwnerSession {
				delete(s.controllers, id)
			}
		}
		s.mu.Unlock()
		if owner.Kind == domain.ConversationOwnerSession {
			s.publishBackgroundTasksChanged(id)
		}
	}()
	source.completeBranchHandoff()
	if err := source.closeForBranchHandoff(ctx); err != nil {
		s.log.Error("close source controller after branch swap", "session", id, "error", err)
	}
	return nil
}

// SetTitle names the provider's thread and returns the normalized title.
//
// Nothing is written to AO's rows here. The provider answers, then emits its own
// rename notification, and the projection applies it — so the title AO stores is
// always one the provider confirmed. Writing it optimistically as well would give
// one fact two authors and no way to tell which lost.
func (s *Service) SetTitle(ctx context.Context, id domain.SessionID, title string) (string, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return "", err
	}
	normalized := NormalizeTitle(title)
	if normalized == "" {
		return "", ErrTitleRequired
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return "", err
	}
	defer release()
	if controller.conversation.Scope == domain.ConversationScopeProject {
		return "", ErrOrchestratorRename
	}
	renamer, ok := controller.conv.(ports.ChatRenamer)
	if !ok {
		return "", ErrRenameUnsupported
	}
	if err := renamer.SetTitle(ctx, normalized); err != nil {
		return "", classify(errors.Errorf("set title for %s: %w", id, err))
	}
	if err := controller.applyThreadTitle(ctx, normalized, s.now()); err != nil {
		return "", err
	}
	return normalized, nil
}

// NormalizeTitle reduces a title to the one-line label AO is willing to show.
//
// The rules come from the automatic-semantic-task-titles design: one line, no
// wrapper punctuation, no trailing punctuation, and a hard length bound. They are
// applied to whatever the provider says rather than trusted, because a title is
// model output and arrives with heading markers, surrounding quotes, and full stops
// often enough that a client would otherwise render them.
//
// Over-length input is truncated at a word boundary rather than rejected: the
// provider already accepted the name, and refusing to display a title AO's own
// session is now carrying would leave the two disagreeing.
func NormalizeTitle(raw string) string {
	title := raw
	if idx := strings.IndexAny(title, "\r\n"); idx >= 0 {
		title = title[:idx]
	}
	title = strings.TrimSpace(title)

	// Markdown heading and list markers, which a model reaches for when asked for a
	// title and told nothing else.
	title = strings.TrimLeft(title, "#*->+ \t")
	// Wrapper punctuation, stripped from both ends so a quoted title is not shown
	// quoted and a backticked one is not shown as code.
	title = strings.Trim(title, "\"'`“”‘’ \t")
	title = strings.Join(strings.Fields(title), " ")
	title = strings.TrimRight(title, ".,;:!。 \t")

	if utf8.RuneCountInString(title) > maxTitleRunes {
		title = truncateAtWord(title, maxTitleRunes)
	}
	// A title made entirely of punctuation is not a title.
	if strings.IndexFunc(title, func(r rune) bool {
		return unicode.IsLetter(r) || unicode.IsDigit(r)
	}) < 0 {
		return ""
	}
	return title
}

// truncateAtWord cuts at the last space inside the limit, falling back to a hard cut
// for a language that does not put spaces between words.
func truncateAtWord(title string, limit int) string {
	runes := []rune(title)
	if len(runes) <= limit {
		return title
	}
	cut := string(runes[:limit])
	if idx := strings.LastIndex(cut, " "); idx > 0 {
		return strings.TrimRight(cut[:idx], " ")
	}
	return strings.TrimRight(cut, " ")
}

// Explicit JSON names freeze the durable request identity independently of the
// provider port's Go field names. A later refactor must not turn a safe retry into
// an idempotency conflict after an app upgrade.
type deliveryRequestSettings struct {
	Model    string               `json:"model,omitempty"`
	Effort   string               `json:"effort,omitempty"`
	Approval ports.PermissionMode `json:"approval,omitempty"`
}
