package oacfile

import _ "embed"

//go:embed schema/ao-v1.schema.json
var schemaJSON []byte

// Schema returns the JSON Schema (draft 2020-12) of the file. It accepts every
// file Parse accepts; rules it cannot state (duration ranges, timezones, cron
// and RRULE grammar, byte limits, references) are checked by Parse and Check.
func Schema() []byte {
	out := make([]byte, len(schemaJSON))
	copy(out, schemaJSON)
	return out
}
