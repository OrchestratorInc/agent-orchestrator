//go:build !windows

package claudecode

func retryClaudeConfigIO(op func() error) error {
	return op()
}
