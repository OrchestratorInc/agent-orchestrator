package acp

import (
	"context"
	"crypto/sha256"
	"fmt"
	"strconv"
	"strings"
	"sync"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const aoInternalReplayMetaKey = "ao.internalReplay"

const historyTurnPrefix = "acp-history-turn:"

var _ ports.ChatInheritedHistory = (*conversation)(nil)

func (d *Driver) replayNativeHistory(ctx context.Context, c *conversation, cfg LaunchConfig, id string) error {
	if d.cfg.NativeHistoryReplay == nil {
		return nil
	}
	updates, available, err := d.cfg.NativeHistoryReplay(ctx, cfg, id)
	if err != nil {
		return err
	}
	if !available {
		return nil
	}
	if len(updates) == 0 {
		return errors.Errorf("%w: empty native replay", ports.ErrChatHistoryUnavailable)
	}
	for _, update := range updates {
		if string(update.SessionId) != id {
			return errors.Errorf("%w: native replay identity mismatch", ports.ErrChatHistoryUnavailable)
		}
	}
	c.beginHistoryReplay(id)
	for _, update := range updates {
		c.captureReplayUpdate(update)
	}
	if err := c.drainAndFinishReplay(ctx); err != nil {
		c.abortHistoryReplay()
		return err
	}
	return nil
}

// refreshableConversation is returned only when the agent advertised
// session/load. Calling session/load again on the already resumed ACP connection
// asks the provider to replay its durable transcript again; it does not start a
// new provider conversation or merely reread historyEvents.
type refreshableConversation struct {
	*conversation
	loadMu      sync.Mutex
	loadRequest acpsdk.LoadSessionRequest
	// closeBeforeReload closes the session before every session/load after the
	// first, for agents that refuse to load a session this connection already
	// holds. See Config.CloseSessionBeforeReload.
	closeBeforeReload bool
	loaded            bool
}

var _ ports.ChatHistoryRefresher = (*refreshableConversation)(nil)

func newRefreshableConversation(
	conversation *conversation,
	request acpsdk.LoadSessionRequest,
) *refreshableConversation {
	return &refreshableConversation{conversation: conversation, loadRequest: request}
}

func (c *refreshableConversation) loadHistory(ctx context.Context) (acpsdk.LoadSessionResponse, error) {
	if err := ctx.Err(); err != nil {
		return acpsdk.LoadSessionResponse{}, err
	}
	c.loadMu.Lock()
	defer c.loadMu.Unlock()
	if err := ctx.Err(); err != nil {
		return acpsdk.LoadSessionResponse{}, err
	}

	if c.loaded && c.closeBeforeReload {
		if _, err := c.conn.CloseSession(ctx, acpsdk.CloseSessionRequest{SessionId: c.loadRequest.SessionId}); err != nil {
			return acpsdk.LoadSessionResponse{}, errors.Errorf("close ACP session before reload: %w", err)
		}
	}
	c.beginHistoryReplay(string(c.loadRequest.SessionId))
	response, err := c.conn.LoadSession(ctx, c.loadRequest)
	if err != nil {
		c.abortHistoryReplay()
		return acpsdk.LoadSessionResponse{}, err
	}
	// The SDK waits for all notifications preceding this response to finish
	// delivery. They are now captured, but not yet normalized.
	if err := c.drainAndFinishReplay(ctx); err != nil {
		c.abortHistoryReplay()
		return acpsdk.LoadSessionResponse{}, err
	}
	c.loaded = true
	return response, nil
}

// captureReplayUpdate also accepts arrivals during normalization. A response
// watermark is a lower bound on delivery, not an exact replay/live boundary.
// As before, history capture stays active until finishHistoryReplay.
func (c *conversation) captureReplayUpdate(params acpsdk.SessionNotification) bool {
	return c.captureReplayUpdateFrom(params, nil)
}

func (c *conversation) captureReplayUpdateFrom(params acpsdk.SessionNotification, eventIndex *int) bool {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	if !c.replaying {
		return false
	}
	c.replayUpdates = append(c.replayUpdates, replayUpdate{params: params, eventIndex: eventIndex})
	return true
}

func (c *conversation) drainAndFinishReplay(ctx context.Context) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		c.replayMu.Lock()
		raw := c.replayUpdates
		c.replayUpdates = nil
		if len(raw) == 0 {
			// Serialize final turn settlement and capture closure with delivery.
			// Only this finalization holds the inbox lock, never a replay batch.
			c.finishHistoryReplay()
			c.replaying = false
			c.replayMu.Unlock()
			return nil
		}
		c.replayMu.Unlock()
		for i := range raw {
			if err := ctx.Err(); err != nil {
				return err
			}
			// SDK handler errors are log-only; preserve that behavior.
			if err := c.processUpdateFrom(raw[i].params, raw[i].eventIndex); err != nil {
				c.log.Warn("failed to handle replayed notification", "err", err)
			}
			raw[i] = replayUpdate{}
		}
	}
}

