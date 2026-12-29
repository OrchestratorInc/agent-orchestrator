// Package secretrequest is the request_secret tool Orchestrator's "ao" tool
// server offers agents, on this computer and on AO Cloud: its arguments, the
// form the chat draws, the private files its values are saved in, and what the
// agent gets back. The agent only ever gets file paths, never a value.
package secretrequest

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ToolName is the tool's name; the Status values are a Response's outcomes.
const (
	ToolName  = "request_secret"
	MaxFields = 8

	StatusSaved     = "saved"
	StatusDeclined  = "declined"
	StatusCancelled = "cancelled"
	StatusPending   = "pending"

	maxTextLength = 2000
	referenceKey  = "onePassword"
)

// Description is the tool's description.
const Description = "Asks the user for a password, API key or other secret in a private card in their chat. " +
	"Use it whenever you need a secret; never ask for one in plain text. Open the card, do not offer to. " +
	"The value stays out of the chat: it is saved in a private file on this computer, and you get the file's path. " +
	"Read the file only inside the command that needs it, for example `gh auth login --with-token < <file>`, and never print it. The file is deleted after 24 hours. " +
	"Ask for one value per input: use `fields` for several, such as an email and a password. " +
	"If the user already pasted a secret in this chat, pass it as `value` to get a file without a card. " +
	"If the user has not answered after a while, it says the card is still open: end your turn then, and the answer arrives as the user's next message."

// Field is one input of a card that asks for several values.
type Field struct {
	Name        string `json:"name"`
	Label       string `json:"label"`
	Placeholder string `json:"placeholder,omitempty"`
	Secret      *bool  `json:"secret,omitempty"`
	Optional    bool   `json:"optional,omitempty"`
}

// Request is the tool's arguments.
type Request struct {
	Label       string  `json:"label"`
	Reason      string  `json:"reason"`
	URL         string  `json:"url,omitempty"`
	Placeholder string  `json:"placeholder,omitempty"`
	Fields      []Field `json:"fields,omitempty"`
	Value       string  `json:"value,omitempty"`
}

// File is one saved value. Name is empty when the card asked for one value.
type File struct {
	Name string `json:"name,omitempty"`
	Path string `json:"path"`
}

// Response is a call's outcome.
type Response struct {
	Status    string `json:"status"`
	RequestID string `json:"requestId,omitempty"`
	Files     []File `json:"files,omitempty"`
}

// InputSchema is the tool's argument schema.
func InputSchema() map[string]any {
	text := func(description string) map[string]any {
		return map[string]any{"type": "string", "description": description}
	}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"label":       text("The card's title, such as GitHub webhook secret."),
			"reason":      text("What it is for and where to find it, in one or two sentences."),
			"url":         text("Optional: the http(s) page where the user gets the value. Shown as a link."),
			"placeholder": text("Optional: the shape of the value, such as ghp_…"),
			"fields": map[string]any{
				"type": "array", "minItems": 1, "maxItems": MaxFields,
				"description": "Several values in one card, such as an email and a password. Leave out for one value.",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"name":        text("Letters, digits and underscores; names the file you get back."),
						"label":       text("The input's label."),
						"placeholder": text("Optional: the shape of the value."),
						"secret":      map[string]any{"type": "boolean", "description": "False shows the value while the user types it, for an email or user name. Default true."},
						"optional":    map[string]any{"type": "boolean", "description": "The user may leave it empty."},
					},
					"required": []string{"name", "label"},
				},
			},
			"value": text("A secret the user already pasted in this chat. It is saved to a file and no card opens."),
		},
		"required": []string{"label", "reason"},
	}
}

var fieldNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

// Validate trims the request and refuses one the card cannot show.
func Validate(request Request) (Request, error) {
	request.Label = strings.TrimSpace(request.Label)
	request.Reason = strings.TrimSpace(request.Reason)
	request.URL = strings.TrimSpace(request.URL)
	if request.Label == "" || request.Reason == "" {
		return Request{}, errors.New("label and reason are required")
	}
	if len(request.Label) > maxTextLength || len(request.Reason) > maxTextLength {
		return Request{}, errors.Errorf("label and reason can hold up to %d characters", maxTextLength)
	}
	if request.URL != "" {
		page, err := url.Parse(request.URL)
		if err != nil || (page.Scheme != "https" && page.Scheme != "http") || page.Host == "" {
			return Request{}, errors.New("url must be an http(s) address")
		}
	}
	if len(request.Fields) > 0 && request.Value != "" {
		return Request{}, errors.New("use fields or value, not both")
	}
	if len(request.Fields) > MaxFields {
		return Request{}, errors.Errorf("ask for up to %d values", MaxFields)
	}
	seen := map[string]bool{}
	fields := make([]Field, 0, len(request.Fields))
	for _, field := range request.Fields {
		field.Label = strings.TrimSpace(field.Label)
		if !fieldNamePattern.MatchString(field.Name) || seen[field.Name] {
			return Request{}, errors.New("each field needs its own name of letters, digits and underscores")
		}
		if field.Label == "" || len(field.Label) > maxTextLength {
			return Request{}, errors.Errorf("field %s needs a label", field.Name)
		}
		seen[field.Name] = true
		fields = append(fields, field)
	}
	request.Fields = fields
	return request, nil
}

