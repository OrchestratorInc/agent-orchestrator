//go:build !windows

package claudecode

type claudeConfigRetry struct{}

func newClaudeConfigRetry() *claudeConfigRetry { return &claudeConfigRetry{} }

func (*claudeConfigRetry) again(error) bool { return false }
