package gitrun

import (
	"reflect"
	"strings"
	"testing"
)

func TestProgressWriterReportsPhasesAndKeepsTheReason(t *testing.T) {
	type step struct {
		phase   Phase
		percent int // -1 when git printed none
		bytes   int64
	}
	var steps []step
	stderr := progressWriter{sizes: true, report: func(p Progress) {
		value := -1
		if p.Percent != nil {
			value = *p.Percent
		}
		steps = append(steps, step{p.Phase, value, p.Bytes})
	}}
	noise := strings.Repeat("warning: redirecting\n", 2*keptStderr/20)
	for _, chunk := range []string{
		"Cloning into '/tmp/.ao-clone-1'...\nremote: Enumerating objects: 3, done.\nremote: Coun",
		"ting objects: 100% (3/3), done.\n",
		strings.Repeat("Receiving objects:  50% (1/2), 1.00 MiB | 1.00 MiB/s\r", 2000),
		"Receiving objects:  50% (1/2), 2.50 MiB | 1.00 MiB/s\rReceiving objects: 100% (2/2), 3.00 MiB | 1.00 MiB/s, done.\nResolving deltas: 100% (1/1), done.\n",
		noise,
		"fatal: unable to access 'https://example.test/': Connection reset by peer\n",
	} {
		if _, err := stderr.Write([]byte(chunk)); err != nil {
			t.Fatal(err)
		}
	}
	// The same line again reports nothing; a new percent or size does.
	want := []step{
		{PhaseEnumeratingObjects, -1, 0}, {PhaseCountingObjects, 100, 0},
		{PhaseReceivingObjects, 50, 1 << 20}, {PhaseReceivingObjects, 50, 5 << 19}, {PhaseReceivingObjects, 100, 3 << 20}, {PhaseResolvingDeltas, 100, 0},
	}
	if !reflect.DeepEqual(steps, want) {
		t.Fatalf("steps = %v, want %v", steps, want)
	}
	if got := stderr.String(); strings.Contains(got, "Receiving objects") || !strings.Contains(got, "Connection reset by peer") || len(got) > keptStderr {
		t.Fatalf("kept %d bytes ending %q, want git's last lines without its progress", len(got), got[max(0, len(got)-80):])
	}
}
