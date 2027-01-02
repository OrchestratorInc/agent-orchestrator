package claudeacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatDriverReconnector = (*checkpointDriver)(nil)
var _ ports.ChatIsolatedForker = (*checkpointDriver)(nil)

type checkpointDriver struct {
	ports.ChatDriver
	plugin claudePlugin
}

// Reconnect forwards to the wrapped driver. Embedding ports.ChatDriver exposes
// only that interface's methods, so without this the startup health check never
// finds a reconnector and marks every live Claude chat as exited.
func (d *checkpointDriver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	reconnector, ok := d.ChatDriver.(ports.ChatDriverReconnector)
	if !ok {
		return nil, ports.ErrChatHostNotRunning
	}
	return reconnector.Reconnect(ctx, cfg)
}

// Embedding ChatDriver otherwise hides the shared ACP driver's optional fork.
func (d *checkpointDriver) ForkIntoHost(ctx context.Context, sourceID, lastTurnID string, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	forker, ok := d.ChatDriver.(ports.ChatIsolatedForker)
	if !ok {
		return nil, ports.ErrChatCapabilityUnavailable
	}
	return forker.ForkIntoHost(ctx, sourceID, lastTurnID, cfg)
}

func (d *checkpointDriver) VerifyNativeCheckpoint(ctx context.Context, request ports.NativeCheckpointRequest) (ports.NativeCheckpointBoundary, error) {
	config, ok := d.plugin.(ports.AgentNativeSessionConfigProvider)
	if !ok {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native config resolver unavailable")
	}
	locator, ok := d.plugin.(ports.AgentTranscriptLocator)
	if !ok {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native transcript locator unavailable")
	}
	dir, err := config.NativeSessionConfigDir(ctx, request.Env)
	if err != nil {
		return ports.NativeCheckpointBoundary{}, err
	}
	path, found, err := locator.LocateTranscript(ctx, ports.NativeSessionRef{NativeSessionID: request.ProviderConversationID, ConfigDir: dir})
	if err != nil {
		return ports.NativeCheckpointBoundary{}, err
	}
	if !found {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native transcript not flushed")
	}
	file, err := os.Open(path)
	if err != nil {
		return ports.NativeCheckpointBoundary{}, err
	}
	defer func() { _ = file.Close() }()
	return verifyCheckpointTranscript(ctx, file, request)
}

// The checkpoint holds at most checkpointRetainedBytes of records after the
// latest compaction, and reads at most checkpointTranscriptBytes in all.
var checkpointRetainedBytes, checkpointTranscriptBytes int64 = 64 << 20, 1 << 30

func checkpointUnsettled(reason string) error {
	return errors.Errorf("claude native checkpoint: %s: %w", reason,
		&ports.ChatHistoryUnsettledError{Dimensions: []ports.ChatHistoryMismatchDimension{ports.ChatHistoryMismatchUnsettledBoundary}})
}

type checkpointRecord struct {
	UUID                  string `json:"uuid"`
	ParentUUID            string `json:"parentUuid"`
	SessionID             string `json:"sessionId"`
	PromptID              string `json:"promptId"`
	Type                  string `json:"type"`
	Subtype               string `json:"subtype"`
	Sidechain             bool   `json:"isSidechain"`
	Meta                  bool   `json:"isMeta"`
	TurnCompanion         bool   `json:"turnCompanion"`
	PreventedContinuation bool   `json:"preventedContinuation"`
	Attachment            struct {
		Type      string          `json:"type"`
		HookEvent string          `json:"hookEvent"`
		Content   json.RawMessage `json:"content"`
		Prompt    json.RawMessage `json:"prompt"`
	} `json:"attachment"`
	Message struct {
		Content    json.RawMessage `json:"content"`
		StopReason string          `json:"stop_reason"`
		Model      string          `json:"model"`
	} `json:"message"`
	CompactMetadata struct {
		PreservedMessages *struct {
			AnchorUUID string   `json:"anchorUuid"`
			UUIDs      []string `json:"uuids"`
		} `json:"preservedMessages"`
		PreservedSegment *struct {
			HeadUUID   string `json:"headUuid"`
			AnchorUUID string `json:"anchorUuid"`
			TailUUID   string `json:"tailUuid"`
		} `json:"preservedSegment"`
	} `json:"compactMetadata"`
}

