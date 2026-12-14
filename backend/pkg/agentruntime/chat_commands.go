package agentruntime

// HiddenChatCommands names the agent's built-in commands that the `/` menu leaves out because AO's own controls own them.
func HiddenChatCommands(harness Harness) []string {
	if harness == HarnessClaudeCode {
		return []string{"model", "effort", "fast", "auto-mode-setup"}
	}
	return nil
}