// RefreshHistory implements ports.ChatHistoryRefresher with a new ACP
// session/load request. Replaying identical provider data is safe because the
// capture regenerates the same stable ProviderEventID values, and the Chat
// projector deduplicates those identities when importing a settled snapshot.
func (c *refreshableConversation) RefreshHistory(ctx context.Context) ([]ports.ChatEvent, error) {
	if _, err := c.loadHistory(ctx); err != nil {
		// When AO's own context ended, the SDK reports that as a synthetic
		// -32603 carrying the context error text. That is AO's deadline, not a
		// provider verdict, so it must not be classified as a provider failure.
		// A provider answer that arrives as the deadline passes keeps its own.
		end := c.endOf(ctx)
		if endedByContext(end, err) {
			return nil, errors.Errorf("refresh ACP session history: %w: %w", end.context, err)
		}
		return nil, normalizeACPLoadError("refresh ACP session history", markAnswered(end, err))
	}
	return c.ReadHistory(ctx)
}

// historyCapture receives the session/update replay produced by ACP session/load.
// ACP deliberately replays a flat stream rather than provider turns, so user
// message ids are the durable boundaries from which AO reconstructs settled turns.
//
// Replay notifications are buffered separately from the normalized history to
// reduce work on the SDK's sequential delivery path. This is an in-memory
// backlog, not transcript pruning or a guarantee against SDK queue overflow.
type historyCapture struct {
	sessionID           string
	events              []ports.ChatEvent
	occurrences         map[string]int
	turnID              string
	turnUserID          string
	turnHasProvider     bool
	pendingUserID       string
	pendingNativeUserID string
	pendingUserText     string
	fallbackID          int
}

// beginHistoryReplay diverts provider events away from the live Events channel.
// The controller has not started consuming yet, and a long transcript can be much
// larger than that channel's bounded live-stream buffer.
func (c *conversation) beginHistoryReplay(sessionID string) {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	c.replaying = true
	c.replayUpdates = nil

	c.mu.Lock()
	c.sessionID = sessionID
	c.activeTurn = ""
	c.resetTurnItemsLocked()
	c.mu.Unlock()

	c.historyMu.Lock()
	c.history = &historyCapture{
		sessionID:   sessionID,
		occurrences: make(map[string]int),
	}
	c.historyEvents = nil
	c.historyErr = nil
	c.historyLoaded = false
	c.historyMu.Unlock()
}

func (c *conversation) abortHistoryReplay() {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	c.replaying = false
	c.replayUpdates = nil

	c.historyMu.Lock()
	c.history = nil
	c.historyEvents = nil
	c.historyErr = nil
	c.historyLoaded = false
	c.historyMu.Unlock()

	c.mu.Lock()
	c.activeTurn = ""
	c.mu.Unlock()
}

