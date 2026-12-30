// Package needsyou decides what waits for the user in an orchestrator's project and when they have dealt with it. The daemon
// and Orchestrator Cloud read the facts from their own stores and share these rules.
package needsyou

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// QuestionWait is how long an orchestrator has to answer its worker's question before the user is asked.
const QuestionWait = 3 * time.Minute

// AnswerPrefix starts the client ID of the message an answered question card is sent as.
const AnswerPrefix = "input-answer:"

// Item is what ties an orchestrator's messages to one thing that waits for the user.
type Item struct {
	// Since is when it began to wait, or zero when that is not known.
	Since time.Time
	// Source is the news that wakes the orchestrator about it, as News names it.
	Source string
	// PRLinks and WorkerLink are how a message names it. A message that also names one of WorkerPRs is about the PR.
	PRLinks    []string
	WorkerLink string
	WorkerPRs  []string
	// Others are when the worker's other items waited that only its link names. SettledAt is zero while one still waits.
	Others []SettledInteraction
	// Undismissed is set for one no message clears: a question or a permission request waits until it is answered or withdrawn.
	Undismissed bool
}

// News is what woke an orchestrator in a turn.
type News struct {
	TurnID string
	Source string
}

// SettledInteraction is when an approval or question that no longer waits opened and settled.
type SettledInteraction struct {
	CreatedAt time.Time
	SettledAt time.Time
}

// ChatEntry is a message in a chat, as far as telling what the user replied or reacted to needs it.
type ChatEntry struct {
	ID string
	// TurnID is the turn that answers it. QueuedTurnID is the one it was sent in, when that joined another.
	TurnID       string
	QueuedTurnID string
	Running      bool
	// OffBranch is set for one that an edit or a branch switch took out of the chat.
	OffBranch bool
	Sequence  int64
	CreatedAt time.Time
	Author    ChatEntryAuthor
	// ClientID names one message of the user in every place it is stored.
	ClientID string
	// Links is an orchestrator's text when it may hold a link.
	Links string
	// Quotes are the messages a user's message replies or reacts to.
	Quotes []string
}

// ChatEntryAuthor is who a chat entry is from.
type ChatEntryAuthor string

// Chat entry authors. A told entry is one an orchestrator's wake left for the user; Orchestrator's own prompts are system.
const (
	ChatEntryUser   ChatEntryAuthor = "user"
	ChatEntryAgent  ChatEntryAuthor = "agent"
	ChatEntryTold   ChatEntryAuthor = "told"
	ChatEntrySystem ChatEntryAuthor = "system"
)

// Chat is an orchestrator's chat as far as it says what the user dealt with.
type Chat struct {
	entries []ChatEntry
	// sources are the news each of the orchestrator's own turns was woken with.
	sources map[string]map[string]bool
	// userFrom is where the user's own message first joined a turn.
	userFrom map[string]int64
	running  map[string]bool
	// kept is the last thing a turn said before the user joined it, by turn, when nothing answered them: the chat shows it once the turn ends.
	kept map[string]string
}

// NewChat reads entries, oldest first, with the news each turn was woken with.
func NewChat(entries []ChatEntry, news []News) Chat {
	c := Chat{sources: map[string]map[string]bool{}, userFrom: map[string]int64{}, running: map[string]bool{}, kept: map[string]string{}}
	joined := map[string]string{}
	sent := map[string]bool{}
	// A queued message sent into a running turn is stored twice: it answers what was there when written, and joins the turn at its last copy.
	joinedAt := map[string]int64{}
	for _, e := range entries {
		if e.Author == ChatEntryUser && e.ClientID != "" {
			joinedAt[e.ClientID] = e.Sequence
		}
	}
	for _, e := range entries {
		if e.QueuedTurnID != "" {
			joined[e.QueuedTurnID] = e.TurnID
		}
		if e.Running {
			c.running[e.TurnID] = true
		}
		if e.Author == ChatEntryUser {
			if _, ok := c.userFrom[e.TurnID]; !ok && e.TurnID != "" && (e.ClientID == "" || e.Sequence == joinedAt[e.ClientID]) {
				c.userFrom[e.TurnID] = e.Sequence
			}
			if e.ClientID != "" && sent[e.ClientID] {
				continue
			}
			sent[e.ClientID] = true
		}
		c.entries = append(c.entries, e)
	}
	c.keepUnanswered()
	add := func(turn, source string) {
		if turn == "" {
			return
		}
		turn = cmp.Or(joined[turn], turn)
		if c.sources[turn] == nil {
			c.sources[turn] = map[string]bool{}
		}
		c.sources[turn][source] = true
	}
	for _, n := range news {
		add(n.TurnID, n.Source)
	}
	return c
}