func (r checkpointRecord) compactBoundary() bool {
	return r.Type == "system" && r.Subtype == "compact_boundary"
}

// followsCompaction reports a record whose parent is a compact_boundary, or
// reaches one only through attachments. Compacting between turns puts the
// summary right under the boundary. Compacting mid-turn first writes the
// instructions, session_context and date attachments (Claude Code 2.1.306 to
// 2.1.318), and the summary hangs under the last of them.
func followsCompaction(records map[string]checkpointRecord, parent string) bool {
	for steps := 0; parent != "" && steps <= len(records); steps++ {
		record, found := records[parent]
		switch {
		case !found:
			return false
		case record.compactBoundary():
			return true
		case record.Type != "attachment":
			return false
		}
		parent = record.ParentUUID
	}
	return false
}

// relinkCompactedTranscript re-parents the messages a compaction kept, the
// way the Agent SDK's getSessionMessages does before Chat replays the session.
// A compact_boundary has no parent, and the summary after it (the anchor)
// starts the visible history. Claude Code keeps the newest messages before the
// boundary and hangs them after the summary at load time. They are never
// rewritten in the append-only log. The walk from the leaf then crosses the
// summary, those messages and the boundary, and ends there, as replay does.
// Boundaries apply in file order, as in the SDK. It returns the last kept
// message for each summary, which ends the chain while nothing follows it.
func relinkCompactedTranscript(records map[string]checkpointRecord, boundaries []string) map[string]string {
	ends := make(map[string]string)
	reparent := func(id, parent string) {
		record := records[id]
		record.ParentUUID = parent
		records[id] = record
	}
	for _, id := range boundaries {
		metadata := records[id].CompactMetadata
		if kept := metadata.PreservedMessages; kept != nil {
			if len(kept.UUIDs) == 0 || slices.ContainsFunc(kept.UUIDs, func(id string) bool { _, found := records[id]; return !found }) {
				continue
			}
			parent := kept.AnchorUUID
			for _, keptID := range kept.UUIDs {
				reparent(keptID, parent)
				parent = keptID
			}
			first, last := kept.UUIDs[0], kept.UUIDs[len(kept.UUIDs)-1]
			ends[kept.AnchorUUID] = last
			for recordID, record := range records {
				if record.ParentUUID == kept.AnchorUUID && recordID != first {
					reparent(recordID, last)
				}
			}
		} else if segment := metadata.PreservedSegment; segment != nil {
			if _, found := records[segment.HeadUUID]; found {
				reparent(segment.HeadUUID, segment.AnchorUUID)
				ends[segment.AnchorUUID] = segment.TailUUID
			}
			for recordID, record := range records {
				if record.ParentUUID == segment.AnchorUUID && recordID != segment.HeadUUID {
					reparent(recordID, segment.TailUUID)
				}
			}
		}
	}
	return ends
}

type checkpointTurn struct {
	promptID, userID, user, assistant string
	complete, notice                  bool
	// interrupted is a turn that ended without an end_turn reply: Esc, whose
	// marker Claude records in the prompt's own cycle, or a turn cut off with
	// the source, such as on a question. Neither fires a Stop.
	interrupted bool
	// carried is the turn a compaction summary starts. The summary keeps the
	// prompt ID of the turn that was running or had just ended. resumed means
	// Claude answered in it after the boundary, so that turn ran on through the
	// compaction. Otherwise it ended before it, and replay cannot show it.
	carried, resumed bool
}

// claudeSyntheticModel names the assistant records Claude Code writes itself
// rather than receiving from the API, such as the "No response requested."
// reply it adds after an interrupt marker when the conversation resumes.
const claudeSyntheticModel = "<synthetic>"

// claudeCompactionSummary opens the summary Claude Code writes as a user
// message when it compacts a conversation that ran out of context.
const claudeCompactionSummary = "This session is being continued from a previous conversation that ran out of context."

