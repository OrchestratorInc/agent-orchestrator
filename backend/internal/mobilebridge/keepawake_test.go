//go:build !windows

package mobilebridge

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A stand-in for caffeinate that just stays alive, so the test exercises the
// process lifecycle without touching the machine's power state.
func fakeCaffeinate(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "caffeinate")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexec sleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestKeepAwakeStartStop(t *testing.T) {
	k := &KeepAwake{binary: fakeCaffeinate(t), ownerPID: os.Getpid()}
	if k.Active() {
		t.Fatal("active before Start")
	}
	if err := k.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first := k.cmd
	if err := k.Start(); err != nil || k.cmd != first {
		t.Fatal("Start should be idempotent")
	}
	if !k.Active() {
		t.Fatal("not active after Start")
	}
	k.Stop()
	if k.Active() {
		t.Fatal("still active after Stop")
	}
	k.Stop() // idempotent
}

func TestKeepAwakeStartFailsForMissingBinary(t *testing.T) {
	k := &KeepAwake{binary: filepath.Join(t.TempDir(), "missing"), ownerPID: os.Getpid()}
	if err := k.Start(); err == nil {
		t.Fatal("expected Start to fail")
	}
	if k.Active() {
		t.Fatal("active after a failed Start")
	}
}

type fakeHold struct {
	idle, lid  bool
	lidReason  string
	lidStarts  int
	lidErr     error
	hasBattery bool
}

func (f *fakeHold) Start() error { f.idle = true; return nil }
func (f *fakeHold) Stop()        { f.idle, f.lid = false, false }
func (f *fakeHold) Active() bool { return f.idle }
func (f *fakeHold) HasBattery() bool {
	return f.hasBattery
}
func (f *fakeHold) ConfigureLid(on, _ bool) error {
	if on && f.lidErr != nil {
		return f.lidErr
	}
	if on && !f.lid {
		f.lidStarts++
		f.lidReason = ""
	}
	f.lid = on
	return nil
}
func (f *fakeHold) LidStatus() (bool, bool, string) {
	return true, f.lid && f.lidReason == "", f.lidReason
}

func newTestGuard(hold *fakeHold, battery *Battery) *AwakeGuard {
	g := NewAwakeGuard(hold)
	g.interval = 0
	g.readBattery = func() (Battery, error) { return *battery, nil }
	return g
}

func holdAwake(t *testing.T, g *AwakeGuard, lid bool) {
	t.Helper()
	if err := g.Start(); err != nil {
		t.Fatal(err)
	}
	if err := g.ConfigureLid(lid, false); err != nil {
		t.Fatal(err)
	}
}

func TestAwakeGuardReleasesEveryHoldAtTheBatteryStop(t *testing.T) {
	battery := Battery{OnBattery: true, Percent: 40}
	hold := &fakeHold{hasBattery: true}
	g := newTestGuard(hold, &battery)
	defer g.Stop()
	holdAwake(t, g, true)

	battery.Percent, hold.lidReason = 9, "low_battery"
	g.check()
	if hold.idle || hold.lid {
		t.Fatalf("still held at 9%%: %+v", hold)
	}
	if _, _, reason := g.LidStatus(); reason != "low_battery" || g.PauseReason() != "low_battery" {
		t.Fatalf("reason = %q, pause = %q", reason, g.PauseReason())
	}

	battery.Percent = 10
	g.check()
	if hold.idle {
		t.Fatal("held again at the threshold")
	}
	battery.OnBattery = false
	g.check()
	if !hold.idle || !hold.lid || hold.lidStarts != 2 || g.PauseReason() != "" {
		t.Fatalf("not restored with a new lid lease after charging: %+v, pause %q", hold, g.PauseReason())
	}
}

