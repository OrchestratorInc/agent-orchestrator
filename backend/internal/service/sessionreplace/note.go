package sessionreplace

import (
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	// maxUserMessages is how many of the last user messages the note keeps.
	maxUserMessages = 5
	// maxMessageRunes cuts one user message.
	maxMessageRunes = 1500
	// maxTaskRunes cuts the original task.
	maxTaskRunes = 3000
	// maxChangedFiles is how many changed files the note lists.
	maxChangedFiles = 30
)

// Claim is a task claim the earlier session holds in the team queue.
type Claim struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	State string `json:"state"`
}

// PR is a pull request the earlier session owns.
type PR struct {
	URL    string `json:"url"`
	Number int    `json:"number"`
	Draft  bool   `json:"draft"`
	Branch string `json:"branch"`
	Target string `json:"target"`
	CI     string `json:"ci"`
	Review string `json:"review"`
}

// NoteInput is all that the handoff note is made from. Every value comes from
// saved data: nothing here needs the earlier agent to run.
type NoteInput struct {
	SessionID     domain.SessionID
	Title         string
	Project       string
	WorkspacePath string
	Branch        string
	OriginalTask  string
	// Turns are the saved turns of the conversation, oldest first.
	Turns        []domain.HandoffTurn
	ChangedFiles []string
	PRs          []PR
	Claims       []Claim
	// ClaimsUnknown is set when the queue could not be read.
	ClaimsUnknown bool
}

// BuildNote writes the first message of the new session.
func BuildNote(in NoteInput) string {
	var b strings.Builder
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = string(in.SessionID)
	}
	b.WriteString("# Handoff note: new session in the same worktree\n\n")
	fmt.Fprintf(&b, "You are a new session. The earlier session \"%s\" (%s) could not resume. ", title, in.SessionID)
	b.WriteString("You work in the same worktree and on the same branch. ")
	b.WriteString("This note comes from saved data only. The earlier agent did not write it. Check the files before you trust it.\n\n")

	b.WriteString("## Work place\n\n")
	if in.Project != "" {
		fmt.Fprintf(&b, "- Project: %s\n", in.Project)
	}
	fmt.Fprintf(&b, "- Worktree: %s\n", in.WorkspacePath)
	fmt.Fprintf(&b, "- Branch: %s\n", in.Branch)
	if len(in.ChangedFiles) == 0 {
		b.WriteString("- Changed files: none found, or git could not read them.\n")
	} else {
		b.WriteString("- Changed files:\n")
		for i, file := range in.ChangedFiles {
			if i == maxChangedFiles {
				fmt.Fprintf(&b, "  - ... and %d more\n", len(in.ChangedFiles)-maxChangedFiles)
				break
			}
			fmt.Fprintf(&b, "  - %s\n", file)
		}
	}

	if task := strings.TrimSpace(in.OriginalTask); task != "" {
		b.WriteString("\n## Original task\n\n")
		b.WriteString(fence(cut(task, maxTaskRunes)))
	}

	messages := lastUserMessages(in.Turns)
	b.WriteString("\n## Last user messages\n\n")
	if len(messages) == 0 {
		b.WriteString("No user message was saved.\n")
	}
	for i, message := range messages {
		fmt.Fprintf(&b, "%d. %s\n", i+1, indent(cut(message, maxMessageRunes)))
	}

	b.WriteString("\n## Open pull requests\n\n")
	if len(in.PRs) == 0 {
		b.WriteString("No open pull request is saved for the earlier session.\n")
	}
	for _, pr := range in.PRs {
		state := []string{}
		if pr.Draft {
			state = append(state, "draft")
		}
		if pr.CI != "" {
			state = append(state, "CI "+pr.CI)
		}
		if pr.Review != "" {
			state = append(state, "review "+pr.Review)
		}
		fmt.Fprintf(&b, "- #%d %s (%s -> %s)", pr.Number, pr.URL, pr.Branch, pr.Target)
		if len(state) > 0 {
			fmt.Fprintf(&b, ": %s", strings.Join(state, ", "))
		}
		b.WriteString("\n")
	}

	b.WriteString("\n## Task claims\n\n")
	switch {
	case in.ClaimsUnknown:
		b.WriteString("The task queue could not be read. Ask the user which tasks the earlier session held.\n")
	case len(in.Claims) == 0:
		b.WriteString("The earlier session holds no task claim.\n")
	default:
		for _, claim := range in.Claims {
			fmt.Fprintf(&b, "- %s %s (%s)\n", claim.ID, claim.Title, claim.State)
		}
		b.WriteString("\nThe earlier session still holds these claims. Do not claim, release, or submit them. Ask the user first. The user decides if the claims move to you.\n")
	}

	b.WriteString("\n## First steps\n\n")
	b.WriteString("1. Read the changed files and the git log of the branch.\n")
	b.WriteString("2. Tell the user what you understand and what you plan to do next.\n")
	b.WriteString("3. Do not push or change a pull request before the user agrees.\n")
	return b.String()
}

// lastUserMessages returns the last user requests of the saved turns, oldest
// first, without empty ones.
func lastUserMessages(turns []domain.HandoffTurn) []string {
	var messages []string
	for _, turn := range turns {
		if text := strings.TrimSpace(turn.UserRequest); text != "" {
			messages = append(messages, text)
		}
	}
	if len(messages) > maxUserMessages {
		messages = messages[len(messages)-maxUserMessages:]
	}
	return messages
}

func cut(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit]) + " [cut]"
}

// indent keeps a multi-line message inside its list item.
func indent(text string) string {
	return strings.ReplaceAll(strings.TrimSpace(text), "\n", "\n   ")
}

// fence puts text in a block whose fence is longer than any run of backticks
// in the text.
func fence(text string) string {
	marker := "```"
	for strings.Contains(text, marker) {
		marker += "`"
	}
	return marker + "\n" + text + "\n" + marker + "\n"
}