// claudeTranscriptNotice reports a note Claude Code writes into its transcript
// as a user message: a background task's <task-notification>, which can carry
// text after its closing tag, the marker for a stopped turn, or a compaction
// summary. Chat never shows any of them as a user message.
// ponytail: replay sees only the text, because getSessionMessages drops the
// record's origin and isCompactSummary flag, so a human prompt that starts the
// same way is skipped too. Reading them from the transcript in the bridge would
// remove the guess.
func claudeTranscriptNotice(text string) bool {
	text = strings.TrimSpace(text)
	return strings.HasPrefix(text, "<task-notification>") ||
		strings.HasPrefix(text, claudeCompactionSummary) ||
		strings.HasPrefix(text, "[Request interrupted by user") && strings.HasSuffix(text, "]")
}

func claudeAgentNotice(text string, meta map[string]any) bool {
	return claudeRemoteControlNotice(text) || claudeMCPServerStatusNotice(meta) || strings.TrimSpace(text) == claudeNoResponse
}

// claudeNoResponse is the reply Claude Code writes itself after a stopped turn, and replays as the agent's.
const claudeNoResponse = "No response requested."

// claudeRemoteControlNotice reports the notice claude-agent-acp sends each time
// it starts Remote Control for a resumed query, as a blockquoted reply chunk.
func claudeRemoteControlNotice(text string) bool {
	return strings.HasPrefix(text, "\n\n> **Remote Control connected:** ") ||
		strings.HasPrefix(text, "\n\n> **Could not start Remote Control:** ")
}

func claudeMCPServerStatusNotice(meta map[string]any) bool {
	claude, _ := meta["claudeCode"].(map[string]any)
	kind, _ := claude["kind"].(string)
	return kind == "mcpServerStatus"
}

func startsWithTerminalClear(chain []checkpointRecord) bool {
	if len(chain) < 2 {
		return false
	}
	caveat, command := chain[0], chain[1]
	if caveat.ParentUUID != "" || caveat.Type != "user" || !caveat.Meta || caveat.PromptID != "" ||
		command.Type != "user" || command.Meta || command.PromptID != "" {
		return false
	}
	var note, text string
	if json.Unmarshal(caveat.Message.Content, &note) != nil || json.Unmarshal(command.Message.Content, &text) != nil {
		return false
	}
	return strings.HasPrefix(note, "<local-command-caveat>") && strings.HasSuffix(note, "</local-command-caveat>") &&
		slices.Equal(strings.Fields(text), []string{
			"<command-name>/clear</command-name>", "<command-message>clear</command-message>", "<command-args></command-args>",
		})
}

