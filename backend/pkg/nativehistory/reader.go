package nativehistory

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

// Message is one visible user or assistant message.
type Message struct {
	Role, Text string
	At         time.Time
}

// Result contains visible messages and native transcript metadata.
type Result struct {
	Messages                         []Message
	CWD, Title                       string
	Last                             time.Time
	Shortened, Prompted, SawMetadata bool
}

// Metadata identifies a native conversation before message admission.
type Metadata struct {
	ID       string
	Subagent bool
}

// Options supplies admission checks and text retention limits.
type Options struct {
	NativeID                     string
	Now                          time.Time
	MaxVisibleBytes, MaxHeldText int
	OmittedText                  string
	OnMetadata                   func(Metadata) error
}

var codexContextPrefixes = []string{"# AGENTS.md instructions", "<environment_context", "<user_instructions", "<INSTRUCTIONS>", "<external_codex_apps_open_page", "<recommended_plugins", "<skill>", "<codex_internal_context", "<turn_aborted"}

// TextBlock is one typed native content block.
type TextBlock struct{ Type, Text string }

// contentText decodes message content straight to its visible text, so large
// tool results are parsed but never retained.
type contentText string

func (c *contentText) UnmarshalJSON(raw []byte) error {
	*c = contentText(VisibleText(raw))
	return nil
}

type record struct {
	Type              string    `json:"type"`
	UUID              string    `json:"uuid"`
	ParentUUID        string    `json:"parentUuid"`
	LogicalParentUUID string    `json:"logicalParentUuid"`
	SessionID         string    `json:"sessionId"`
	CWD               string    `json:"cwd"`
	Timestamp         time.Time `json:"timestamp"`
	Sidechain         bool      `json:"isSidechain"`
	Meta              bool      `json:"isMeta"`
	CompactSummary    bool      `json:"isCompactSummary"`
	Omitted           bool      `json:"aoOmitted"`
	AITitle           string    `json:"aiTitle"`
	CustomTitle       string    `json:"customTitle"`
	Message           struct {
		ID      string      `json:"id"`
		Role    string      `json:"role"`
		Content contentText `json:"content"`
	} `json:"message"`
	Payload struct {
		NumTurns uint64 `json:"num_turns"`

		ID      string          `json:"id"`
		CWD     string          `json:"cwd"`
		Type    string          `json:"type"`
		Role    string          `json:"role"`
		Message string          `json:"message"`
		Content contentText     `json:"content"`
		Source  json.RawMessage `json:"source"`
		Item    struct {
			Type    string      `json:"type"`
			ID      string      `json:"id"`
			Content []TextBlock `json:"content"`
		} `json:"item"`
	} `json:"payload"`
}

// VisibleText decodes visible text from native JSON content.
func VisibleText(content json.RawMessage) string {
	var text string
	if json.Unmarshal(content, &text) == nil {
		return text
	}
	var blocks []TextBlock
	if json.Unmarshal(content, &blocks) != nil {
		return ""
	}
	return BlockText(blocks)
}

