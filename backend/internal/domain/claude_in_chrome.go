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