// Native logs are append-only graphs, not a list of alternating text messages.
// Follow the last main-chain leaf's parent UUIDs; never use a matching sidechain,
// an earlier repeated answer, or file stability to discharge a hook witness.
func verifyCheckpointTranscript(ctx context.Context, input io.Reader, request ports.NativeCheckpointRequest) (ports.NativeCheckpointBoundary, error) {
	var evidence domain.NativeCheckpointEvidence
	if json.Unmarshal([]byte(request.Evidence), &evidence) != nil || evidence.Invalid ||
		evidence.NativeID != request.ProviderConversationID || len(evidence.Events) == 0 {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("missing or invalid owned observations")
	}
	records := make(map[string]checkpointRecord)
	wantedSubmissions := make(map[string]bool)
	stopped := make(map[string]bool)
	for _, observation := range evidence.Events {
		if observation.Submission && observation.SubmissionID != "" {
			wantedSubmissions[domain.NativeSubmissionContext(observation.SubmissionID)] = true
		}
		if !observation.Submission {
			stopped[observation.PromptID] = true
		}
	}
	leaf := ""
	// position orders main-chain records in the file. Records before the
	// latest compaction boundary are flushed but hidden from replay, so at each
	// boundary they are folded into compacted and dropped, except the messages
	// the compaction kept. Long sessions are the ones that compact, so only the
	// records still held count toward the size bound.
	position := make(map[string]int)
	recordBytes := make(map[string]int64)
	uuids := make(map[string]bool)
	var retainedBytes int64
	var boundaries []string
	compacted := compactedWitnesses{prompts: make(map[string]bool), submissions: make(map[string]bool), boundary: -1}
	limited := &io.LimitedReader{R: input, N: checkpointTranscriptBytes + 1}
	scanner := bufio.NewScanner(limited)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return ports.NativeCheckpointBoundary{}, err
		}
		if len(bytes.TrimSpace(scanner.Bytes())) == 0 {
			continue
		}
		var record checkpointRecord
		if json.Unmarshal(scanner.Bytes(), &record) != nil {
			if limited.N == 0 {
				break // Cut by the read bound, reported below.
			}
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("incomplete native record")
		}
		if record.UUID == "" || record.Sidechain {
			continue
		}
		if record.SessionID != request.ProviderConversationID {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native record identity mismatch")
		}
		if uuids[record.UUID] {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("ambiguous native UUID")
		}
		uuids[record.UUID] = true
		if record.compactBoundary() {
			retainedBytes = compactNativeRecords(records, recordBytes, wantedSubmissions, &compacted, record)
			compacted.boundary = len(uuids)
			boundaries = append(boundaries, record.UUID)
		}
		records[record.UUID] = record
		position[record.UUID] = len(uuids)
		recordBytes[record.UUID] = int64(len(scanner.Bytes()))
		retainedBytes += int64(len(scanner.Bytes()))
		if retainedBytes > checkpointRetainedBytes {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native transcript exceeds readable bounds")
		}
		leaf = record.UUID
	}
	if scanner.Err() != nil || limited.N == 0 {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native transcript exceeds readable bounds")
	}
	if end, found := relinkCompactedTranscript(records, boundaries)[leaf]; found {
		leaf = end
	}
	var chain []checkpointRecord
	seen := make(map[string]bool)
	for leaf != "" {
		record, found := records[leaf]
		if !found && len(chain) > 0 && !uuids[leaf] {
			break
		}
		if !found || seen[leaf] {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("incomplete native ancestry")
		}
		seen[leaf] = true
		chain = append(chain, record)
		leaf = record.ParentUUID
	}
	slices.Reverse(chain)
	if startsWithTerminalClear(chain) {
		chain = chain[2:]
	}
	var turns []checkpointTurn
	submissions := make(map[string]int)
	// Input sent while Claude is mid-turn is written as a queued_command
	// attachment inside that turn, followed by its submission hook, rather
	// than as a new user record. The hook's parent is that queued record, so
	// the pair is bound by ancestry, never by position in the chain.
	queuedTexts := make(map[string]string)
	queuedByUUID := make(map[string]string)
	for _, record := range chain {
		if record.Type == "user" {
			if record.Meta && record.TurnCompanion {
				continue
			}
			if checkpointToolResults(record.Message.Content) {
				// A tool result after an interrupt marker means the turn went on.
				if len(turns) > 0 && turns[len(turns)-1].interrupted {
					turns[len(turns)-1].interrupted = false
					turns[len(turns)-1].complete = false
				}
				continue
			}
			if record.PromptID == "" {
				return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native user has no prompt identity")
			}
			text, err := checkpointContent(record.Message.Content)
			if err != nil {
				return ports.NativeCheckpointBoundary{}, err
			}
			// Replay never shows a note: Claude Code's own notices, or an isMeta
			// record, which getSessionMessages drops. A note inside its prompt's
			// cycle, such as an interrupt marker, adds no turn. One that starts a
			// cycle keeps its prompt for Stop evidence; the boundary skips it.
			notice := record.Meta || claudeTranscriptNotice(text) || claudecode.IsLocalCommandMetadata(text)
			if notice && len(turns) > 0 && turns[len(turns)-1].promptID == record.PromptID {
				// Esc settles the turn it interrupts, whether Claude was replying
				// or running a tool (its tool_use may have no result). Only the
				// exact marker shape counts, as for the terminal interrupt
				// detector; a typed prompt with the same text is a string.
				if !record.Meta && claudecode.IsInterruptMarker(record.Message.Content) {
					turns[len(turns)-1].interrupted = true
					turns[len(turns)-1].complete = true
				}
				continue
			}
			turn := checkpointTurn{promptID: record.PromptID, userID: record.UUID, user: text, notice: notice,
				carried: notice && followsCompaction(records, record.ParentUUID)}
			if !notice && len(turns) > 0 && turns[len(turns)-1].notice && turns[len(turns)-1].promptID == record.PromptID {
				turns[len(turns)-1] = turn
				continue
			}
			turns = append(turns, turn)
			continue
		}
		if len(turns) == 0 {
			continue
		}
		turn := &turns[len(turns)-1]
		switch record.Type {
		case "attachment":
			if record.Attachment.Type == "queued_command" {
				text, err := checkpointContent(record.Attachment.Prompt)
				if err != nil {
					return ports.NativeCheckpointBoundary{}, err
				}
				queuedByUUID[record.UUID] = text
				continue
			}
			if record.Attachment.Type == "hook_additional_context" && record.Attachment.HookEvent == "UserPromptSubmit" {
				var contents []string
				if json.Unmarshal(record.Attachment.Content, &contents) != nil {
					return ports.NativeCheckpointBoundary{}, checkpointUnsettled("invalid native submission attachment")
				}
				for _, content := range contents {
					if !wantedSubmissions[content] {
						continue
					}
					if _, duplicate := submissions[content]; duplicate {
						return ports.NativeCheckpointBoundary{}, checkpointUnsettled("ambiguous native submission attachment")
					}
					submissions[content] = len(turns) - 1
					if queued, ok := queuedByUUID[record.ParentUUID]; ok {
						queuedTexts[content] = queued
					}
				}
			}
		case "assistant":
			if turn.carried && position[record.UUID] > compacted.boundary {
				turn.resumed = true
			}
			if record.Message.Model == claudeSyntheticModel {
				break
			}
			text, err := checkpointContent(record.Message.Content)
			if err != nil {
				return ports.NativeCheckpointBoundary{}, err
			}
			// A real reply after the marker means the turn is running again.
			turn.interrupted = false
			turn.assistant = text
			turn.complete = record.Message.StopReason == "end_turn"
		case "system":
			if record.Subtype == "stop_hook_summary" && record.PreventedContinuation {
				turn.interrupted = false
				turn.complete = false
			}
		}
	}
	if len(turns) == 0 {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("no native user boundary")
	}
	newest := position[turns[len(turns)-1].userID]
	for id, record := range records {
		if !seen[id] && position[id] < newest {
			compacted.fold(record, wantedSubmissions)
		}
	}
	unansweredTail := false
	for i := range turns {
		if !turns[i].complete && !stopped[turns[i].promptID] {
			turns[i].interrupted, turns[i].complete = true, true
			unansweredTail = i == len(turns)-1
		}
	}
	byPrompt := make(map[string]int)
	for i, turn := range turns {
		if _, duplicate := byPrompt[turn.promptID]; duplicate {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("ambiguous native prompt ID")
		}
		byPrompt[turn.promptID] = i
	}
	for _, observation := range evidence.Events {
		if observation.Generation == "" {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("unowned native observation")
		}
		index, found := byPrompt[observation.PromptID]
		if observation.Submission {
			submission := domain.NativeSubmissionContext(observation.SubmissionID)
			index, found = submissions[submission]
			if !found && observation.SubmissionID != "" && compacted.submissions[submission] {
				// Claude flushed this prompt before it compacted, so replay can
				// no longer show it. Nothing about it is still pending.
				continue
			}
			submitted := ""
			if found {
				submitted, _ = claudecode.TypedPrompt(turns[index].user)
				if text, ok := queuedTexts[submission]; ok {
					submitted = text
				}
			}
			if observation.SubmissionID == "" || !found ||
				(!observation.Coordination && !domain.NativeCheckpointTextMatches(observation.Text, submitted)) {
				return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native submission attachment not flushed")
			}
		} else if compacted.prompts[observation.PromptID] && (!found || turns[index].carried && !turns[index].resumed) {
			// Claude flushed this turn before it compacted, and replay cannot show
			// it. A turn that ran on through the compaction is resumed: it is
			// checked below like any other and must still complete.
			continue
		} else if !found {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("observed native prompt not flushed")
		} else if observation.Text != "" && !domain.NativeCheckpointTextMatches(observation.Text, turns[index].assistant) {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("Stop answer does not match its native prompt")
		}
		if !turns[index].complete {
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("observed native turn not completed")
		}
	}
	latest := turns[len(turns)-1]
	if !latest.complete {
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("native tail still pending")
	}
	// Chat replay skips notes, so their output belongs to the turn before.
	owner := len(turns) - 1
	for owner >= 0 && turns[owner].notice {
		owner--
	}
	if owner < 0 {
		if len(boundaries) > 0 {
			// Replay starts at the compaction summary, which Chat skips, so it
			// has no user turn to match until the next prompt.
			return ports.NativeCheckpointBoundary{}, checkpointUnsettled("no native user prompt since compaction")
		}
		return ports.NativeCheckpointBoundary{}, checkpointUnsettled("no native user boundary")
	}
	boundary := ports.NativeCheckpointBoundary{
		UserMessageID: turns[owner].userID, UserText: turns[owner].user,
		AssistantText: latest.assistant, Interrupted: latest.interrupted,
	}
	if unansweredTail {
		return ports.NativeCheckpointBoundary{}, &ports.UnansweredNativeTailError{Boundary: boundary}
	}
	return boundary, nil
}

