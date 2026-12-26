package processalive

import (
	"os"
	"testing"
	"time"
)

func TestStartTimeOfThisProcessIsBetweenBootAndNow(t *testing.T) {
	start, err := StartTime(os.Getpid())
	if err != nil {
		t.Fatalf("StartTime: %v", err)
	}
	// ps reports whole seconds, so allow one second of truncation.
	if now := time.Now(); start.After(now.Add(time.Second)) {
		t.Fatalf("start %s is after now %s", start, now)
	}
	boot, err := BootTime()
	if err != nil {
		t.Fatalf("BootTime: %v", err)
	}
	if start.Before(boot.Add(-2 * time.Second)) {
		t.Fatalf("start %s is before boot %s", start, boot)
	}
}

func TestStartTimeRejectsInvalidPID(t *testing.T) {
	if _, err := StartTime(0); err == nil {
		t.Fatal("StartTime(0) returned no error")
	}
}
