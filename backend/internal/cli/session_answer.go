package cli

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

type pendingRequest struct {
	// SessionID is the session that asks: this one, or one of its subagents.
	SessionID string        `json:"sessionId"`
	RequestID string        `json:"requestId"`
	Kind      string        `json:"activityKind"`
	Status    string        `json:"status"`
	Summary   string        `json:"summary"`
	Detail    pendingDetail `json:"detail"`
}

type pendingDetail struct {
	Message   string            `json:"message,omitempty"`
	Command   string            `json:"command,omitempty"`
	URL       string            `json:"url,omitempty"`
	Decisions []pendingDecision `json:"decisions,omitempty"`
	Schema    struct {
		Properties    map[string]questionField `json:"properties,omitempty"`
		SecretRequest map[string]any           `json:"secretRequest,omitempty"`
	} `json:"schema,omitzero"`
}

type pendingDecision struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
}

type questionField struct {
	Type        string           `json:"type,omitempty"`
	Title       string           `json:"title,omitempty"`
	Description string           `json:"description,omitempty"`
	Enum        []any            `json:"enum,omitempty"`
	OneOf       []questionOption `json:"oneOf,omitempty"`
	Items       struct {
		AnyOf []questionOption `json:"anyOf,omitempty"`
		Enum  []any            `json:"enum,omitempty"`
	} `json:"items,omitzero"`
}

type questionOption struct {
	Const any    `json:"const"`
	Title string `json:"title,omitempty"`
}

func newSessionAnswerCommand(ctx *commandContext) *cobra.Command {
	var request string
	var decline, asJSON bool
	cmd := &cobra.Command{
		Use:   "answer <id> [answer]...",
		Short: "Show what a session waits on, or answer it",
		Long: `Show the approvals and questions a Chat session waits on, or answer one.

With only a session id, print each and the answers it takes. A session that
waits while one of its subagents asks shows the subagent's. A question that
asks several things takes one answer for each, in the order shown; give
several choices for one of them as "a,b". An approval also takes --request,
so that the answer goes to the one you read.`,
		Example: `  ao session answer mer-3
  ao session answer mer-3 "Postgres"
  ao session answer mer-3 allow --request req-7`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			pending, err := ctx.pendingRequests(cmd, id)
			if err != nil {
				return err
			}
			if len(args) == 1 && !decline {
				if asJSON {
					return writeJSON(cmd.OutOrStdout(), map[string]any{"sessionId": id, "pending": pending})
				}
				return writePending(cmd.OutOrStdout(), id, pending)
			}
			if request != "" {
				pending = slices.DeleteFunc(pending, func(each pendingRequest) bool { return each.RequestID != request })
			}
			switch {
			case len(pending) == 0:
				return errors.New(ctx.onHost(fmt.Sprintf("%s is not waiting for that answer; `ao session answer %[1]s` shows what it waits on", id)))
			case request == "" && (len(pending) > 1 || pending[0].Kind == "approval"):
				return usageError{errors.New(ctx.onHost(fmt.Sprintf("say which one with --request; `ao session answer %s` shows what it waits on", id)))}
			}
			if err := ctx.answerPending(cmd, pending[0], args[1:], decline); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]string{"sessionId": pending[0].SessionID, "requestId": pending[0].RequestID})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "answered %s\n", pending[0].SessionID)
			return err
		},
	}
	cmd.Flags().StringVar(&request, "request", "", "Request id to answer, when it is an approval or several wait")
	cmd.Flags().BoolVar(&decline, "decline", false, "Decline to answer the question")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) pendingRequests(cmd *cobra.Command, id string) ([]pendingRequest, error) {
	var conversation struct {
		Activities []pendingRequest `json:"activities"`
	}
	if err := c.getJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/conversation", &conversation); err != nil {
		return nil, err
	}
	if c.onCloud() && !c.daemonHosted() {
		open, err := c.cloudOpenQuestions(cmd.Context(), id)
		if err != nil {
			return nil, err
		}
		for _, question := range open {
			if slices.ContainsFunc(conversation.Activities, func(shown pendingRequest) bool { return shown.RequestID == question.RequestID }) {
				continue
			}
			var older pendingRequest
			data, _ := json.Marshal(question)
			if err := json.Unmarshal(data, &older); err != nil {
				return nil, err
			}
			conversation.Activities = append(conversation.Activities, older)
		}
	}
	pending := []pendingRequest{}
	for _, activity := range conversation.Activities {
		if activity.Status == "pending" && (activity.Kind == "approval" || activity.Kind == "user_input") {
			activity.SessionID = id
			pending = append(pending, activity)
		}
	}
	if len(pending) > 0 {
		return pending, nil
	}
	// A session reads as waiting while one of its subagents does. A daemon too old for subagents refuses the filter.
	var subagents sessionListResponse
	if err := c.getJSON(cmd.Context(), apiPath("sessions", url.Values{"kind": {"subagent"}, "parentSessionId": {id}, "active": {"true"}}), &subagents); err != nil {
		return pending, nil //nolint:nilerr // Its own requests are the answer.
	}
	for _, subagent := range subagents.Sessions {
		if subagent.StartedByUser || subagentState(subagent) != "needs_input" {
			continue
		}
		asked, err := c.pendingRequests(cmd, subagent.ID)
		if err != nil {
			return nil, err
		}
		pending = append(pending, asked...)
	}
	return pending, nil
}

