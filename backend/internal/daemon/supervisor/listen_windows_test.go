//go:build windows

package supervisor

import "testing"

func TestListenPerUser(t *testing.T) {
	alice, addr, err := Listen(`C:\Users\Alice\.ao\running.json`)
	if err != nil {
		t.Fatal(err)
	}
	defer alice.Close()
	// Shared with frontend/src/main/supervisor-link.test.ts.
	if addr != `\\.\pipe\ao-supervise-9b009c252a579a9571927114c308f251b8a516ded7e6f98694e94b5ed44e5729` {
		t.Fatalf("unexpected supervisor address %q", addr)
	}
	bob, other, err := Listen(`C:\Users\Bob\.ao\running.json`)
	if err != nil {
		t.Fatal(err)
	}
	defer bob.Close()
	if addr == other {
		t.Fatal("two default profiles share a supervisor pipe")
	}
}