func TestAwakeGuardRetriesAFailedLidRestore(t *testing.T) {
	battery := Battery{OnBattery: true, Percent: 5}
	hold := &fakeHold{hasBattery: true}
	g := newTestGuard(hold, &battery)
	defer g.Stop()
	holdAwake(t, g, true)

	battery.OnBattery, hold.lidErr = false, errors.New("lease write failed")
	g.check()
	g.check()
	if !hold.idle || hold.lid {
		t.Fatalf("want idle only while the lid hold fails: %+v", hold)
	}
	hold.lidErr = nil
	g.check()
	if !hold.lid {
		t.Fatal("lid hold not restored once it could be")
	}

	battery.OnBattery, hold.lidReason = true, "low_battery"
	g.check()
	battery.OnBattery, hold.lidErr = false, errors.New("lease write failed")
	g.check()
	if err := g.ConfigureLid(false, false); err != nil {
		t.Fatal(err)
	}
	hold.lidErr = nil
	g.check()
	if hold.lid {
		t.Fatal("retried after closed-lid wake was turned off")
	}
}

func TestAwakeGuardReadsTheBatteryForAnIdleOnlyHold(t *testing.T) {
	battery := Battery{OnBattery: true, Percent: 40}
	hold := &fakeHold{hasBattery: true}
	g := newTestGuard(hold, &battery)
	defer g.Stop()
	holdAwake(t, g, false)
	g.check()
	battery.Percent = 9
	for range awakeGuardBatteryEvery {
		g.check()
	}
	if hold.idle || g.PauseReason() != "low_battery" {
		t.Fatalf("still held at 9%%: %+v", hold)
	}
	battery.Percent = 11
	g.check()
	if !hold.idle || hold.lidStarts != 0 {
		t.Fatalf("not restored as an idle-only hold: %+v", hold)
	}
}

func TestAwakeGuardFollowsTheHelpersSafetyStop(t *testing.T) {
	for _, reason := range []string{"low_battery", "critical_heat", "battery_unknown"} {
		battery := Battery{OnBattery: true, Percent: 50}
		hold := &fakeHold{hasBattery: true}
		g := newTestGuard(hold, &battery)
		holdAwake(t, g, true)
		hold.lidReason = reason
		g.check()
		if hold.idle || g.PauseReason() != reason {
			t.Fatalf("%s: %+v, pause %q", reason, hold, g.PauseReason())
		}
		g.check()
		if recovered := hold.idle; recovered != (reason == "low_battery") {
			t.Fatalf("%s: recovered = %v", reason, recovered)
		}
		g.Stop()
		holdAwake(t, g, true)
		if !hold.idle || g.PauseReason() != "" {
			t.Fatalf("%s: off and on did not retry", reason)
		}
		g.Stop()
	}
}

func TestAwakeGuardStartsPausedOnALowBattery(t *testing.T) {
	battery := Battery{OnBattery: true, Percent: 5}
	hold := &fakeHold{hasBattery: true}
	g := newTestGuard(hold, &battery)
	holdAwake(t, g, true)
	if hold.idle || hold.lid || g.PauseReason() != "low_battery" {
		t.Fatalf("held at 5%%: %+v, pause %q", hold, g.PauseReason())
	}
	g.Stop()
	battery.OnBattery = false
	g.check()
	if hold.idle || g.PauseReason() != "" {
		t.Fatalf("revived after off: %+v", hold)
	}
}

func TestAwakeGuardKeepsHoldingWithoutABatteryReading(t *testing.T) {
	hold := &fakeHold{hasBattery: true}
	g := newTestGuard(hold, &Battery{})
	g.readBattery = func() (Battery, error) { return Battery{}, errors.New("pmset failed") }
	defer g.Stop()
	holdAwake(t, g, false)
	g.check()
	if !hold.idle {
		t.Fatal("a failed reading is not a low battery")
	}
}

func TestParseBattery(t *testing.T) {
	for _, tc := range []struct {
		name, out string
		want      Battery
		fails     bool
	}{
		{"battery", "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=22806627)\t9%; discharging; 0:20 remaining present: true\n", Battery{OnBattery: true, Percent: 9}, false},
		{"charging", "Now drawing from 'AC Power'\n -InternalBattery-0 (id=22806627)\t39%; charging; 1:20 remaining present: true\n", Battery{Percent: 39}, false},
		{"no battery", "Now drawing from 'AC Power'\n", Battery{}, false},
		{"no reading", "Now drawing from 'Battery Power'\n", Battery{}, true},
		{"empty", "", Battery{}, true},
	} {
		got, err := parseBattery(tc.out)
		if got != tc.want || (err != nil) != tc.fails {
			t.Errorf("%s: %+v, %v", tc.name, got, err)
		}
	}
}