// compactedWitnesses names the prompts and AO submissions Claude flushed
// before its latest compaction or on a branch it left. Replay cannot show
// them, so an observation of one is settled by the boundary that follows it
// rather than by a turn.
type compactedWitnesses struct {
	prompts, submissions map[string]bool
	// boundary is the latest compaction's file position, or -1.
	boundary int
}

func (c *compactedWitnesses) fold(record checkpointRecord, wanted map[string]bool) {
	switch {
	case record.Type == "user" && record.PromptID != "":
		c.prompts[record.PromptID] = true
	case record.Type == "attachment" && record.Attachment.Type == "hook_additional_context" &&
		record.Attachment.HookEvent == "UserPromptSubmit":
		var contents []string
		if json.Unmarshal(record.Attachment.Content, &contents) != nil {
			return // Unreadable: an observation of it stays unproven.
		}
		for _, content := range contents {
			if wanted[content] {
				c.submissions[content] = true
			}
		}
	}
}

// compactNativeRecords folds every record before boundary into compacted and
// drops it, keeping only the messages the compaction preserved, which replay
// still shows after the summary. It returns the bytes still held.
func compactNativeRecords(records map[string]checkpointRecord, recordBytes map[string]int64, wanted map[string]bool, compacted *compactedWitnesses, boundary checkpointRecord) int64 {
	for _, record := range records {
		compacted.fold(record, wanted)
	}
	keep := make(map[string]bool)
	if kept := boundary.CompactMetadata.PreservedMessages; kept != nil {
		for _, id := range kept.UUIDs {
			keep[id] = true
		}
	} else if segment := boundary.CompactMetadata.PreservedSegment; segment != nil {
		// The segment is the original chain from its head to its tail.
		for id := segment.TailUUID; id != "" && !keep[id]; id = records[id].ParentUUID {
			if _, found := records[id]; !found {
				break
			}
			keep[id] = true
			if id == segment.HeadUUID {
				break
			}
		}
	}
	var retained int64
	for id := range records {
		if keep[id] {
			retained += recordBytes[id]
			continue
		}
		delete(records, id)
		delete(recordBytes, id)
	}
	return retained
}

func checkpointToolResults(raw json.RawMessage) bool {
	var blocks []struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(raw, &blocks) != nil || len(blocks) == 0 {
		return false
	}
	for _, block := range blocks {
		if block.Type != "tool_result" {
			return false
		}
	}
	return true
}

func checkpointContent(raw json.RawMessage) (string, error) {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text, nil
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return "", checkpointUnsettled("unsupported native content")
	}
	var texts []string
	for _, block := range blocks {
		if block.Type == "text" {
			texts = append(texts, block.Text)
		}
	}
	return strings.Join(texts, "\n"), nil
}
