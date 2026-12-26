package chromerelay

import (
	"fmt"
	"slices"
	"testing"
	"time"
)

// The relay's own cost per command, apart from the network and the browser:
// framing, JSON and scheduling on both ends of one connection. Measured over
// loopback with an executor that answers at once, so what is left is what the
// relay adds on top of the round trip between AO Cloud and the machine. Real
// network numbers come from `ao browser relay latency` in a cloud session.
func TestRelayOverheadOnLoopback(t *testing.T) {
	const commands = 300
	c := startRelay(t, &Client{Exec: &fakeExec{}, Chrome: connectedChrome})
	c.next()
	samples := make([]time.Duration, 0, commands)
	for i := range commands {
		started := time.Now()
		c.send(cloudFrame{Type: "command", RequestID: fmt.Sprint("r", i), SessionID: "abc", Action: "get", Args: map[string]interface{}{"property": "url"}})
		if result := c.next(); result.OK == nil || !*result.OK {
			t.Fatalf("command %d: %+v", i, result)
		}
		samples = append(samples, time.Since(started))
	}
	stats := summarize(samples)
	t.Logf("relay overhead over %d commands on loopback: %s", commands, stats)
	// Loopback takes about a millisecond or less; the bound only catches a
	// relay that serializes or stalls (a busy CI machine under -race included).
	if stats.p95 > 250*time.Millisecond {
		t.Fatalf("relay overhead p95 = %v, want under 250ms on loopback", stats.p95)
	}
}

func BenchmarkRelayRoundTrip(b *testing.B) {
	c := startRelay(b, &Client{Exec: &fakeExec{}, Chrome: connectedChrome})
	c.next()
	b.ResetTimer()
	for i := range b.N {
		c.send(cloudFrame{Type: "command", RequestID: fmt.Sprint("r", i), SessionID: "abc", Action: "get", Args: map[string]interface{}{"property": "url"}})
		c.next()
	}
}

type latencyStats struct {
	min, p50, p95, max time.Duration
}

func (s latencyStats) String() string {
	return fmt.Sprintf("min %v, p50 %v, p95 %v, max %v", s.min, s.p50, s.p95, s.max)
}

func summarize(samples []time.Duration) latencyStats {
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	at := func(q float64) time.Duration { return sorted[int(q*float64(len(sorted)-1))] }
	return latencyStats{min: sorted[0], p50: at(0.5), p95: at(0.95), max: sorted[len(sorted)-1]}
}
