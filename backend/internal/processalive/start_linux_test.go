//go:build linux

package processalive

import "testing"

func TestParseProcStartTicksSkipsTheCommandName(t *testing.T) {
	// Field 22 is 12345. The command name holds spaces and a ')'.
	stat := "4242 (ao (chat) host) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 3 0 12345 1000 50 18446744073709551615"
	got, err := parseProcStartTicks(stat)
	if err != nil || got != 12345 {
		t.Fatalf("parseProcStartTicks = %d, %v; want 12345", got, err)
	}
	if _, err := parseProcStartTicks("4242 (short) S 1"); err == nil {
		t.Fatal("a short stat line must give an error")
	}
}
