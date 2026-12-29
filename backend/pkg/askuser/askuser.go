// Package askuser is the ask_user tool Orchestrator's "ao" tool server offers
// every agent, on this computer and on AO Cloud: its arguments, the question
// form the chat draws (the same shape as Claude's AskUserQuestion, so the same
// question card shows it), and the answer the agent gets back.
package askuser

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

// ToolName and the limits are the tool's name and how much one call may ask;
// the Status values are a Response's outcomes.
const (
	ToolName     = "ask_user"
	MaxQuestions = 4
	MaxOptions   = 6

	StatusAnswered = "answered"
	StatusSkipped  = "skipped"
	StatusPending  = "pending"
	// StatusNotAsked means a review question was not shown: see Question.ReviewPR.
	StatusNotAsked = "not_asked"

	customAnswerMetaKey = "_askUserQuestionCustomAnswer"
)

// LongWait is how long a call waits for the answer under a harness whose tool
// calls may run that long. ShortWait stays under the 60 s tool-call limit of
// the TypeScript MCP SDK's default, which Cursor and many others keep.
const (
	LongWait  = 100 * time.Second
	ShortWait = 50 * time.Second
)

var longWaitHarnesses = []string{"claude-code", "codex", "agy", "gemini", "qwen", "goose"}

// Wait is how long a call from harness waits for the answer before it reports
// the question still open.
func Wait(harness string) time.Duration {
	if slices.Contains(longWaitHarnesses, harness) {
		return LongWait
	}
	return ShortWait
}

// Description is the tool's description, which tells agents to prefer it.
const Description = "Asks the user one to four questions in a question card in their chat and waits for the answers. " +
	"Use it whenever you need the user to choose or decide, instead of asking in plain text and instead of any question tool of your own. " +
	"Give each question 2 to 4 short options when you can; the user can always write their own answer. Leave options out for an open question. " +
	"It returns the answers. If the user has not answered after a while, it says the question is still open: end your turn then, and the answer arrives as the user's next message."

// Option is one choice a question offers.
type Option struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// Question is one question, with its options when it has any.
type Question struct {
	Question    string   `json:"question"`
	Header      string   `json:"header,omitempty"`
	Options     []Option `json:"options,omitempty"`
	MultiSelect bool     `json:"multiSelect,omitempty"`
	// ReviewPR makes this the question whether to review that pull request, on a host that offers ReviewInputSchema.
	// ReviewAsked says the user already asked for the review.
	ReviewPR    string `json:"reviewPr,omitempty"`
	ReviewAsked bool   `json:"reviewAsked,omitempty"`
}

// Request is the tool's arguments.
type Request struct {
	Questions []Question `json:"questions"`
}

// Answer is the user's answers to one question.
type Answer struct {
	Question string   `json:"question"`
	Answers  []string `json:"answers"`
}

// Response is a call's outcome: answered, skipped, or pending when the user
// has not answered within the wait.
type Response struct {
	Status    string   `json:"status"`
	RequestID string   `json:"requestId,omitempty"`
	Answers   []Answer `json:"answers,omitempty"`
}

// InputSchema is the tool's argument schema.
func InputSchema() map[string]any { return inputSchema(nil) }

// ReviewInputSchema is InputSchema on a computer whose card can offer a review.
func ReviewInputSchema() map[string]any {
	return reviewInputSchema("It is shown only to users who usually review their pull requests.")
}

// CloudReviewInputSchema is ReviewInputSchema in AO Cloud, which doesn't look at how often the user reviews.
func CloudReviewInputSchema() map[string]any {
	return reviewInputSchema("It is not shown for a draft, for a pull request that is reviewed already or will be by itself, or once the user turned the question off.")
}

func reviewInputSchema(shown string) map[string]any {
	return inputSchema(map[string]any{
		"reviewPr": map[string]any{"type": "string", "description": "Only to ask whether to review a pull request, and by which agent: its full URL. " +
			"Ask nothing else in the same call and leave options out. The card shows the agents and models, and starts the review the user picks. " + shown},
		"reviewAsked": map[string]any{"type": "boolean", "description": "With reviewPr: the user already asked for this review, but not by which agent. The card is then always shown."},
	})
}

func inputSchema(extra map[string]any) map[string]any {
	text := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }
	option := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"label":       text("The option as the user sees it, a few words."),
			"description": text("Optional: one short line on what picking it means."),
		},
		"required": []string{"label"},
	}
	fields := map[string]any{
		"question":    text("The full question, ending with a question mark."),
		"header":      text("Optional: a very short label for the question, such as Next step."),
		"options":     map[string]any{"type": "array", "maxItems": MaxOptions, "items": option, "description": "2 to 4 choices. Leave out for an open question."},
		"multiSelect": map[string]any{"type": "boolean", "description": "Let the user pick more than one option."},
	}
	maps.Copy(fields, extra)
	question := map[string]any{"type": "object", "properties": fields, "required": []string{"question"}}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"questions": map[string]any{"type": "array", "minItems": 1, "maxItems": MaxQuestions, "items": question},
		},
		"required": []string{"questions"},
	}
}

// ReviewOptions are a review question's choices where the card can't show the agents and models.
func ReviewOptions() []Option {
	return []Option{{Label: "Review it with my default reviewer"}, {Label: "No review"}}
}

