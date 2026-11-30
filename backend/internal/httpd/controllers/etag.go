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
// commas, so every line is parsed in full and split only between quoted tags.
// A malformed line matches nothing: a needless 200 is safe, a wrong 304 is not.
func etagMatches(values []string, etag string) bool {
	etag = strings.TrimPrefix(etag, "W/")
	matched := false
	for _, value := range values {
		tags, ok := parseIfNoneMatch(value)
		if !ok {
			return false
		}
		for _, tag := range tags {
			if tag == "*" || tag == etag {
				matched = true
			}
		}
	}
	return matched
}

// parseIfNoneMatch splits one If-None-Match field line into its members: "*"
// on its own, or a comma-separated list of entity-tags, each returned with its
// quotes and without a W/ prefix. It reports false for anything else, such as
// text between tags or a "*" inside a list.
func parseIfNoneMatch(value string) ([]string, bool) {
	if strings.Trim(value, " \t") == "*" {
		return []string{"*"}, true
	}
	var tags []string
	rest := value
	for {
		rest = strings.TrimLeft(rest, " \t")
		if rest == "" {
			return tags, len(tags) > 0
		}
		if rest[0] == ',' { // an empty list member
			rest = rest[1:]
			continue
		}
		rest = strings.TrimPrefix(rest, "W/")
		if !strings.HasPrefix(rest, `"`) {
			return nil, false
		}
		end := strings.IndexByte(rest[1:], '"')
		if end < 0 {
			return nil, false
		}
		tags = append(tags, rest[:end+2])
		rest = strings.TrimLeft(rest[end+2:], " \t")
		if rest != "" && rest[0] != ',' {
			return nil, false
		}
	}
}
