package agentaccount

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

var usageResetZone = regexp.MustCompile(`(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$`)

type usageReset struct {
	at      *time.Time
	invalid bool
}

func (r *usageReset) UnmarshalJSON(data []byte) error {
	var raw *string
	err := json.Unmarshal(data, &raw)
	*r = usageReset{invalid: err != nil}
	if raw == nil || r.invalid {
		return nil
	}
	value := strings.TrimSpace(*raw)
	at, err := time.Parse(time.RFC3339Nano, value)
	r.invalid = err != nil || !usageResetZone.MatchString(value) || at.UTC().Year() < 1 || at.UTC().Year() > 9999
	if !r.invalid {
		r.at = &at
	}
	return nil
}
