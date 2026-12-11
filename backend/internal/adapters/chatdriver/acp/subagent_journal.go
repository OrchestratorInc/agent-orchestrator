package acp

import (
	"context"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// Subagents an agent records only in its own store.
//
// Some agents (Kimi Code) send nothing of a subagent's work over ACP: only the
// launching tool call and its result. The agent writes the child's steps to
// its own session store as it works. A binding that can read that store
// (SubagentJournal) turns what each child did into ordinary ACP updates tagged
// with their launch (_meta.claudeCode.parentToolUseId, and toolName for a
// report), which this conversation already nests under the launch the way it
// does Claude's.
//
// The store is read while a turn runs, from the first launch the turn makes,
// and once more before the turn settles, so a foreground child's last steps and
// its report file on the turn that launched it.

// SubagentJournal is a binding's knowledge of subagents its agent records only
// in its own store. Launch and Open are required.
type SubagentJournal struct {
	// Launch reports whether a tool call starts a subagent, and the tool name the
	// chat lists as a launch.
	Launch func(title string, rawInput any) (toolName string, ok bool)
	// Open returns a reader of the subagents session starts, for the
	// conversation's launch.
	Open func(cfg LaunchConfig, session string) SubagentJournalReader
}

// SubagentJournalReader reads what an agent recorded of its subagents. It is
// called from one goroutine at a time.
type SubagentJournalReader interface {
	// Read returns, in order, the updates for what the subagents did since the
	// last Read: tool calls, tool call updates and message chunks, each tagged
	// with its launch's tool call id. Reading resumes where it left off.
	Read(ctx context.Context) []acpsdk.SessionUpdate
}

// Variables so tests can shorten them.
var (
	subagentJournalPollEvery = 300 * time.Millisecond
	// subagentJournalDrainFor bounds the drain from the moment the turn starts
	// settling, the running poll's last read included.
	subagentJournalDrainFor = 2 * time.Second
	subagentJournalSettle   = 150 * time.Millisecond
)

// journalFollower is the conversation's reading of its agent's store, created
// on the first launch.
type journalFollower struct {
	reader SubagentJournalReader
	// readMu serializes reads and the updates they file.
	readMu sync.Mutex
	// stop ends the running poll and cancelPoll its read in flight; nil when
	// none runs. Guarded by conversation.mu.
	stop       chan struct{}
	done       chan struct{}
	cancelPoll context.CancelFunc
	// turn is the last turn that launched a child, the only one whose end
	// drains the store. The follower and its reader's offsets outlive it, for
	// the next turn that launches. Guarded by conversation.mu.
	turn string
}

// launchToolName is the chat's launch name for a tool call that starts a
// subagent the agent records in its store, or "".
func (c *conversation) launchToolName(tool *toolState) string {
	if c.subagentJournal == nil {
		return ""
	}
	name, ok := c.subagentJournal.Launch(tool.title, tool.rawInput)
	if !ok {
		return ""
	}
	return name
}

// observeJournalLaunch starts reading the store once a turn launches a
// subagent. Once the turn is settling, drainSubagentJournal does the reading,
// so a launch seen then starts no poll that would outlive the turn.
func (c *conversation) observeJournalLaunch(tool *toolState) {
	if c.launchToolName(tool) == "" {
		return
	}
	c.mu.Lock()
	if c.activeTurn == "" || c.sessionID == "" {
		c.mu.Unlock()
		return
	}
	if c.journal == nil {
		c.journal = &journalFollower{reader: c.subagentJournal.Open(c.journalLaunch, c.sessionID)}
	}
	follower := c.journal
	// The turn's end drains the store, even for a launch seen while it settles.
	follower.turn = c.activeTurn
	if follower.reader == nil || follower.stop != nil || c.settlingTurn == c.activeTurn {
		c.mu.Unlock()
		return
	}
	stop, done := make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	follower.stop, follower.done, follower.cancelPoll = stop, done, cancel
	c.mu.Unlock()
	go func() {
		defer close(done)
		defer cancel()
		ticker := time.NewTicker(subagentJournalPollEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-c.closing:
				return
			case <-ticker.C:
				c.readSubagentJournal(ctx, follower)
			}
		}
	}()
}

// drainSubagentJournal stops the poll and reads the store until it has nothing
// new, so the turn settles with its children's last steps and reports. A turn
// that launched no child skips it. One deadline bounds it all, starting before
// the poll is stopped, so the poll's read in flight counts against it.
func (c *conversation) drainSubagentJournal() {
	ctx, cancel := context.WithTimeout(context.Background(), subagentJournalDrainFor)
	defer cancel()
	c.mu.Lock()
	follower := c.journal
	if follower == nil || follower.reader == nil {
		c.mu.Unlock()
		return
	}
	stop, done, cancelPoll := follower.stop, follower.done, follower.cancelPoll
	follower.stop, follower.done, follower.cancelPoll = nil, nil, nil
	launched := follower.turn != "" && follower.turn == c.activeTurn
	c.mu.Unlock()
	if stop != nil {
		close(stop)
		cancelPoll()
		<-done
	}
	if !launched {
		return
	}
	// The agent writes its store as it goes; a child's last records can land
	// just after the prompt returns. Read until it is quiet, within the bound.
	quiet := 0
	for quiet < 2 && ctx.Err() == nil {
		if c.readSubagentJournal(ctx, follower) {
			quiet = 0
		} else {
			quiet++
		}
		select {
		case <-ctx.Done():
		case <-time.After(subagentJournalSettle):
		}
	}
}

// readSubagentJournal files what is new in the store on the running turn, and
// reports whether there was anything. The read stops when ctx ends.
func (c *conversation) readSubagentJournal(ctx context.Context, follower *journalFollower) bool {
	follower.readMu.Lock()
	defer follower.readMu.Unlock()
	c.mu.Lock()
	session, turn := c.sessionID, c.activeTurn
	c.mu.Unlock()
	if turn == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, subagentJournalDrainFor)
	defer cancel()
	updates := follower.reader.Read(ctx)
	for _, update := range updates {
		if err := c.processUpdate(acpsdk.SessionNotification{SessionId: acpsdk.SessionId(session), Update: update}); err != nil && c.log != nil {
			c.log.Debug("ACP subagent journal update not filed", "error", err)
		}
	}
	return len(updates) > 0
}
