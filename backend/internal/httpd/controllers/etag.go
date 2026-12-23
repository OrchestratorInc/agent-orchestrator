package controllers

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// writeJSONWithETag writes v as JSON with a strong ETag of the encoded body, or
// answers 304 with no body when If-None-Match already names that tag.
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

// etagMatches reports whether the If-None-Match field values name etag or are
// "*". It ignores W/ prefixes because the remote listener's compression turns
// the tag weak. Every line is parsed in full, since an entity-tag may contain
// commas. A malformed line matches nothing: a needless 200 is safe, a wrong 304
// is not.
func etagMatches(values []string, etag string) bool {
	etag = strings.TrimPrefix(etag, "W/")
	matched := false
	for _, value := range values {
		tags, ok := parseIfNoneMatch(value)
		if !ok {
			return false
		}
		for _, tag := range tags {
			if tag == "*" {
				return len(values) == 1
			}
			if tag == etag {
				matched = true
			}
		}
	}
	return matched
}

// parseIfNoneMatch splits one If-None-Match field line into its members: "*"
// on its own, or a comma-separated list of entity-tags, each returned with its
// quotes and without a W/ prefix. It reports false for anything else, such as
// text between tags, a "*" inside a list, or a character no entity-tag may
// hold, like a space.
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
		if end < 0 || strings.IndexFunc(rest[1:end+1], notETagChar) >= 0 {
			return nil, false
		}
		tags = append(tags, rest[:end+2])
		rest = strings.TrimLeft(rest[end+2:], " \t")
		if rest != "" && rest[0] != ',' {
			return nil, false
		}
	}
}

// notETagChar reports a rune RFC 9110's etagc does not allow inside an
// entity-tag: anything but '!', '#' through '~', and bytes from 0x80 up.
func notETagChar(r rune) bool {
	return r != 0x21 && (r < 0x23 || r > 0x7e) && r < 0x80
}
