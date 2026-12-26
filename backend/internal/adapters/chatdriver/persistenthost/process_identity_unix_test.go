//go:build !windows

package persistenthost

import (
	"errors"
	"testing"
	"time"
)

func TestUnixHostProcessAliveChecksBootAndStartTime(t *testing.T) {
	recorded := time.Date(2026, time.December, 21, 23, 2, 43, 0, time.UTC)
	boot := recorded.Add(-time.Hour)
	errUnknown := errors.New("unknown")
	for _, tc := range []struct {
		name    string
		alive   bool
		started time.Time
		startEr error
		boot    time.Time
		bootErr error
		want    bool
	}{
		{name: "same process", alive: true, started: recorded.Add(-time.Second), boot: boot, want: true},
		{name: "pid gone", alive: false, boot: boot, want: false},
		{name: "pid reused by a newer process", alive: true, started: recorded.Add(time.Minute), boot: boot, want: false},
		{name: "record from an earlier boot", alive: true, started: recorded.Add(2 * time.Hour), boot: recorded.Add(time.Hour), want: false},
		{name: "no start time keeps the pid answer", alive: true, startEr: errUnknown, boot: boot, want: true},
		{name: "no boot time still checks the start", alive: true, started: recorded.Add(time.Minute), bootErr: errUnknown, want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldAlive, oldStarted, oldBoot := processAlive, processStartTime, systemBootTime
			t.Cleanup(func() { processAlive, processStartTime, systemBootTime = oldAlive, oldStarted, oldBoot })
			processAlive = func(int) bool { return tc.alive }
			processStartTime = func(int) (time.Time, error) { return tc.started, tc.startEr }
			systemBootTime = func() (time.Time, error) { return tc.boot, tc.bootErr }
			if got := hostProcessAlive(4242, recorded); got != tc.want {
				t.Fatalf("hostProcessAlive = %v, want %v", got, tc.want)
			}
		})
	}
}
