package usagelimit

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

var resetZone = regexp.MustCompile(`(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$`)

// Reset is a reported reset time; Invalid means one was sent but cannot be used.
type Reset struct {
	At      *time.Time
	Invalid bool
}

// UnmarshalJSON never fails, so one bad reset time cannot lose the whole reading.
func (r *Reset) UnmarshalJSON(data []byte) error {
	var raw *string
	err := json.Unmarshal(data, &raw)
	*r = Reset{Invalid: err != nil}
	if raw == nil || r.Invalid {
		return nil
	}
	value := strings.TrimSpace(*raw)
	at, err := time.Parse(time.RFC3339Nano, value)
	r.Invalid = err != nil || !resetZone.MatchString(value) || at.UTC().Year() < 1 || at.UTC().Year() > 9999
	if !r.Invalid {
		r.At = &at
	}
	return nil
}