func (c *commandContext) answerPending(cmd *cobra.Command, request pendingRequest, answers []string, decline bool) error {
	id := request.SessionID
	path := "sessions/" + url.PathEscape(id) + "/conversation/"
	requestID := url.PathEscape(request.RequestID)
	if request.Kind == "approval" {
		if c.fromSession != "" && !c.daemonHosted() {
			return exitError{code: exitNeedsInput, err: errors.New("only the user approves what an agent does: ask them to answer it in Orchestrator")}
		}
		at := slices.IndexFunc(request.Detail.Decisions, func(decision pendingDecision) bool {
			return len(answers) == 1 && (decision.ID == answers[0] || strings.EqualFold(decision.Label, answers[0]))
		})
		if at < 0 {
			return usageError{errors.New(c.onHost(fmt.Sprintf("give one of the answers `ao session answer %s` lists", id)))}
		}
		return c.postJSON(cmd.Context(), path+"approvals/"+requestID+"/resolve", map[string]string{"decisionId": request.Detail.Decisions[at].ID}, nil)
	}
	body := map[string]any{"action": "decline"}
	if !decline {
		if request.Detail.Schema.SecretRequest != nil && c.fromSession != "" {
			return exitError{code: exitNeedsInput, err: errors.New("only the user fills in a secret card: ask them to answer it in Orchestrator, and never ask for the value")}
		}
		content, err := questionContent(request.Detail, answers)
		if err != nil {
			return usageError{err}
		}
		body = map[string]any{"action": "accept"}
		if content != nil {
			body["content"] = content
		}
	}
	err := c.postJSON(cmd.Context(), path+"inputs/"+requestID+"/resolve", body, nil)
	var refused apiResponseError
	if errors.As(err, &refused) && refused.ErrorBody.Code == "CHAT_REVIEW_USER_ONLY" {
		return exitError{code: exitNeedsInput, err: err}
	}
	return err
}

// questions returns the fields a question asks for, in order, and for each the
// field that takes the user's own words instead of one of its options.
func (d pendingDetail) questions() (names []string, ownWords map[string]string) {
	ownWords = map[string]string{}
	for name := range d.Schema.Properties {
		if base := d.ownWordsQuestion(name); base != "" {
			ownWords[base] = name
			continue
		}
		names = append(names, name)
	}
	// Agents number their questions: question_2 comes before question_10.
	slices.SortFunc(names, func(a, b string) int {
		if len(a) != len(b) {
			return len(a) - len(b)
		}
		return strings.Compare(a, b)
	})
	return names, ownWords
}

func (d pendingDetail) ownWordsQuestion(name string) string {
	base := strings.TrimSuffix(strings.TrimSuffix(name, "_custom"), "_other")
	if _, asked := d.Schema.Properties[base]; asked && base != name {
		return base
	}
	if own := d.Schema.Properties[name]; strings.HasPrefix(name, "codex_other_") {
		for asked, question := range d.Schema.Properties {
			if len(question.options()) > 0 && question.Description == own.Description && strings.HasPrefix(own.Title, question.Title) {
				return asked
			}
		}
	}
	return ""
}

func (f questionField) options() []questionOption {
	options := slices.Concat(f.OneOf, f.Items.AnyOf)
	for _, value := range slices.Concat(f.Enum, f.Items.Enum) {
		options = append(options, questionOption{Const: value})
	}
	for i, option := range options {
		if option.Title == "" {
			options[i].Title = fmt.Sprint(option.Const)
		}
	}
	return options
}

