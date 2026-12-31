package needsyou

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
)

type questionField struct {
	Type        any              `json:"type"`
	Enum        []any            `json:"enum"`
	Title       string           `json:"title"`
	Description string           `json:"description"`
	OneOf       []questionChoice `json:"oneOf"`
	Items       struct {
		AnyOf []questionChoice `json:"anyOf"`
	} `json:"items"`
}

type questionChoice struct {
	Title       string `json:"title"`
	Description string `json:"description"`
}

func (f questionField) header() string {
	if f.Title == f.Description || f.Title == "Answer" || strings.HasPrefix(f.Description, f.Title+"\n\n") {
		return ""
	}
	return f.Title
}

// questionFields are a question card's questions, each with its text as the description, without their "Other" fields. A form
// that names its fields another way asks questions when its message is one of them, as Codex's and Cursor's do.
func questionFields(schema json.RawMessage, message string) []questionField {
	var form struct {
		Properties map[string]questionField `json:"properties"`
	}
	if json.Unmarshal(schema, &form) != nil {
		return nil
	}
	fields := form.Properties
	var out []questionField
	for _, scheme := range []struct {
		name  string
		first int
	}{{"question_%d", 0}, {"q%d", 1}} {
		for {
			field, ok := fields[fmt.Sprintf(scheme.name, len(out)+scheme.first)]
			if !ok {
				break
			}
			if field.Description == "" && scheme.first == 0 && fields["question_1"].Title == "" {
				field.Description = message
			}
			out = append(out, field.asked())
		}
		if len(out) > 0 {
			return out
		}
	}
	at := -1
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		if strings.HasPrefix(name, "codex_other_") {
			continue
		}
		field := fields[name].asked()
		if at < 0 && field.Description == message {
			at = len(out)
		}
		out = append(out, field)
	}
	if at < 0 {
		return nil
	}
	first := out[at]
	return slices.Insert(slices.Delete(out, at, at+1), 0, first)
}

func (f questionField) asked() questionField {
	f.Description = cmp.Or(f.Description, f.Title)
	return f
}

// QuestionBody is a question card's questions with their choices.
func QuestionBody(schema json.RawMessage, summary string) string {
	fields := questionFields(schema, summary)
	if len(fields) == 0 {
		return summary
	}
	var lines []string
	for _, field := range fields {
		line := "- " + field.Description
		if header := field.header(); header != "" {
			line = "- " + header + ": " + field.Description
		}
		lines = append(lines, line)
		for _, choice := range append(field.OneOf, field.Items.AnyOf...) {
			option := "  - " + choice.Title
			if choice.Description != "" {
				option += ": " + choice.Description
			}
			lines = append(lines, option)
		}
	}
	return strings.Join(lines, "\n")
}

const maxQuestionTitle = 100

// QuestionTitle is the first question's header, or its first sentence, on one line, and how many more questions the card has.
func QuestionTitle(schema json.RawMessage, summary string) (title string, more int) {
	fields := questionFields(schema, summary)
	if len(fields) == 0 {
		return oneLine(FirstSentence(summary)), 0
	}
	return oneLine(cmp.Or(fields[0].header(), FirstSentence(cmp.Or(fields[0].Description, summary)))), len(fields) - 1
}

func oneLine(text string) string {
	line := []rune(strings.Join(strings.Fields(text), " "))
	if len(line) > maxQuestionTitle {
		return strings.TrimSpace(string(line[:maxQuestionTitle])) + "…"
	}
	return string(line)
}

// NameQuestion is a question card's schema and summary with name applied to each question's text, for QuestionTitle,
// QuestionText and QuestionLine. The first question is chosen before that, since two questions can read the same after it.
func NameQuestion(schema json.RawMessage, summary string, name func(string) string) (json.RawMessage, string) {
	fields := questionFields(schema, summary)
	summary = name(summary)
	if len(fields) == 0 {
		return nil, summary
	}
	named := make(map[string]questionField, len(fields))
	for i, field := range fields {
		field.Title, field.Description = name(field.Title), name(field.Description)
		named[fmt.Sprintf("question_%d", i)] = field
	}
	encoded, err := json.Marshal(map[string]any{"properties": named})
	if err != nil {
		return nil, summary
	}
	return encoded, summary
}

