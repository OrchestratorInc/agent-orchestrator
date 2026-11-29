package kiro

import (
	"context"
	"os"
	"testing"
)

// TestMain keeps tests from probing whatever Kiro CLI the machine has: they
// see V2 unless a test sets Plugin.detectEngine itself.
func TestMain(m *testing.M) {
	defaultKiroEngineDetector = func(context.Context, string) kiroEngineInfo { return kiroEngineInfo{} }
	os.Exit(m.Run())
}