func (c Chat) keepUnanswered() {
	typed, answered := map[string]bool{}, map[string]bool{}
	for _, e := range c.entries {
		from, joined := c.userFrom[e.TurnID]
		switch {
		case !joined || c.running[e.TurnID]:
		case e.Author == ChatEntryUser:
			typed[e.TurnID] = typed[e.TurnID] || !strings.HasPrefix(e.ClientID, AnswerPrefix)
		case e.Author == ChatEntrySystem:
		case e.Sequence > from:
			answered[e.TurnID] = true
		case e.Author == ChatEntryAgent && !isDigest(e):
			c.kept[e.TurnID] = e.ID
		}
	}
	for turn := range c.kept {
		if !typed[turn] || answered[turn] {
			delete(c.kept, turn)
		}
	}
}

func isDigest(e ChatEntry) bool {
	return strings.HasPrefix(strings.TrimSpace(strings.ToLower(e.Links)), orchestratorv2.DigestMarker)
}

// Working reports whether the orchestrator is still in the turn this news woke it for.
func (c Chat) Working(source string) bool {
	for turn := range c.running {
		if source != "" && c.sources[turn][source] {
			return true
		}
	}
	return false
}

// shown reports whether the chat shows an orchestrator's entry. What it writes in a turn it was woken for is hidden until
// the user joins; the daemon tells the rest.
func (c Chat) shown(e ChatEntry) bool {
	if e.Author == ChatEntryTold {
		return true
	}
	if isDigest(e) {
		return false
	}
	from, ok := c.userFrom[e.TurnID]
	return e.Author == ChatEntryAgent && ok && (from < e.Sequence || c.kept[e.TurnID] == e.ID)
}

// about reports whether an orchestrator's entry is surely about the item: it links to it, or nothing else woke its turn.
func (c Chat) about(item Item, e ChatEntry) bool {
	if (e.Author != ChatEntryTold && e.Author != ChatEntryAgent) || !e.CreatedAt.After(item.Since) {
		return false
	}
	if mentions(e.Links, item.PRLinks...) {
		return true
	}
	if item.WorkerLink != "" && mentions(e.Links, item.WorkerLink) && !mentions(e.Links, item.WorkerPRs...) {
		return !slices.ContainsFunc(item.Others, func(other SettledInteraction) bool {
			return other.CreatedAt.Before(e.CreatedAt) && (other.SettledAt.IsZero() || !other.SettledAt.Before(e.CreatedAt))
		})
	}
	_, joined := c.userFrom[e.TurnID]
	news := c.sources[e.TurnID]
	return item.Source != "" && !joined && len(news) == 1 && news[item.Source]
}

// DealtWith reports whether the user replied or reacted to a message about the item, or wrote their next message directly
// after one.
func (c Chat) DealtWith(item Item) bool {
	if item.Undismissed || item.Since.IsZero() {
		return false
	}
	about := map[string]bool{}
	raised := -1
	for i, e := range c.entries {
		if c.about(item, e) {
			about[e.ID] = true
			if raised < 0 && !e.OffBranch && c.shown(e) {
				raised = i
			}
		}
	}
	for _, e := range c.entries {
		if e.Author == ChatEntryUser && slices.ContainsFunc(e.Quotes, func(id string) bool { return about[id] }) {
			return true
		}
	}
	if raised < 0 {
		return false
	}
	first := c.entries[raised]
	after, turn, since, unseen := first.Sequence, first.TurnID, first.CreatedAt, c.kept[first.TurnID] == first.ID
	adjacent := true
	for _, e := range c.entries {
		if e.Sequence <= after || e.OffBranch {
			continue
		}
		if e.Author == ChatEntryUser {
			if !adjacent || (unseen && e.TurnID == turn) || e.CreatedAt.Before(since) || len(e.Quotes) > 0 || strings.HasPrefix(e.ClientID, AnswerPrefix) {
				continue
			}
			return true
		}
		if !c.shown(e) {
			continue
		}
		if about[e.ID] {
			adjacent, turn, since, unseen = true, e.TurnID, e.CreatedAt, c.kept[e.TurnID] == e.ID
		} else if turn == "" || e.TurnID != turn {
			adjacent = false
		}
	}
	return false
}

// mentions reports whether text holds one of the names whole: a PR's number or a session's ID must not go on.
func mentions(text string, names ...string) bool {
	text = strings.ToLower(text)
	for _, name := range names {
		name = strings.ToLower(name)
		for rest := text; name != ""; {
			at := strings.Index(rest, name)
			if at < 0 {
				break
			}
			whole := (at == 0 || strings.Contains(name, "://") || !inName(rest[at-1])) && (at+len(name) == len(rest) || !inName(rest[at+len(name)]))
			if whole {
				return true
			}
			rest = rest[at+len(name):]
		}
	}
	return false
}

func inName(c byte) bool {
	return c == '-' || c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z')
}