// QuestionLine is a question card as a notification shows it: its title and how many more questions it has.
func QuestionLine(schema json.RawMessage, summary string) string {
	title, more := QuestionTitle(schema, summary)
	if more > 0 {
		return fmt.Sprintf("%s +%d more", title, more)
	}
	return title
}

// QuestionChoices is a question card as a phone's notification shows it: the first question, and when it is the only one its
// numbered choices. replies says that a written reply can answer it: a choice's number or name, or the user's own words.
func QuestionChoices(schema json.RawMessage, summary string, plain func(string) string) (text string, replies bool) {
	fields := questionFields(schema, summary)
	if len(fields) == 0 {
		return plain(summary), false
	}
	text = plain(cmp.Or(fields[0].Description, summary))
	if len(fields) > 1 {
		return fmt.Sprintf("%s +%d more", text, len(fields)-1), false
	}
	choices := slices.Concat(fields[0].OneOf, fields[0].Items.AnyOf)
	numeric := slices.ContainsFunc(choices, func(choice questionChoice) bool {
		return strings.Trim(choice.Title, "0123456789 ") == ""
	})
	for i, choice := range choices {
		mark := fmt.Sprintf("%d.", i+1)
		if numeric {
			mark = "•"
		}
		text += "\n" + mark + " " + strings.Join(strings.Fields(choice.Title), " ")
	}
	return text, len(fields[0].Enum) == 0 && (len(choices) > 0 || fields[0].Type == "string")
}

// QuestionText is a question card's questions without their choices.
func QuestionText(schema json.RawMessage, summary string) string {
	fields := questionFields(schema, summary)
	questions := make([]string, 0, len(fields))
	for _, field := range fields {
		questions = append(questions, field.Description)
	}
	return cmp.Or(strings.TrimSpace(strings.Join(questions, "\n")), summary)
}

var sentenceEnd = regexp.MustCompile(`[.!?]\s|[。！？]|\n`)

// FirstSentence is a text up to the end of its first sentence or line.
func FirstSentence(text string) string {
	text = strings.TrimSpace(text)
	if end := sentenceEnd.FindStringIndex(text); end != nil {
		text = strings.TrimSpace(text[:end[1]])
	}
	return text
}

const maxQuestionNote = 3500

// OpenQuestion is a worker's question that waits for the user. AnswerWith is the tool or command that answers it.
type OpenQuestion struct {
	Worker, Link, AnswerWith string
	Since                    time.Time
	Schema                   json.RawMessage
	Summary                  string
}

const (
	maxOpenQuestions = 10
	maxOpenQuestion  = 800
)

// OpenQuestionsNote goes with the user's message to an orchestrator: the worker questions they were asked, oldest first, so
// it can tell which one the message answers. It is empty when none is open.
func OpenQuestionsNote(open []OpenQuestion) string {
	if len(open) == 0 {
		return ""
	}
	open = slices.Clone(open)
	slices.SortStableFunc(open, func(a, b OpenQuestion) int { return a.Since.Compare(b.Since) })
	var b strings.Builder
	b.WriteString("Worker questions the user was asked, still open. If this message answers one, pass it on:")
	for i, q := range open {
		if i == maxOpenQuestions {
			fmt.Fprintf(&b, "\n\nand %d more", len(open)-i)
			break
		}
		fmt.Fprintf(&b, "\n\n[%s](%s), answer with %s:\n%s", q.Worker, q.Link, q.AnswerWith, clip(QuestionBody(q.Schema, q.Summary), maxOpenQuestion))
	}
	return b.String()
}

func clip(text string, limit int) string {
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit]) + "…"
	}
	return text
}

// QuestionNote is what a worker's question tells its orchestrator when it is woken with it. answerWith is the tool or command that answers it.
func QuestionNote(answerWith string, schema json.RawMessage, summary string) string {
	return fmt.Sprintf("It asks in its own chat:\n%s\n\nAnswer with %s when the answer follows from the task or from what the user said. "+
		"Otherwise leave it: once your turn ends the user is asked in that chat, so do not repeat it. If it is no longer open, the user answered it.", clip(QuestionBody(schema, summary), maxQuestionNote), answerWith)
}
