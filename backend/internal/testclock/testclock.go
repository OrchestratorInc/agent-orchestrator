// Package testclock speeds up the daemon's pacing waits for orchestrator evals.
package testclock

import (
	"os"
	"strconv"
	"time"
)

// ScaleEnv divides every pacing wait by its value; unset or below 1 leaves them as they are.
const ScaleEnv = "AO_TEST_TIME_SCALE"

var factor = func() float64 {
	f, err := strconv.ParseFloat(os.Getenv(ScaleEnv), 64)
	if err != nil || f < 1 {
		return 1
	}
	return f
}()

// Scale returns d divided by AO_TEST_TIME_SCALE.
func Scale(d time.Duration) time.Duration {
	return time.Duration(float64(d) / factor)
}