// finishHistoryReplay closes the capture without inventing an outcome for its
// final turn. ACP session/load guarantees only that all stored entries were
// replayed; it does not report their terminal outcomes. Recovered is the shared
// terminal state for that evidence gap; service reconciliation replaces it with
// AO's known completed/interrupted/failed result when a durable turn matches.
func (c *conversation) finishHistoryReplay() {
	c.historyMu.Lock()
	hasTail := c.history != nil && c.history.turnID != ""
	c.historyMu.Unlock()

	if hasTail {
		c.finishHistoryTurn(domain.TurnStateRecovered)
	}

	c.historyMu.Lock()
	if c.history != nil {
		events := append([]ports.ChatEvent(nil), c.history.events...)
		if c.historyReconciler != nil {
			events = c.historyReconciler(events)
		}
		c.historyEvents = events
		c.historyErr = nil
		c.historyLoaded = true
	}
	c.history = nil
	c.historyMu.Unlock()

	c.mu.Lock()
	c.activeTurn = ""
	c.mu.Unlock()
}

// ReadHistory implements ports.ChatHistoryReader. session/load already performed
// the provider I/O during Resume; this method only hands its normalized replay to
// the controller before live event consumption begins.
func (c *conversation) ReadHistory(ctx context.Context) ([]ports.ChatEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c.historyMu.Lock()
	defer c.historyMu.Unlock()
	if !c.historyLoaded {
		return nil, errors.Errorf("%w: ACP session/resume does not replay prior updates; session/load is required",
			ports.ErrChatHistoryUnavailable)
	}
	if c.historyErr != nil {
		return nil, c.historyErr
	}
	return append([]ports.ChatEvent(nil), c.historyEvents...), nil
}

// prepareHistoryUpdate handles the one replay notification that the ordinary live
// path intentionally ignores: user_message_chunk. For all other replay updates it
// establishes the reconstructed turn, then lets SessionUpdate's existing ACP -> AO
// normalization run unchanged.
func (c *conversation) prepareHistoryUpdate(update acpsdk.SessionUpdate) bool {
	if !c.historyReplayActive() {
		return false
	}
	if update.UserMessageChunk != nil {
		c.captureHistoryUserChunk(update.UserMessageChunk)
		return true
	}

	c.flushHistoryUserMessage()
	if seed, needsTurn := historyUpdateTurnSeed(update); needsTurn {
		c.ensureHistoryTurn(seed)
		c.historyMu.Lock()
		if c.history != nil && c.history.turnID != "" {
			c.history.turnHasProvider = true
		}
		c.historyMu.Unlock()
	}
	return false
}

func (c *conversation) historyReplayActive() bool {
	c.historyMu.Lock()
	defer c.historyMu.Unlock()
	return c.history != nil
}

func (c *conversation) captureHistoryUserChunk(chunk *acpsdk.SessionUpdateUserMessageChunk) {
	text := historicalUserContent(chunk.Content)
	if c.historyNotice != nil && c.historyNotice(text) {
		return
	}
	messageID := ""
	if chunk.MessageId != nil {
		messageID = strings.TrimSpace(*chunk.MessageId)
	}
	nativeID := messageID

	c.historyMu.Lock()
	if c.history == nil {
		c.historyMu.Unlock()
		return
	}
	if messageID == "" {
		if c.historyUserChunkIsMessage {
			c.history.fallbackID++
			messageID = fmt.Sprintf("user-%d", c.history.fallbackID)
		} else if c.history.pendingUserID != "" {
			messageID = c.history.pendingUserID
		} else if c.history.turnUserID != "" && c.history.pendingUserText == "" && !c.history.turnHasProvider {
			// An absent message id cannot describe a reliable boundary. Keep
			// contiguous chunks together; conforming agents (including Claude) send
			// stable UUIDs, so this is only a compatibility fallback. Once the agent
			// has answered, the next user chunk is a new prompt: merging id-less
			// turns broke every checkpoint match on a Terminal to Chat switch.
			messageID = c.history.turnUserID
		} else {
			c.history.fallbackID++
			messageID = fmt.Sprintf("user-%d", c.history.fallbackID)
		}
	}
	finishPrevious := c.history.turnID != "" && c.history.turnUserID != messageID
	startTurn := c.history.turnID == ""
	c.historyMu.Unlock()

	if finishPrevious {
		c.finishHistoryTurn(domain.TurnStateRecovered)
		startTurn = true
	}
	if startTurn {
		c.startHistoryTurn(messageID)
	}

	c.historyMu.Lock()
	if c.history != nil {
		c.history.pendingUserID = messageID
		c.history.pendingNativeUserID = nativeID
		c.history.pendingUserText += text
	}
	c.historyMu.Unlock()
}

