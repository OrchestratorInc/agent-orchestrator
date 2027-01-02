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
	if addr != `\\.\pipe\ao-supervise-121978bfa304c421563296969a770ad7751cfc950e9aa636e51e7d52165f9657` {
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
