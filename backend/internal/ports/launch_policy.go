package ports

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"strings"
)

// ValidateLaunch checks structured inputs before any provider setup or command construction.
func ValidateLaunch(harness domain.AgentHarness, mode PermissionMode, model, effort string) error {
	if harness != "" && harness != domain.HarnessFake && !harness.IsKnown() {
		return errors.Errorf("%w: unknown provider", ErrChatPermissionModeUnsupported)
	}
	if err := mode.ValidateFor(harness); err != nil {
		return errors.Errorf("%w: %s", ErrChatPermissionModeUnsupported, err.Error())
	}
	for _, value := range []string{model, effort} {
		if strings.HasPrefix(strings.TrimSpace(value), "-") || strings.ContainsAny(value, "\x00\n\r") {
			return errors.New("model and effort must be single provider identifiers")
		}
	}
	return nil
}

func prepare(harness domain.AgentHarness, config AgentConfig, mode *PermissionMode, prompt *string) error {
	if err := config.Validate(); err != nil {
		return err
	}
	if err := config.Permissions.ValidateFor(harness); err != nil {
		return err
	}
	if *mode == "" {
		*mode = config.Permissions
	}
	if err := ValidateLaunch(harness, *mode, config.Model, config.Effort); err != nil {
		return err
	}
	if strings.IndexByte(*prompt, 0) >= 0 {
		return errors.New("invalid prompt encoding")
	}
	*prompt = TaskInput(*prompt)
	return nil
}

func TaskInput(prompt string) string {
	if text := strings.TrimSpace(prompt); strings.HasPrefix(text, "-") || strings.HasPrefix(text, "/") || strings.HasPrefix(text, "!") {
		return "Task data:\n" + prompt
	}
	return prompt
}

func SafeChatChoice(harness domain.AgentHarness, key, value string) bool {
	return harness == domain.HarnessClaudeCode && key == "mode" && value == "auto" || SafeProviderChoice(key, value)
}

func SafeProviderChoice(key, value string) bool {
	normalized := strings.NewReplacer("-", "", "_", "", " ", "", ".", "").Replace(strings.ToLower(strings.TrimSpace(key)))
	switch normalized {
	case "allowall", "autoapprove", "yolo", "bypasspermissions", "sandbox", "sandboxmode", "approvalsreviewer", "approvalpolicy", "permissionmode", "approvalmode", "permissions", "trustall", "autoaccept", "autopilot", "toolpolicy", "approval", "permission":
		return false
	case "mode", "sessionmode":
		switch value {
		case "manual", "default", "plan", "build", "ask", "agent", "ao-default", "interactive", "suggest",
			"https://agentclientprotocol.com/protocol/session-modes#plan", "https://agentclientprotocol.com/protocol/session-modes#agent":
			return true
		}
		return false
	}
	return !strings.HasPrefix(strings.TrimSpace(value), "-") && !strings.ContainsAny(value, "\x00\r\n")
}

// Prepare validates the final task policy before an adapter builds its argv.
func (cfg *LaunchConfig) Prepare(harness domain.AgentHarness) error {
	if strings.HasPrefix(strings.TrimSpace(cfg.NativeSessionID), "-") || strings.ContainsAny(cfg.NativeSessionID, "\x00\n\r") {
		return errors.New("invalid provider conversation ID")
	}
	return prepare(harness, cfg.Config, &cfg.Permissions, &cfg.Prompt)
}

// Prepare applies the same policy to a native resume and rejects option-shaped identities.
func (cfg *RestoreConfig) Prepare(harness domain.AgentHarness) error {
	id := cfg.Session.Metadata["agentSessionId"]
	if strings.HasPrefix(strings.TrimSpace(id), "-") || strings.ContainsAny(id, "\x00\n\r") {
		return errors.New("invalid provider conversation ID")
	}
	return prepare(harness, cfg.Config, &cfg.Permissions, &cfg.Prompt)
}