func (c *conversation) startHistoryTurn(userID string) {
	c.historyMu.Lock()
	if c.history == nil || c.history.turnID != "" {
		c.historyMu.Unlock()
		return
	}
	namespace := c.providerScopeID
	var turnID string
	if namespace == "" {
		turnID = legacyHistoryTurnID(c.history.sessionID, userID)
	} else {
		turnID = historyTurnID(namespace, userID)
	}
	c.history.turnID = turnID
	c.history.turnUserID = userID
	c.history.turnHasProvider = false
	c.historyMu.Unlock()

	c.resetHistoryItems(turnID)
	c.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turnID})
}

func historyTurnID(namespace, userID string) string {
	return historyTurnPrefix + lengthPrefixedTuple(namespace, userID)
}

func legacyHistoryTurnID(sessionID, userID string) string {
	return historyTurnPrefix + sessionID + ":" + userID
}

// InheritedHistory covers the same provider session back in a new scope: only the scope in its ids differs.
func (c *conversation) InheritedHistory(_ context.Context, ancestor domain.ConversationBranch, events []ports.ChatEvent) ([]ports.ChatEvent, error) {
	sessionID := c.ProviderConversationID()
	if sessionID == "" || ancestor.ProviderConversationID != sessionID {
		return nil, nil
	}
	previous := conversation{providerScopeID: ancestor.ProviderScopeID}
	mapped := append([]ports.ChatEvent(nil), events...)
	for i := range mapped {
		if item, ok := c.legacyProviderItemAlias(mapped[i].ProviderItemID); ok {
			mapped[i].ProviderItemID = previous.providerItemID(item)
		}
		turn, ok := decodeLengthPrefixedTuple(strings.TrimPrefix(mapped[i].ProviderTurnID, historyTurnPrefix), 2)
		if !ok || turn[0] != c.providerScopeID {
			continue
		}
		if ancestor.ProviderScopeID == "" {
			mapped[i].ProviderTurnID = legacyHistoryTurnID(sessionID, turn[1])
		} else {
			mapped[i].ProviderTurnID = historyTurnID(ancestor.ProviderScopeID, turn[1])
		}
	}
	return mapped, nil
}

func (c *conversation) ensureHistoryTurn(seed string) {
	c.historyMu.Lock()
	if c.history == nil || c.history.turnID != "" {
		c.historyMu.Unlock()
		return
	}
	if seed == "" {
		c.history.fallbackID++
		seed = fmt.Sprintf("provider-%d", c.history.fallbackID)
	}
	c.historyMu.Unlock()
	c.startHistoryTurn(seed)
}

func (c *conversation) flushHistoryUserMessage() {
	c.historyMu.Lock()
	if c.history == nil || c.history.pendingUserID == "" {
		c.historyMu.Unlock()
		return
	}
	turnID := c.history.turnID
	messageID := c.history.pendingUserID
	nativeID := c.history.pendingNativeUserID
	text := c.history.pendingUserText
	c.history.pendingUserID = ""
	c.history.pendingNativeUserID = ""
	c.history.pendingUserText = ""
	c.historyMu.Unlock()

	if strings.TrimSpace(text) == "" {
		return
	}
	c.emit(ports.ChatEvent{
		Kind:                ports.ChatEventUserMessageCompleted,
		NativeUserMessageID: nativeID,
		ProviderTurnID:      turnID,
		ProviderItemID:      c.providerItemID(messageID),
		ClientMessageID:     c.providerItemID(messageID),
		Text:                text,
	})
}