func (r Request) inputs() []Field {
	if len(r.Fields) > 0 {
		return r.Fields
	}
	return []Field{{Label: r.Label, Placeholder: r.Placeholder}}
}

func inputID(index int) string { return fmt.Sprintf("secret_%d", index) }

// Form is the chat's form for the request. secretRequest marks it, so the chat
// draws the private card and never keeps a draft of it.
func Form(request Request) (string, map[string]any) {
	properties := map[string]any{}
	required := []string{}
	for index, input := range request.inputs() {
		property := map[string]any{"type": "string", "title": input.Label, "writeOnly": input.Secret == nil || *input.Secret}
		if input.Placeholder != "" {
			property["description"] = input.Placeholder
		}
		properties[inputID(index)] = property
		if !input.Optional {
			required = append(required, inputID(index))
		}
	}
	card := map[string]any{"reason": request.Reason}
	if request.URL != "" {
		card["url"] = request.URL
	}
	return request.Label, map[string]any{
		"type": "object", "properties": properties, "required": required, "additionalProperties": false, "secretRequest": card,
	}
}

// FormRequest reads a card's inputs back from its form. It is false for any other form.
func FormRequest(schema []byte) (Request, bool) {
	var form struct {
		Properties map[string]struct {
			Title     string `json:"title"`
			WriteOnly bool   `json:"writeOnly"`
		} `json:"properties"`
		Required      []string        `json:"required"`
		SecretRequest json.RawMessage `json:"secretRequest"`
	}
	if json.Unmarshal(schema, &form) != nil || form.SecretRequest == nil {
		return Request{}, false
	}
	var request Request
	for index := range MaxFields {
		id := inputID(index)
		input, ok := form.Properties[id]
		if !ok {
			break
		}
		request.Fields = append(request.Fields, Field{Name: id, Label: input.Title, Secret: &input.WriteOnly, Optional: !slices.Contains(form.Required, id)})
	}
	return request, true
}

// IsCard reports whether a chat request's stored detail is a secret card.
func IsCard(detail []byte) bool {
	var card struct {
		Schema json.RawMessage `json:"schema"`
	}
	if json.Unmarshal(detail, &card) != nil {
		return false
	}
	_, ok := FormRequest(card.Schema)
	return ok
}

// Value is one value the user gave, or a 1Password reference to read it from.
// Shown marks one the card showed while it was typed, such as an email.
type Value struct {
	Name      string
	Text      string
	Shown     bool
	Reference *domain.SecretReference
}

func referenceIn(content map[string]any) *domain.SecretReference {
	given, ok := content[referenceKey].(map[string]any)
	if !ok {
		return nil
	}
	account, _ := given["accountId"].(string)
	reference, _ := given["reference"].(string)
	return &domain.SecretReference{AccountID: account, Reference: strings.TrimSpace(reference)}
}

// Values reads the answers from the form's content.
func Values(request Request, content map[string]any) ([]Value, error) {
	if reference := referenceIn(content); reference != nil {
		if len(request.Fields) > 1 {
			return nil, errors.New("this card asks for several values; type them in")
		}
		return []Value{{Name: request.inputs()[0].Name, Reference: reference}}, nil
	}
	out := []Value{}
	for index, input := range request.inputs() {
		text, _ := content[inputID(index)].(string)
		shown := input.Secret != nil && !*input.Secret
		if shown {
			text = strings.TrimSpace(text)
		}
		if strings.TrimSpace(text) == "" {
			if input.Optional {
				continue
			}
			return nil, errors.Errorf("enter a value for %s", input.Label)
		}
		out = append(out, Value{Name: input.Name, Text: text, Shown: shown})
	}
	if len(out) == 0 {
		return nil, errors.New("enter a value")
	}
	return out, nil
}

const useNote = "read it inside commands and never print it"

// MessageText is the answer as the user's next message, for a card the agent
// stopped waiting on.
func MessageText(request Request, files []File) string {
	labels := map[string]string{"": request.Label}
	for _, field := range request.Fields {
		labels[field.Name] = field.Label
	}
	lines := make([]string, 0, len(files))
	for _, file := range files {
		lines = append(lines, fmt.Sprintf("%s (saved in `%s`; %s)", labels[file.Name], file.Path, useNote))
	}
	return strings.Join(lines, "\n")
}

// ResultText is what the tool tells the agent.
func ResultText(response Response) (string, error) {
	switch response.Status {
	case StatusSaved:
		if len(response.Files) == 1 && response.Files[0].Name == "" {
			return fmt.Sprintf("The secret is in `%s`. Read it only inside the command that needs it, and never print it. The file is deleted after 24 hours.", response.Files[0].Path), nil
		}
		var b strings.Builder
		b.WriteString("Each value is in its own file. Read them only inside the command that needs them, and never print them. The files are deleted after 24 hours.")
		for _, file := range response.Files {
			fmt.Fprintf(&b, "\n- %s: `%s`", file.Name, file.Path)
		}
		return b.String(), nil
	case StatusDeclined:
		return "The user declined. Do not ask for it in chat or in another way. Say what is blocked and go on without it.", nil
	case StatusCancelled:
		return "The card closed because the user sent a message instead. Ask again only if the secret is still needed.", nil
	case StatusPending:
		return "The user has not answered yet. The card stays open in their chat, and the saved file's path will arrive as their next message. " +
			"End your turn now without repeating the request.", nil
	default:
		return "", errors.New("the card could not be shown")
	}
}
