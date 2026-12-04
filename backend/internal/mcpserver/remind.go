package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"text/tabwriter"
	"time"
)

// The reminder tools give an agent that calls AO over MCP the same "wake me
// later" set as ao remind: schedule, list, and cancel follow-ups into its own
// session. They always act on the calling session (AO_SESSION_ID), never on
// another one.

const mcpRemindGuidance = `Do not schedule check-ins for things that already report back to you, such as worker reports or PR events. ` +
	`Space repeated checks further apart, and stop after a few with no change.`

var mcpRemindTools = []map[string]any{
	{
		"name":  "remind",
		"title": "Schedule a follow-up",
		"description": "Schedule a one-shot follow-up into this session, instead of keeping your turn open and polling. " +
			"When it is due, Orchestrator delivers message back into this same conversation as a new turn; a running turn is never interrupted. " +
			"Pass either at (RFC 3339) or delay_minutes. Returns the reminder id, which remind_cancel takes. " + mcpRemindGuidance,
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"message": map[string]any{
					"type": "string", "minLength": 1, "maxLength": 4000,
					"description": "What to tell yourself, written assuming the context you are in now.",
				},
				"at": map[string]any{
					"type": "string", "description": "When to deliver it, as an RFC 3339 time. At least 1 minute and at most 30 days ahead.",
				},
				"delay_minutes": map[string]any{
					"type": "integer", "minimum": 1, "maximum": maxRemindDelayMinutes, "description": "Minutes from now to deliver it, instead of at.",
				},
				"name": map[string]any{
					"type": "string", "maxLength": 120, "description": "Short label shown on the session.",
				},
			},
			"required": []string{"message"},
		},
		"annotations": map[string]any{
			"title": "Schedule a follow-up", "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false,
		},
	},
	{
		"name":        "remind_list",
		"title":       "List follow-ups",
		"description": "List this session's pending follow-ups, soonest first.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
		"annotations": map[string]any{
			"title": "List follow-ups", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false,
		},
	},
	{
		"name":        "remind_cancel",
		"title":       "Cancel a follow-up",
		"description": "Cancel one of this session's pending follow-ups by id.",
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": map[string]any{"id": map[string]any{"type": "string", "minLength": 1, "description": "The reminder id remind returned."}},
			"required":   []string{"id"},
		},
		"annotations": map[string]any{
			"title": "Cancel a follow-up", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false,
		},
	},
}

type mcpReminder struct {
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	Message string    `json:"message"`
	DueAt   time.Time `json:"dueAt"`
}

func isMCPRemindTool(name string) bool {
	return name == "remind" || name == "remind_list" || name == "remind_cancel"
}

// maxRemindDelayMinutes is the daemon's 30-day reminder window.
const maxRemindDelayMinutes = 43200

// remindNow is the clock the remind tool's delay_minutes counts from.
var remindNow = time.Now

func (s *server) callRemind(ctx context.Context, name string, raw json.RawMessage) map[string]any {
	sessionID := callerSession()
	if sessionID == "" {
		return mcpToolError(errors.New("follow-ups can only be scheduled from inside an Orchestrator session (AO_SESSION_ID is not set)"))
	}
	var args struct {
		Message      string `json:"message"`
		At           string `json:"at"`
		DelayMinutes int    `json:"delay_minutes"`
		Name         string `json:"name"`
		ID           string `json:"id"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &args); err != nil {
			return mcpToolError(fmt.Errorf("invalid arguments: %w", err))
		}
	}
	var envelope struct {
		Reminder mcpReminder `json:"reminder"`
	}
	switch name {
	case "remind":
		if strings.TrimSpace(args.Message) == "" {
			return mcpToolError(errors.New("message is required"))
		}
		if (args.At == "") == (args.DelayMinutes == 0) {
			return mcpToolError(errors.New("pass exactly one of at or delay_minutes"))
		}
		// Checked before multiplying, which would overflow and wrap into a
		// near-term delay for a large value.
		if args.At == "" && (args.DelayMinutes < 1 || args.DelayMinutes > maxRemindDelayMinutes) {
			return mcpToolError(fmt.Errorf("delay_minutes must be 1 to %d", maxRemindDelayMinutes))
		}
		dueAt := remindNow().Add(time.Duration(args.DelayMinutes) * time.Minute)
		if args.At != "" {
			var err error
			if dueAt, err = time.Parse(time.RFC3339, args.At); err != nil {
				return mcpToolError(fmt.Errorf("at must be an RFC 3339 time: %w", err))
			}
		}
		body := map[string]any{"sessionId": sessionID, "message": args.Message, "name": args.Name, "dueAt": dueAt}
		if err := s.daemon.PostJSON(ctx, "reminders", body, &envelope); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText(fmt.Sprintf(
			"Scheduled %s for %s. It will arrive in this conversation as a new turn; end your turn now. Cancel it with remind_cancel.",
			envelope.Reminder.ID, envelope.Reminder.DueAt.UTC().Format(time.RFC3339)))}}
	case "remind_list":
		var list struct {
			Reminders []mcpReminder `json:"reminders"`
		}
		if err := s.daemon.GetJSON(ctx, "reminders?sessionId="+url.QueryEscape(sessionID), &list); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText(reminderTable(list.Reminders))}}
	default:
		if strings.TrimSpace(args.ID) == "" {
			return mcpToolError(errors.New("id is required"))
		}
		path := "reminders/" + url.PathEscape(args.ID) + "?sessionId=" + url.QueryEscape(sessionID)
		if err := s.daemon.DoJSON(ctx, http.MethodDelete, path, nil, &envelope); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText("Cancelled " + envelope.Reminder.ID + ".")}}
	}
}

func reminderTable(reminders []mcpReminder) string {
	if len(reminders) == 0 {
		return "no pending follow-ups"
	}
	var out strings.Builder
	writer := tabwriter.NewWriter(&out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(writer, "ID\tDUE\tNAME\tMESSAGE")
	for _, r := range reminders {
		message := strings.Join(strings.Fields(r.Message), " ")
		if runes := []rune(message); len(runes) > 60 {
			message = string(runes[:59]) + "…"
		}
		_, _ = fmt.Fprintf(writer, "%s\t%s\t%s\t%s\n", r.ID, r.DueAt.UTC().Format(time.RFC3339), r.Name, message)
	}
	_ = writer.Flush()
	return out.String()
}
