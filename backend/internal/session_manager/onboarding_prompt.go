package sessionmanager

import (
	_ "embed"
	"strings"
)

// onboardingGuide is what the first-run chat's agent knows about Orchestrator
// and the only commands it may run. It replaces the standalone worker role
// for a session spawned with requestedOutput "onboarding", so the agent can
// answer from its first turn without reading a file. Edit the Markdown file,
// not this string; docs/onboarding.md explains the flow.
//
//go:embed onboarding_guide.md
var onboardingGuide string

func onboardingSystemPrompt() string {
	return strings.TrimSpace(onboardingGuide)
}