// BlockText joins visible text blocks.
func BlockText(blocks []TextBlock) string {
	var parts []string
	for _, b := range blocks {
		switch strings.ToLower(b.Type) {
		case "text", "input_text", "output_text":
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// CodexPrompt removes Codex Desktop's ambient wrapper and drops injected context.
func CodexPrompt(text string) string {
	if i := strings.LastIndex(text, "## My request:"); i >= 0 {
		return strings.TrimSpace(text[i+len("## My request:"):])
	}
	trimmed := strings.TrimSpace(text)
	for _, prefix := range codexContextPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return ""
		}
	}
	return text
}

type tagged struct {
	Message
	kind string
	id   string
}

// claudeNode keeps only display facts, so tool payloads are not retained while walking ancestry.
type claudeNode struct {
	typ, role, id, uuid, parent, logicalParent, cwd, text string
	at                                                    time.Time
	hidden, omitted, dropped                              bool
}

// Read decodes a native JSONL source into visible conversation records.
func Read(ctx context.Context, harness string, source func(func([]byte) error) error, options Options) (Result, error) {
	t := Result{}
	var (
		items       []tagged
		ids         = map[string]int{}
		claude      []claudeNode
		claudeIndex = map[string]int{}
		claudeLeaf  string
		claudeHeld  int // bytes of Claude text held
		claudeFirst = -1
		claudeDrop  int // the oldest node whose text may still be held
		customTitle string
		prompted    bool
		sawMeta     bool
		visible     int
	)
	now := options.Now
	if now.IsZero() {
		now = time.Now()
	}
	add := func(kind, id, role, text string, at time.Time) {
		if role != "user" && role != "assistant" {
			return
		}
		if options.OmittedText != "" && strings.Contains(text, options.OmittedText) {
			t.Shortened, text = true, strings.ReplaceAll(text, options.OmittedText, "")
		}
		if harness == "codex" && role == "user" {
			text = CodexPrompt(text)
		}
		if strings.TrimSpace(text) == "" {
			return
		}
		msg := tagged{Message: Message{Role: role, Text: text, At: at}, kind: kind, id: id}
		if id != "" {
			// Streaming providers rewrite one message under the same id; keep its first position.
			if index, ok := ids[kind+"\x00"+id]; ok {
				if kind == "claude" {
					// Claude writes each content block of one reply as its own record.
					msg.Text, msg.At = items[index].Text+"\n\n"+text, items[index].At
				}
				visible += len(msg.Text) - len(items[index].Text)
				items[index] = msg
				return
			}
			ids[kind+"\x00"+id] = len(items)
		}
		visible += len(text)
		items = append(items, msg)
	}
	reindex := func() {
		visible = 0
		clear(ids)
		for i, item := range items {
			visible += len(item.Text)
			if item.id != "" {
				ids[item.kind+"\x00"+item.id] = i
			}
		}
	}
	trim := func() {
		if harness == "codex" {
			// Budget each message once and keep the typed opening prompt.
			items = codexVisible(items)
		}
		n := len(items)
		if options.MaxVisibleBytes > 0 {
			items = TrimVisible(items, options.MaxVisibleBytes, func(n tagged) string { return n.Text })
		}
		t.Shortened = t.Shortened || len(items) < n
	}
	handle := func(line []byte) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		var r record
		if err := json.Unmarshal(line, &r); err != nil {
			return nil //nolint:nilerr // A torn or foreign record does not hide the rest of the conversation.
		}
		if r.Timestamp.After(t.Last) && r.Timestamp.Before(now.Add(time.Hour)) {
			t.Last = r.Timestamp
		}
		if harness == "claude-code" {
			if r.Sidechain {
				return nil
			}
			// A forked or resumed conversation (--fork-session, older --resume)
			// opens its own file with copies of the ancestor's records, which
			// keep the ancestor's sessionId. They are this conversation's history
			// too; only its own records name it.
			own := r.SessionID == "" || r.SessionID == options.NativeID
			if title := strings.TrimSpace(r.CustomTitle); title != "" && own {
				customTitle = title
			}
			if title := strings.TrimSpace(r.AITitle); title != "" && own {
				t.Title = title
			}
			node := claudeNode{typ: r.Type, role: r.Message.Role, id: r.Message.ID, uuid: r.UUID, parent: r.ParentUUID, logicalParent: r.LogicalParentUUID, cwd: r.CWD, at: r.Timestamp, hidden: r.Meta || r.CompactSummary, omitted: r.Omitted}
			if r.Type == "user" || r.Type == "assistant" {
				node.text = string(r.Message.Content)
			}
			index := len(claude)
			if r.UUID != "" {
				claudeLeaf = r.UUID
				if at, rewritten := claudeIndex[r.UUID]; rewritten {
					index = at
				} else {
					claudeIndex[r.UUID] = index
				}
			}
			if index < len(claude) {
				// Claude rewrites some records in place, for example after a cwd change.
				claudeHeld -= len(claude[index].text)
				claude[index] = node
			} else {
				claude = append(claude, node)
			}
			if claudeFirst < 0 && node.text != "" {
				claudeFirst = index
			}
			if index < claudeDrop && index != claudeFirst {
				claude[index].text, claude[index].dropped = "", node.text != ""
			}
			claudeHeld += len(claude[index].text)
			if options.MaxHeldText > 0 {
				DropOldestHeld(claude, &claudeHeld, &claudeDrop, claudeFirst, func(n *claudeNode) (*string, *bool) { return &n.text, &n.dropped }, options.MaxHeldText)
			}
			return nil
		}
		if r.Omitted && (r.Type == "response_item" || r.Type == "event_msg") {
			t.Shortened = true // The dropped payload may have held visible text.
		}
		switch r.Type {
		case "session_meta":
			if sawMeta {
				return nil // Forks and later segments repeat ancestor metadata.
			}
			sawMeta = true
			var origin map[string]json.RawMessage
			_ = json.Unmarshal(r.Payload.Source, &origin)
			if options.OnMetadata != nil {
				if err := options.OnMetadata(Metadata{ID: r.Payload.ID, Subagent: origin["subagent"] != nil}); err != nil {
					return err
				}
			}
			t.CWD = r.Payload.CWD
		case "response_item":
			if r.Payload.Type == "message" {
				add("response-"+r.Payload.Role, r.Payload.ID, r.Payload.Role, string(r.Payload.Content), r.Timestamp)
			}
		case "event_msg":
			switch r.Payload.Type {
			case "thread_rolled_back":
				if r.Payload.NumTurns > 0 {
					items = codexRollback(items, r.Payload.NumTurns)
					reindex()
				}
			case "user_message":
				add("event-user", "", "user", r.Payload.Message, r.Timestamp)
			case "agent_message":
				add("event-assistant", "", "assistant", r.Payload.Message, r.Timestamp)
			case "item_completed":
				switch r.Payload.Item.Type {
				case "UserMessage":
					add("item-user", r.Payload.Item.ID, "user", BlockText(r.Payload.Item.Content), r.Timestamp)
				case "AgentMessage":
					add("item-assistant", r.Payload.Item.ID, "assistant", BlockText(r.Payload.Item.Content), r.Timestamp)
				}
			}
		}
		if options.MaxVisibleBytes > 0 && visible > 2*options.MaxVisibleBytes {
			trim()
			reindex()
		}
		return nil
	}
	if err := source(handle); err != nil {
		return t, err
	}
	chain := claude
	if claudeLeaf != "" {
		chain = ActiveBranch(claude, claudeIndex, claudeLeaf, func(n claudeNode) string {
			// Compaction starts a new root; its logical parent continues the visible history.
			if _, found := claudeIndex[n.logicalParent]; n.parent == "" && found {
				return n.logicalParent
			}
			return n.parent
		})
	}
	for _, node := range chain {
		if t.CWD == "" {
			t.CWD = node.cwd
		}
		if (node.typ != "user" && node.typ != "assistant") || node.hidden {
			continue
		}
		t.Shortened = t.Shortened || node.omitted || node.dropped
		role := node.role
		if role == "" {
			role = node.typ
		}
		id := node.uuid
		if node.id != "" {
			id = node.id
		}
		text := node.text
		if role == "user" {
			var command bool
			text, command = TypedPrompt(text)
			prompted = prompted || !command && strings.TrimSpace(text) != ""
		}
		add("claude", id, role, text, node.at)
	}
	if customTitle != "" {
		t.Title = customTitle
	}
	if harness == "codex" {
		prompted = true
	}
	trim()
	for _, item := range items {
		t.Messages = append(t.Messages, item.Message)
	}

	t.Prompted, t.SawMetadata = prompted, sawMeta
	return t, nil
}

