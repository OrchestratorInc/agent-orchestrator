package agentaccount

import (
	"encoding/json"
	"strings"
	"time"
)

type usageReset struct {
	at      *time.Time
	invalid bool
}

func (r *usageReset) UnmarshalJSON(data []byte) error {
	*r = usageReset{}
	var raw *string
	if err := json.Unmarshal(data, &raw); err != nil {
		r.invalid = true
		return nil
	}
	if raw == nil {
		return nil
	}
	at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(*raw))
	if err != nil || at.UTC().Year() < 1 || at.UTC().Year() > 9999 {
		r.invalid = true
		return nil
	}
	r.at = &at
	return nil
}
