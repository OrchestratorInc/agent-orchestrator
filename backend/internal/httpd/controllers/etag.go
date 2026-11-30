package controllers

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// writeJSONWithETag writes v as JSON with status 200, tagged with a strong
// ETag of the encoded body, and answers 304 with no body when the request's
// If-None-Match already names that tag. A client polling a read that has not
// changed then downloads nothing, though the daemon still builds the body to
// hash it. The remote listener's compression turns the tag weak (W/"..."), so
// the match ignores that prefix, as If-None-Match's weak comparison does.
func writeJSONWithETag(w http.ResponseWriter, r *http.Request, v any) {
	var body bytes.Buffer
	if err := json.NewEncoder(&body).Encode(v); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	sum := sha256.Sum256(body.Bytes())
	etag := `"` + base64.RawURLEncoding.EncodeToString(sum[:18]) + `"`
	h := w.Header()
	h.Set("ETag", etag)
	// Always revalidate; never serve a stored copy without asking.
	h.Set("Cache-Control", "private, no-cache")
	// The renderer reads the tag cross-origin.
	h.Add("Access-Control-Expose-Headers", "ETag")
	if etagMatches(r.Header.Values("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body.Bytes())
}

// etagMatches reports whether the If-None-Match field values name etag,
// compared weakly (a W/ prefix on either side is ignored), or are "*". A
// request may send the field on several lines, and an entity-tag may contain
// commas, so every line is read and the list is split only between quoted
// tags. Anything malformed ends the match without one.
func etagMatches(values []string, etag string) bool {
	etag = strings.TrimPrefix(etag, "W/")
	for _, rest := range values {
		for {
			rest = strings.TrimLeft(rest, " \t,")
			if rest == "" {
				break
			}
			if rest[0] == '*' {
				after := strings.TrimLeft(rest[1:], " \t")
				if after == "" || after[0] == ',' {
					return true
				}
				break
			}
			rest = strings.TrimPrefix(rest, "W/")
			if !strings.HasPrefix(rest, `"`) {
				break
			}
			end := strings.IndexByte(rest[1:], '"')
			if end < 0 {
				break
			}
			if rest[:end+2] == etag {
				return true
			}
			rest = rest[end+2:]
		}
	}
	return false
}
