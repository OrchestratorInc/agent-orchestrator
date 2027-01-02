package codexreader

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

// Form is a question form Codex asks a person to fill in.
type Form struct {
	Params      codexproto.ToolRequestUserInputParams
	Input       ports.ChatInputRequest
	custom      map[string]string
	messageText string
	// repeats reports two options with one label, which an answer cannot tell apart.
	repeats bool
}

// FormAnswer is the answer to one question.
type FormAnswer struct {
	Answers []string `json:"answers"`
}

// FormReply is the reply Codex takes for a form.
type FormReply struct {
	Answers map[string]FormAnswer `json:"answers"`
}

// ParseForm reads the params of a request_user_input call.
func ParseForm(raw json.RawMessage) (Form, error) {
	form, err := ParseAnyForm(raw)
	if err == nil && form.repeats {
		return Form{}, errors.New("request_user_input requires unique nonempty option labels")
	}
	return form, err
}

// ParseAnyForm is ParseForm for a host that also asks a question whose options
// repeat a label.
func ParseAnyForm(raw json.RawMessage) (Form, error) {
	var params codexproto.ToolRequestUserInputParams
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(&params); err != nil {
		return Form{}, errors.New("unsupported or malformed request_user_input payload")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return Form{}, errors.New("malformed request_user_input payload")
	}
	if params.ThreadID == "" || params.TurnID == "" || params.ItemID == "" || len(params.Questions) == 0 {
		return Form{}, errors.New("request_user_input requires thread, turn, item and questions")
	}
	ids := make(map[string]bool, len(params.Questions))
	for _, question := range params.Questions {
		if question.IsSecret != nil && *question.IsSecret {
			return Form{}, errors.New("secret request_user_input is unsupported: answers cannot be safely stored in chat history")
		}
		if strings.TrimSpace(question.ID) == "" || strings.TrimSpace(question.Question) == "" || ids[question.ID] {
			return Form{}, errors.New("request_user_input requires unique nonempty question ids and question text")
		}
		ids[question.ID] = true
	}
	form := Form{Params: params, custom: make(map[string]string)}
	properties := make(map[string]any)
	required := make([]string, 0, len(params.Questions))
	for index, question := range params.Questions {
		title := question.Header
		if strings.TrimSpace(title) == "" {
			title = question.Question
		}
		property := map[string]any{"type": "string", "title": title, "description": question.Question}
		if len(question.Options) > 0 {
			options := make([]any, 0, len(question.Options))
			labels := make(map[string]bool, len(question.Options))
			for _, option := range question.Options {
				if strings.TrimSpace(option.Label) == "" {
					return Form{}, errors.New("request_user_input requires unique nonempty option labels")
				}
				form.repeats = form.repeats || labels[option.Label]
				labels[option.Label] = true
				options = append(options, map[string]any{"const": option.Label, "title": option.Label, "description": option.Description})
			}
			property["oneOf"] = options
		}
		properties[question.ID] = property
		if len(question.Options) > 0 && question.IsOther != nil && *question.IsOther {
			customID := fmt.Sprintf("codex_other_%d", index)
			for ids[customID] {
				customID += "_"
			}
			ids[customID] = true
			form.custom[question.ID] = customID
			properties[customID] = map[string]any{
				"type": "string", "title": title + " — other answer or additional details",
				"description": question.Question,
			}
		} else {
			required = append(required, question.ID)
		}
	}
	form.Input = ports.ChatInputRequest{
		Mode: ports.ChatInputModeForm, Message: params.Questions[0].Question,
		Schema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false},
	}
	return form, nil
}

// Reply encodes a person's answers. An answer the form does not allow is still
// in the reply, next to an error, so a host that already stored it can send it.
func (f Form) Reply(response ports.ChatInputResponse) (FormReply, error) {
	reply := FormReply{Answers: make(map[string]FormAnswer)}
	switch response.Action {
	case ports.ChatInputActionCancel, ports.ChatInputActionDecline:
		if len(response.Content) != 0 {
			return reply, errors.New("cancelled or declined input must not contain answers")
		}
		return reply, nil
	case ports.ChatInputActionAccept:
	default:
		return reply, errors.New("unsupported input action")
	}
	problem := ""
	known := make(map[string]bool)
	unanswered := false
	for _, question := range f.Params.Questions {
		known[question.ID] = true
		answer := FormAnswer{Answers: []string{}}
		if value, present := response.Content[question.ID]; present {
			text, ok := value.(string)
			if !ok {
				problem = cmp.Or(problem, "answers must be strings")
			}
			if strings.TrimSpace(text) != "" {
				offered := false
				for _, option := range question.Options {
					offered = offered || text == option.Label
				}
				if !offered {
					if len(question.Options) > 0 {
						problem = cmp.Or(problem, "answer is not an offered option")
					}
					text = "user_note: " + text
				}
				answer.Answers = append(answer.Answers, text)
			}
		}
		if customID := f.custom[question.ID]; customID != "" {
			known[customID] = true
			if value, present := response.Content[customID]; present {
				text, ok := value.(string)
				if !ok {
					problem = cmp.Or(problem, "other answers must be strings")
				}
				if strings.TrimSpace(text) != "" {
					answer.Answers = append(answer.Answers, "user_note: "+text)
				}
			}
		}
		unanswered = unanswered || len(answer.Answers) == 0
		reply.Answers[question.ID] = answer
	}
	for name := range response.Content {
		if !known[name] {
			problem = cmp.Or(problem, "answer contains an unknown question")
		}
	}
	if unanswered {
		problem = cmp.Or(problem, "each question requires an answer")
	}
	if problem != "" {
		return reply, errors.New(problem)
	}
	return reply, nil
}