// ActiveBranch follows parent links back from leaf and returns the branch root
// first, so rewound or abandoned turns are not shown as history. A missing link
// or a cycle ends the walk: a dangling parent must not hide the conversation.
func ActiveBranch[N any](nodes []N, index map[string]int, leaf string, parent func(N) string) []N {
	var chain []N
	visited := map[string]bool{}
	for leaf != "" && !visited[leaf] {
		i, found := index[leaf]
		if !found {
			break
		}
		visited[leaf] = true
		chain = append(chain, nodes[i])
		leaf = parent(nodes[i])
	}
	slices.Reverse(chain)
	return chain
}

// DropOldestHeld clears held text oldest first, as TrimVisible would, until at
// most limit remains, keeping the opening text at index first. drop is
// the oldest node whose text may still be held; fields names a node's text and
// the flag that marks it dropped.
func DropOldestHeld[N any](nodes []N, held, drop *int, first int, fields func(*N) (text *string, dropped *bool), limit int) {
	for ; *held > limit && *drop < len(nodes); *drop++ {
		if text, dropped := fields(&nodes[*drop]); *drop != first && *text != "" {
			*held -= len(*text)
			*text, *dropped = "", true
		}
	}
}

// codexVisible keeps one representation of each message. Codex writes a prompt
// as an event and/or a response item (only events exclude injected context),
// and a reply as a response item and/or an event. Which ones it writes depends
// on the client and version, and a thread continued elsewhere mixes them, so
// the choice is made per run of consecutive same-role messages, one turn's
// prompt or replies: the run's most preferred representation stands for it,
// and a run with no preferred one keeps what it has. Prompts are already
// unwrapped, so running it again changes nothing.
func codexVisible(items []tagged) []tagged {
	preference := map[string]int{
		"event-user": 0, "item-user": 1, "response-user": 2,
		"response-assistant": 0, "event-assistant": 1, "item-assistant": 2,
	}
	out := items[:0]
	for start := 0; start < len(items); {
		end := start + 1
		for end < len(items) && items[end].Role == items[start].Role {
			end++
		}
		best := -1
		for _, item := range items[start:end] {
			if rank, ok := preference[item.kind]; ok && (best < 0 || rank < best) {
				best = rank
			}
		}
		// Writes trail reads, so filtering in place is safe.
		for _, item := range items[start:end] {
			if rank, ok := preference[item.kind]; ok && rank == best {
				out = append(out, item)
			}
		}
		start = end
	}
	return out
}

// Codex rollbacks retract complete user turns, including each turn's replies.
// Collapse duplicate event/response/item representations before counting users.
func codexRollback(items []tagged, turns uint64) []tagged {
	items = codexVisible(items)
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].Role == "user" {
			turns--
			if turns == 0 {
				return items[:i]
			}
		}
	}
	return nil
}

// TrimVisible keeps the opening prompt and the newest messages within budget.
func TrimVisible[T any](items []T, budget int, text func(T) string) []T {
	total := 0
	for _, item := range items {
		total += len(text(item))
	}
	cut := 1
	for len(items)-cut > 1 && total > budget {
		total -= len(text(items[cut]))
		cut++
	}
	if cut == 1 {
		return items
	}
	return slices.Delete(items, 1, cut)
}