func (f questionField) choose(answer string) (any, bool) {
	for _, option := range f.options() {
		if strings.EqualFold(option.Title, answer) || strings.EqualFold(fmt.Sprint(option.Const), answer) {
			return option.Const, true
		}
	}
	return nil, false
}

func questionContent(detail pendingDetail, answers []string) (map[string]any, error) {
	names, ownWords := detail.questions()
	if len(names) == 0 {
		return nil, nil
	}
	if len(answers) != len(names) {
		return nil, fmt.Errorf("it asks %d question%s: give one answer for each", len(names), pluralS(len(names)))
	}
	content := map[string]any{}
	for i, name := range names {
		field, answer := detail.Schema.Properties[name], answers[i]
		if detail.Schema.SecretRequest == nil {
			answer = strings.TrimSpace(answer)
		}
		switch {
		case field.Type == "array":
			var chosen []any
			for part := range strings.SplitSeq(answer, ",") {
				if choice, ok := field.choose(strings.TrimSpace(part)); ok {
					chosen = append(chosen, choice)
				}
			}
			if len(chosen) > 0 {
				content[name] = chosen
				continue
			}
		case len(field.options()) > 0:
			if choice, ok := field.choose(answer); ok {
				content[name] = choice
				continue
			}
		case field.Type == "boolean":
			yes, err := strconv.ParseBool(strings.NewReplacer("yes", "true", "no", "false").Replace(strings.ToLower(answer)))
			if err != nil {
				return nil, fmt.Errorf("answer yes or no, not %q", answer)
			}
			content[name] = yes
			continue
		case field.Type == "number" || field.Type == "integer":
			number, err := strconv.ParseFloat(answer, 64)
			if err != nil {
				return nil, fmt.Errorf("answer with a number, not %q", answer)
			}
			content[name] = number
			continue
		default:
			content[name] = answer
			continue
		}
		own, ok := ownWords[name]
		if !ok {
			return nil, fmt.Errorf("%q is not one of the choices: %s", answer, choices(field))
		}
		content[own] = answer
	}
	return content, nil
}

func choices(field questionField) string {
	options := field.options()
	titles := make([]string, len(options))
	for i, option := range options {
		titles[i] = option.Title
	}
	return strings.Join(titles, ", ")
}

func writePending(out io.Writer, id string, pending []pendingRequest) error {
	if len(pending) == 0 {
		_, err := fmt.Fprintf(out, "%s is not waiting for an answer\n", id)
		return err
	}
	for _, request := range pending {
		asker := request.SessionID
		if asker != id {
			asker += ", a subagent of " + id + ","
		}
		text := &strings.Builder{}
		names, ownWords := request.Detail.questions()
		if request.Kind == "approval" {
			_, _ = fmt.Fprintf(text, "%s asks to run: %s\n  request  %s\n", asker, request.Summary, request.RequestID)
			if command := request.Detail.Command; command != "" && command != request.Summary {
				_, _ = fmt.Fprintf(text, "  command  %s\n", command)
			}
			for _, decision := range request.Detail.Decisions {
				_, _ = fmt.Fprintf(text, "  answer   %s (%s)\n", decision.ID, decision.Label)
			}
		} else {
			message := request.Detail.Message
			if message == "" {
				message = request.Summary
			}
			_, _ = fmt.Fprintf(text, "%s asks: %s\n", asker, message)
			if len(pending) > 1 {
				_, _ = fmt.Fprintf(text, "  request  %s\n", request.RequestID)
			}
			if request.Detail.URL != "" {
				_, _ = fmt.Fprintf(text, "  link     %s\n  answer   done\n", request.Detail.URL)
			}
			for _, name := range names {
				field := request.Detail.Schema.Properties[name]
				takes := choices(field)
				switch {
				case takes == "":
					takes = "your own words"
				case ownWords[name] != "":
					takes += ", or your own words"
				}
				if len(names) > 1 {
					takes = strings.TrimSpace(cmp.Or(field.Description, field.Title) + " " + takes)
				}
				_, _ = fmt.Fprintf(text, "  answer   %s\n", takes)
			}
		}
		if _, err := io.WriteString(out, text.String()); err != nil {
			return err
		}
	}
	return nil
}