// ParseAsyncForm reads the form in a question Codex asked without waiting: an
// agent message carrying questions.
func ParseAsyncForm(n Notification) (Form, bool) {
	if n.Method != codexproto.MethodItemCompleted {
		return Form{}, false
	}
	var p struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
		Item     struct {
			Type      string `json:"type"`
			Text      string `json:"text"`
			ID        string `json:"id"`
			Questions []struct {
				Title   string   `json:"title"`
				Options []string `json:"options"`
			} `json:"questions"`
		} `json:"item"`
	}
	if err := json.Unmarshal(n.Params, &p); err != nil || p.Item.Type != string(itemAgentMessage) || p.Item.ID == "" || len(p.Item.Questions) == 0 {
		return Form{}, false
	}
	params := codexproto.ToolRequestUserInputParams{ThreadID: p.ThreadID, TurnID: cmp.Or(p.TurnID, p.Item.ID), ItemID: p.Item.ID}
	form := Form{Params: params, custom: make(map[string]string), messageText: p.Item.Text}
	properties := make(map[string]any)
	required := make([]string, 0, len(p.Item.Questions))
	for index, question := range p.Item.Questions {
		title := strings.TrimSpace(question.Title)
		if title == "" {
			return Form{}, false
		}
		id := fmt.Sprintf("question_%d", index)
		asked := codexproto.ToolRequestUserInputQuestion{ID: id, Question: title}
		property := map[string]any{"type": "string", "title": title, "description": title}
		if len(question.Options) > 0 {
			options := make([]any, 0, len(question.Options))
			for _, option := range question.Options {
				asked.Options = append(asked.Options, codexproto.ToolRequestUserInputOption{Label: option})
				options = append(options, map[string]any{"const": option, "title": option})
			}
			property["oneOf"] = options
			custom := id + "_custom"
			form.custom[id] = custom
			properties[custom] = map[string]any{
				"type": "string", "title": "Other",
				"_meta": map[string]any{"_askUserQuestionCustomAnswer": map[string]any{"questionId": id, "isCustomAnswer": true}},
			}
		} else {
			property["title"] = "Answer"
		}
		required = append(required, id)
		properties[id] = property
		form.Params.Questions = append(form.Params.Questions, asked)
	}
	form.Input = ports.ChatInputRequest{
		Mode: ports.ChatInputModeForm, Message: form.Params.Questions[0].Question,
		Schema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false},
	}
	return form, true
}

// RestoreAsyncForm recovers the answer fields of a stored agent-message question.
func RestoreAsyncForm(id string, detail json.RawMessage) (Form, bool) {
	var saved struct {
		Mode   ports.ChatInputMode `json:"inputMode"`
		Schema struct {
			Required   []string `json:"required"`
			Properties map[string]struct {
				Title       string `json:"title"`
				Description string `json:"description"`
				OneOf       []struct {
					Label string `json:"const"`
				} `json:"oneOf"`
				Meta struct {
					Custom struct {
						QuestionID string `json:"questionId"`
					} `json:"_askUserQuestionCustomAnswer"`
				} `json:"_meta"`
			} `json:"properties"`
		} `json:"schema"`
	}
	if json.Unmarshal(detail, &saved) != nil || saved.Mode != ports.ChatInputModeForm || len(saved.Schema.Required) == 0 {
		return Form{}, false
	}
	form := Form{Params: codexproto.ToolRequestUserInputParams{ItemID: id}, custom: make(map[string]string)}
	for i, key := range saved.Schema.Required {
		field := saved.Schema.Properties[key]
		if key != fmt.Sprintf("question_%d", i) || field.Description == "" {
			return Form{}, false
		}
		question := codexproto.ToolRequestUserInputQuestion{ID: key, Question: field.Description}
		if len(field.OneOf) > 0 {
			custom := key + "_custom"
			if saved.Schema.Properties[custom].Meta.Custom.QuestionID != key {
				return Form{}, false
			}
			form.custom[key] = custom
			for _, choice := range field.OneOf {
				question.Options = append(question.Options, codexproto.ToolRequestUserInputOption{Label: choice.Label})
			}
		} else if field.Title != "Answer" {
			return Form{}, false
		}
		form.Params.Questions = append(form.Params.Questions, question)
	}
	return form, true
}

// AnswerText is the reply as the message that answers an async question.
func (f Form) AnswerText(reply FormReply) string {
	questions := f.Params.Questions
	lines := make([]string, 0, len(questions))
	for _, question := range questions {
		answers := reply.Answers[question.ID].Answers
		for index, answer := range answers {
			answers[index] = strings.TrimPrefix(answer, "user_note: ")
		}
		answer := strings.Join(answers, "; ")
		if len(questions) == 1 {
			return answer
		}
		lines = append(lines, question.Question+" "+answer)
	}
	return strings.Join(lines, "\n")
}

// Text renders the form message or its questions and options.
func (form Form) Text() string {
	if strings.TrimSpace(form.messageText) != "" {
		return form.messageText
	}
	var lines []string
	for _, question := range form.Params.Questions {
		lines = append(lines, question.Question)
		for _, option := range question.Options {
			lines = append(lines, "- "+option.Label)
		}
	}
	return strings.Join(lines, "\n")
}
