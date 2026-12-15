package domain

// ClaudeInChromeMode is the app's choice for Claude Code's Claude in Chrome.
type ClaudeInChromeMode string

const (
	// ClaudeInChromeFollow leaves the choice to Claude's own setting.
	ClaudeInChromeFollow ClaudeInChromeMode = ""
	// ClaudeInChromeOn turns Claude in Chrome on for every Claude launch.
	ClaudeInChromeOn ClaudeInChromeMode = "on"
	// ClaudeInChromeOff turns Claude in Chrome off for every Claude launch.
	ClaudeInChromeOff ClaudeInChromeMode = "off"
)

// Valid reports whether m is a mode the app stores.
func (m ClaudeInChromeMode) Valid() bool {
	return m == ClaudeInChromeFollow || m == ClaudeInChromeOn || m == ClaudeInChromeOff
}

// ClaudeInChromeSignIn is how Claude Code is signed in, which decides whether
// Claude in Chrome can work: it needs a Claude plan.
type ClaudeInChromeSignIn string

const (
	// ClaudeInChromeSignInClaude is a Claude plan, signed in with /login.
	ClaudeInChromeSignInClaude ClaudeInChromeSignIn = "claude"
	// ClaudeInChromeSignInAPIKey is an Anthropic API key.
	ClaudeInChromeSignInAPIKey ClaudeInChromeSignIn = "api_key"
	// ClaudeInChromeSignInCloud is Amazon Bedrock, Google Vertex AI or Microsoft Foundry.
	ClaudeInChromeSignInCloud ClaudeInChromeSignIn = "cloud_provider"
	// ClaudeInChromeSignInNone is no sign-in at all.
	ClaudeInChromeSignInNone ClaudeInChromeSignIn = "none"
	// ClaudeInChromeSignInUnknown is a sign-in that could not be read.
	ClaudeInChromeSignInUnknown ClaudeInChromeSignIn = "unknown"
)

// ClaudeInChromeProgress is how far open Claude Code chats are in taking the
// current choice.
type ClaudeInChromeProgress struct {
	// Open counts the open Claude Code chats last checked.
	Open int
	// Restarting counts the chats still to restart, such as one mid-reply.
	Restarting int
	// Restarted counts the chats restarted since the choice last changed.
	Restarted int
}

// ClaudeInChromeOverride is a project whose environment sets Claude's own
// switch, which wins over the app's choice for its chats.
type ClaudeInChromeOverride struct {
	ProjectID string
	Name      string
	On        bool
}

// ClaudeInChromeStatus is what the Claude in Chrome settings page shows.
type ClaudeInChromeStatus struct {
	Mode ClaudeInChromeMode
	// ClaudeSetting is whether Claude's own setting turns it on.
	ClaudeSetting bool
	// Enabled is whether a chat in a project that sets nothing gets it.
	Enabled   bool
	SignIn    ClaudeInChromeSignIn
	Progress  ClaudeInChromeProgress
	Overrides []ClaudeInChromeOverride
}