func (c *conversation) finishHistoryTurn(state domain.TurnState) {
	c.flushHistoryUserMessage()

	c.historyMu.Lock()
	if c.history == nil || c.history.turnID == "" {
		c.historyMu.Unlock()
		return
	}
	turnID := c.history.turnID
	c.historyMu.Unlock()

	c.settleOpenItems(turnID, nil, state)
	if state != "" {
		c.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: turnID,
			TurnState:      state,
		})
	}

	c.historyMu.Lock()
	if c.history != nil && c.history.turnID == turnID {
		c.history.turnID = ""
		c.history.turnUserID = ""
		c.history.turnHasProvider = false
		c.history.pendingUserID = ""
		c.history.pendingUserText = ""
	}
	c.historyMu.Unlock()
	c.resetHistoryItems("")
}

func (c *conversation) resetHistoryItems(turnID string) {
	c.mu.Lock()
	c.activeTurn = turnID
	c.resetTurnItemsLocked()
	c.mu.Unlock()
}

// captureHistoryEvent gives replayed updates stable identities and keeps them out
// of the live stream. The occurrence count distinguishes streamed chunks belonging
// to the same provider item while remaining stable across an identical replay.
func (c *conversation) captureHistoryEvent(event ports.ChatEvent) bool {
	c.historyMu.Lock()
	defer c.historyMu.Unlock()
	return c.captureHistoryEventLocked(event)
}

// captureHistoryEventLocked is captureHistoryEvent for a caller that holds
// historyMu.
func (c *conversation) captureHistoryEventLocked(event ports.ChatEvent) bool {
	if c.history == nil {
		return false
	}
	if alias, ok := c.legacyProviderItemAlias(event.ProviderItemID); ok {
		event.ProviderItemAliases = append(event.ProviderItemAliases, alias)
	}
	if event.ProviderEventID == "" {
		namespace := c.providerScopeID
		if namespace == "" {
			namespace = c.history.sessionID
		}
		var base string
		if c.providerScopeID == "" {
			// Deployed ACP histories used this delimiter encoding before durable
			// provider scopes existed. Keep it only for migrated unscoped roots so
			// their replay event identities remain stable across the upgrade. Every
			// newly created root and provider boundary uses the injective form below.
			base = strings.Join([]string{
				namespace,
				string(event.Kind),
				event.ProviderTurnID,
				event.ProviderItemID,
				event.ClientMessageID,
				event.RequestID,
			}, "\x00")
		} else {
			base = lengthPrefixedTuple(
				namespace,
				string(event.Kind),
				event.ProviderTurnID,
				event.ProviderItemID,
				event.ClientMessageID,
				event.RequestID,
			)
		}
		occurrence := c.history.occurrences[base]
		c.history.occurrences[base] = occurrence + 1
		digestInput := lengthPrefixedTuple(base, strconv.Itoa(occurrence))
		if c.providerScopeID == "" {
			digestInput = fmt.Sprintf("%s\x00%d", base, occurrence)
		}
		digest := sha256.Sum256([]byte(digestInput))
		event.ProviderEventID = fmt.Sprintf("acp-history:%x", digest)
	}
	c.history.events = append(c.history.events, event)
	return true
}

