package mcpserver

import "maps"

func object(props map[string]any) map[string]any {
	return map[string]any{"type": "object", "properties": props}
}

func listOf(item map[string]any) map[string]any {
	return map[string]any{"type": "array", "items": item}
}

var (
	textOut = map[string]any{"type": "string"}
	intOut  = map[string]any{"type": "integer"}
	boolOut = map[string]any{"type": "boolean"}
	listOut = map[string]any{"type": "array"}
	anyOut  = map[string]any{}

	sessionFields = map[string]any{
		"id": textOut, "displayName": textOut, "status": textOut, "statusReadiness": textOut, "activity": textOut,
		"kind": textOut, "harness": textOut, "mode": textOut, "model": textOut, "modelPending": boolOut, "effort": textOut, "projectId": textOut, "branch": textOut,
		"isTerminated": boolOut, "provisionState": textOut, "provisionError": textOut, "lastTurnError": textOut, "lastEventAt": textOut,
	}
	sessionOut = object(sessionFields)
)

func withField(fields map[string]any, name string, schema map[string]any) map[string]any {
	out := maps.Clone(fields)
	out[name] = schema
	return out
}

var toolOutputs = map[string]map[string]any{
	"capabilities": object(map[string]any{
		"agents":   listOf(object(map[string]any{"id": textOut, "label": textOut, "authStatus": textOut})),
		"accounts": listOf(object(map[string]any{"id": textOut, "provider": textOut, "plan": textOut, "default": boolOut, "signedIn": boolOut})),
	}),
	"agent_models": object(map[string]any{"agentId": textOut, "models": listOut, "allowCustom": boolOut}),
	"project_list": object(map[string]any{
		"projects": listOf(object(map[string]any{"id": textOut, "name": textOut, "path": textOut, "kind": textOut, "orchestratorAgent": textOut})),
	}),
	"project_instructions_get":    object(map[string]any{"projectId": textOut, "workerInstructions": textOut, "orchestratorInstructions": textOut}),
	"project_instructions_update": object(map[string]any{"projectId": textOut, "workerInstructions": textOut, "orchestratorInstructions": textOut}),
	"session_list":                object(map[string]any{"sessions": listOf(sessionOut), "total": intOut, "nextCursor": textOut}),
	"session_get":                 sessionOut,
	"session_read":                object(map[string]any{"offset": intOut, "total": intOut, "turns": anyOut}),
	"session_search": object(map[string]any{
		"total": intOut, "coverage": anyOut,
		"results": listOf(object(map[string]any{
			"sessionId": textOut, "sessionName": textOut, "projectId": textOut, "harness": textOut, "sessionState": textOut, "snippet": textOut, "createdAt": textOut, "reviewId": textOut, "messageId": textOut,
		})),
	}),
	"session_wait": object(map[string]any{
		"timedOut": boolOut,
		"sessions": listOf(object(func() map[string]any {
			fields := withField(sessionFields, "error", textOut)
			for _, name := range []string{"taskStatus", "taskId", "reason", "fix", "reply"} {
				fields[name] = textOut
			}
			fields["sessionIds"] = listOf(textOut)
			return fields
		}())),
	}),
	"pending_list": object(map[string]any{
		"pending": listOf(object(map[string]any{"requestId": textOut, "activityKind": textOut, "summary": textOut, "detail": anyOut, "createdAt": textOut})),
	}),
	"pr_status": object(map[string]any{
		"prs": listOf(object(map[string]any{
			"number": intOut, "title": textOut, "state": textOut, "htmlUrl": textOut, "sourceBranch": textOut, "targetBranch": textOut,
			"headSha": textOut, "mergeability": anyOut, "ci": anyOut, "review": anyOut,
		})),
	}),
	"review_list":       object(map[string]any{"reviews": listOut, "runs": listOut, "reviewerHarness": textOut}),
	"automation_list":   object(map[string]any{"automations": anyOut, "nextCursor": textOut}),
	"automation_runs":   object(map[string]any{"runs": anyOut, "nextCursor": textOut}),
	"session_spawn":     sessionOut,
	"subagent_start":    object(map[string]any{"id": textOut, "title": textOut, "harness": textOut, "model": textOut, "modelPending": boolOut, "effort": textOut, "status": textOut, "next": textOut}),
	"session_send":      object(map[string]any{"ok": boolOut, "sessionId": textOut, "message": textOut, "status": textOut}),
	"session_interrupt": object(map[string]any{"ok": boolOut}),
	"session_stop": object(map[string]any{
		"ok": boolOut, "sessionId": textOut, "freed": boolOut, "cleanupPending": boolOut, "artifactsDeleted": boolOut,
	}),
	"session_restore":   object(map[string]any{"ok": boolOut, "sessionId": textOut, "restoreMode": textOut, "session": sessionOut}),
	"session_rename":    object(map[string]any{"ok": boolOut, "sessionId": textOut, "displayName": textOut}),
	"session_fork":      object(map[string]any{"sessionId": textOut, "displayName": textOut}),
	"session_switch":    object(map[string]any{"status": textOut, "warnings": listOut, "settingsUpdated": boolOut, "stoppedTurn": boolOut}),
	"pending_respond":   object(map[string]any{"ok": boolOut}),
	"pr_claim":          object(map[string]any{"ok": boolOut, "sessionId": textOut, "branchChanged": boolOut, "takenOverFrom": listOut}),
	"pr_watch":          object(map[string]any{"subscription": anyOut, "currentState": anyOut, "next": textOut}),
	"pr_watch_list":     object(map[string]any{"subscriptions": listOut}),
	"pr_watch_cancel":   object(map[string]any{"subscription": anyOut}),
	"session_move":      object(map[string]any{"state": textOut}),
	"review_trigger":    object(map[string]any{"created": boolOut, "reviews": listOut, "runs": listOut}),
	"review_cancel":     object(map[string]any{"reviews": listOut}),
	"automation_create": object(map[string]any{"automation": anyOut}),
	"automation_update": object(map[string]any{"automation": anyOut}),
	"report":            object(map[string]any{"id": textOut, "reminder": textOut}),
	"connector_list": object(map[string]any{
		"connectors": listOf(object(map[string]any{
			"key": textOut, "name": textOut, "transport": textOut, "status": textOut, "enabled": boolOut, "projectId": textOut, "inThisSession": boolOut,
		})),
	}),
	"connector_propose": object(map[string]any{"state": textOut, "key": textOut, "connectorKey": textOut, "next": textOut}),
	"actions":           object(map[string]any{"actions": anyOut, "action": anyOut}),

	"session_set_blockers": object(map[string]any{"sessionId": textOut, "blockers": listOf(object(map[string]any{"number": intOut, "url": textOut, "session": textOut}))}),
}