// Validate trims the questions and refuses ones the card cannot show.
func Validate(questions []Question) ([]Question, error) {
	if len(questions) == 0 || len(questions) > MaxQuestions {
		return nil, fmt.Errorf("ask 1 to %d questions", MaxQuestions)
	}
	out := make([]Question, 0, len(questions))
	for index, question := range questions {
		question.Question = strings.TrimSpace(question.Question)
		question.Header = strings.TrimSpace(question.Header)
		if question.Question == "" {
			return nil, fmt.Errorf("question %d has no text", index+1)
		}
		question.ReviewPR = strings.TrimSpace(question.ReviewPR)
		if question.ReviewPR != "" {
			if len(questions) > 1 {
				return nil, errors.New("ask about a review in a call of its own")
			}
			question.Options, question.MultiSelect = ReviewOptions(), false
		}
		if len(question.Options) > MaxOptions {
			return nil, fmt.Errorf("question %d has more than %d options", index+1, MaxOptions)
		}
		seen := map[string]bool{}
		options := make([]Option, 0, len(question.Options))
		for _, option := range question.Options {
			option.Label = strings.TrimSpace(option.Label)
			option.Description = strings.TrimSpace(option.Description)
			if option.Label == "" {
				return nil, fmt.Errorf("question %d has an option with no label", index+1)
			}
			if seen[option.Label] {
				return nil, fmt.Errorf("question %d offers %q twice", index+1, option.Label)
			}
			seen[option.Label] = true
			options = append(options, option)
		}
		question.Options = options
		question.MultiSelect = question.MultiSelect && len(options) > 0
		out = append(out, question)
	}
	return out, nil
}

func fieldID(index int) string { return fmt.Sprintf("question_%d", index) }

// Form is the chat's form for the questions: one question_N field each, with
// its options, and a question_N_custom "Other" field the user can write in.
func Form(questions []Question) (string, map[string]any) {
	properties := map[string]any{}
	required := []string{}
	for index, question := range questions {
		id := fieldID(index)
		title := question.Header
		if title == "" {
			title = question.Question
		}
		property := map[string]any{"type": "string", "title": title, "description": question.Question}
		if len(question.Options) == 0 {
			property["title"] = "Answer"
			required = append(required, id)
			properties[id] = property
			continue
		}
		choices := make([]any, 0, len(question.Options))
		for _, option := range question.Options {
			choice := map[string]any{"const": option.Label, "title": option.Label}
			if option.Description != "" {
				choice["description"] = option.Description
			}
			choices = append(choices, choice)
		}
		if question.MultiSelect {
			property["type"] = "array"
			property["items"] = map[string]any{"anyOf": choices}
		} else {
			property["oneOf"] = choices
		}
		properties[id] = property
		properties[id+"_custom"] = map[string]any{
			"type": "string", "title": "Other",
			"_meta": map[string]any{customAnswerMetaKey: map[string]any{"questionId": id, "isCustomAnswer": true}},
		}
	}
	schema := map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	return questions[0].Question, schema
}

// FormQuestions reads the question texts back from a form's JSON schema.
func FormQuestions(schema []byte) []Question {
	var form struct {
		Properties map[string]struct {
			Description string `json:"description"`
		} `json:"properties"`
	}
	if json.Unmarshal(schema, &form) != nil {
		return nil
	}
	var out []Question
	for index := range MaxQuestions {
		field, ok := form.Properties[fieldID(index)]
		if !ok {
			break
		}
		out = append(out, Question{Question: field.Description})
	}
	return out
}

// Answers reads each question's picks and written answer from the form's content.
func Answers(questions []Question, content map[string]any) []Answer {
	out := make([]Answer, 0, len(questions))
	for index, question := range questions {
		id := fieldID(index)
		given := []string{}
		switch value := content[id].(type) {
		case string:
			given = appendText(given, value)
		case []any:
			for _, item := range value {
				text, _ := item.(string)
				given = appendText(given, text)
			}
		}
		custom, _ := content[id+"_custom"].(string)
		given = appendText(given, custom)
		out = append(out, Answer{Question: question.Question, Answers: given})
	}
	return out
}

func appendText(list []string, text string) []string {
	if text = strings.TrimSpace(text); text != "" {
		return append(list, text)
	}
	return list
}

// MessageText is the answers as the user's next message, for a question the
// agent stopped waiting on: just the answer to one question, a line per
// question for several.
func MessageText(answers []Answer) string {
	if len(answers) == 1 {
		return strings.Join(answers[0].Answers, "; ")
	}
	lines := make([]string, 0, len(answers))
	for _, answer := range answers {
		lines = append(lines, answer.Question+" "+strings.Join(answer.Answers, "; "))
	}
	return strings.Join(lines, "\n")
}

// ResultText is what the tool tells the agent.
func ResultText(response Response) (string, error) {
	switch response.Status {
	case StatusAnswered:
		var b strings.Builder
		b.WriteString("The user answered:")
		for _, answer := range response.Answers {
			given := strings.Join(answer.Answers, "; ")
			if given == "" {
				given = "(no answer)"
			}
			fmt.Fprintf(&b, "\n- %s %s", answer.Question, given)
		}
		return b.String(), nil
	case StatusSkipped:
		return "The user skipped the question. Continue without an answer, or ask in plain text if you cannot.", nil
	case StatusPending:
		return "The user has not answered yet. The question stays open in their chat, and their answer will arrive as their next message. " +
			"End your turn now without repeating the question.", nil
	case StatusNotAsked:
		return "The user was not asked, and nothing was started: this pull request is not ready, is already reviewed or will be by itself, or the user rarely reviews theirs or turned this question off. " +
			"Go on without a review and don't ask in another way.", nil
	default:
		return "", errors.New("the question could not be shown")
	}
}
