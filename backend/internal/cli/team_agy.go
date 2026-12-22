package cli

import (
	"encoding/json"
	"io"
)

type agyTeamHookInput struct {
	InvocationNum      *int    `json:"invocationNum"`
	Result             *string `json:"result"`
	FullyIdle          bool    `json:"fullyIdle"`
	ContinuationActive bool    `json:"continuationActive"`
	TerminationReason  string  `json:"terminationReason"`
}

func (input agyTeamHookInput) handles(event string) bool {
	switch event {
	case "SessionStart":
		return true
	case "PreInvocation":
		// Agy starts at zero for each user turn.
		return input.InvocationNum != nil && *input.InvocationNum == 0
	case "PostToolUse":
		// Leave mail for the next hook if the client omits the tool output.
		return input.Result != nil
	case "Stop":
		return input.FullyIdle && !input.ContinuationActive &&
			input.TerminationReason != "USER_CANCELED" && input.TerminationReason != "ERROR"
	default:
		return false
	}
}

func (input agyTeamHookInput) writeResult(out io.Writer, event string, raw json.RawMessage) error {
	var team struct {
		Decision           string `json:"decision"`
		Reason             string `json:"reason"`
		HookSpecificOutput struct {
			AdditionalContext string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal(raw, &team); err != nil {
		return err
	}

	result := map[string]any{}
	context := team.HookSpecificOutput.AdditionalContext
	switch {
	case event == "Stop" && team.Decision == "block":
		result["decision"] = "continue"
		result["reason"] = team.Reason
	case event == "PostToolUse" && context != "":
		result["overwriteResult"] = *input.Result + "\n\n" + context
	case context != "":
		result["injectSteps"] = []map[string]map[string]string{
			{"systemMessage": {"systemMessage": context}},
		}
	}
	return json.NewEncoder(out).Encode(result)
}
