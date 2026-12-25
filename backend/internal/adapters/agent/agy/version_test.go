package agy

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCLIVersionRetriesAnEmptyAnswer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the agy CLI")
	}
	dir := t.TempDir()
	count := filepath.Join(dir, "count")
	binary := filepath.Join(dir, "agy")
	script := "#!/bin/sh\necho x >> '" + count + "'\nn=$(wc -l < '" + count + "')\n[ \"$n\" -eq 1 ] && exit 0\n[ \"$n\" -eq 2 ] && echo 1.5.16 && exit 0\necho 9.9.9\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"", "1.5.16", "1.5.16"} {
		got, err := CLIVersion(context.Background(), binary)
		if err != nil || got != want {
			t.Fatalf("call %d: CLIVersion = %q, %v; want %q", i+1, got, err, want)
		}
	}
}

func TestSupportsPrintUsage(t *testing.T) {
	for _, tc := range []struct {
		version string
		want    bool
	}{
		{"1.1.10", false},
		{"1.0.99", false},
		{"0.9.0", false},
		{"", false},
		{"unknown", false},
		{"1.1.11", true},
		{"1.1.12", true},
		{"1.2.0", true},
		{"1.5.20", true},
		{"agy 1.5.20", true},
	} {
		if got := SupportsPrintUsage(tc.version); got != tc.want {
			t.Errorf("SupportsPrintUsage(%q) = %v, want %v", tc.version, got, tc.want)
		}
	}
}
