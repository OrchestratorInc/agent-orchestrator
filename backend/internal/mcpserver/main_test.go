package mcpserver

import (
	"os"
	"testing"
)

func TestMain(m *testing.M) {
	_ = os.Unsetenv("AO_SHELL_TERMINAL")
	os.Exit(m.Run())
}