func historyUpdateTurnSeed(update acpsdk.SessionUpdate) (string, bool) {
	switch {
	case update.AgentMessageChunk != nil:
		return optionalMessageID(update.AgentMessageChunk.MessageId), true
	case update.AgentThoughtChunk != nil:
		return optionalMessageID(update.AgentThoughtChunk.MessageId), true
	case update.ToolCall != nil:
		return string(update.ToolCall.ToolCallId), true
	case update.ToolCallUpdate != nil:
		return string(update.ToolCallUpdate.ToolCallId), true
	case update.Plan != nil:
		return "plan", true
	default:
		return "", false
	}
}

func optionalMessageID(id *string) string {
	if id == nil {
		return ""
	}
	return strings.TrimSpace(*id)
}

const (
	standingOpen  = "<ao-standing-instructions>"
	standingClose = "</ao-standing-instructions>"
)

// StandingInstructionsBlock carries AO's standing instructions as prompt text;
// history drops it again from a replayed first message.
func StandingInstructionsBlock(text string) acpsdk.ContentBlock {
	return acpsdk.TextBlock(standingOpen + "\n" + strings.ReplaceAll(text, standingClose, "") + "\n" + standingClose)
}

// providerTitle drops AO's standing instructions from a title the agent sent.
// An agent that titles a chat from its first prompt (Hermes takes the first
// line) sees the instructions block before the user's text, so its title is
// the opening tag. What follows the block is the user's text; a title that is
// only the block, or cut off inside it, is no title and the rename is skipped.
func providerTitle(title string) (string, bool) {
	trimmed := strings.TrimSpace(title)
	if strings.HasPrefix(trimmed, "<ao-") && strings.HasPrefix(standingOpen, trimmed) {
		return "", false // the opening tag itself, cut short
	}
	if !strings.HasPrefix(trimmed, standingOpen) {
		return title, true
	}
	_, rest, ok := strings.Cut(trimmed, standingClose)
	rest = strings.TrimSpace(rest)
	return rest, ok && rest != ""
}

const (
	plainStandingOpen  = "Standing instructions from Agent Orchestrator. Follow them for this whole session:\n<ao_standing_instructions>"
	plainStandingClose = "</ao_standing_instructions>"
)

// PlainStandingInstructionsBlock carries AO's standing instructions behind a
// lead sentence, for agents that follow them only when introduced that way
// (Antigravity, DeepSeek Harness). History drops it from a replayed first
// message just like StandingInstructionsBlock.
func PlainStandingInstructionsBlock(text string) acpsdk.ContentBlock {
	return acpsdk.TextBlock(plainStandingOpen + "\n" + strings.ReplaceAll(text, plainStandingClose, "") + "\n" + plainStandingClose)
}

func historicalUserContent(content acpsdk.ContentBlock) string {
	switch {
	case content.Text != nil:
		text := content.Text.Text
		for _, block := range [][2]string{{standingOpen, standingClose}, {plainStandingOpen, plainStandingClose}} {
			if _, rest, ok := strings.Cut(text, block[1]); ok && strings.HasPrefix(text, block[0]) {
				return strings.TrimLeft(rest, "\n")
			}
		}
		return text
	case content.Image != nil:
		return "[Image]"
	case content.Audio != nil:
		return "[Audio]"
	case content.ResourceLink != nil:
		return fmt.Sprintf("[File: %s]", content.ResourceLink.Name)
	case content.Resource != nil:
		if isInternalReplayResource(content.Resource) {
			return ""
		}
		return "[Embedded context]"
	default:
		return ""
	}
}

func isInternalReplayResource(content *acpsdk.ContentBlockResource) bool {
	resource := content.Resource
	if text := resource.TextResourceContents; text != nil {
		internal, _ := text.Meta[aoInternalReplayMetaKey].(bool)
		return internal && text.Uri == ports.ChatInternalReplayResourceURI
	}
	if blob := resource.BlobResourceContents; blob != nil {
		internal, _ := blob.Meta[aoInternalReplayMetaKey].(bool)
		return internal && blob.Uri == ports.ChatInternalReplayResourceURI
	}
	return false
}
