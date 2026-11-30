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
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body.Bytes())
}

// etagMatches reports whether an If-None-Match header names etag, compared
// weakly (a W/ prefix on either side is ignored), or is "*".
func etagMatches(header, etag string) bool {
	if header == "" {
		return false
	}
	etag = strings.TrimPrefix(etag, "W/")
	for _, candidate := range strings.Split(header, ",") {
		candidate = strings.TrimPrefix(strings.TrimSpace(candidate), "W/")
		if candidate == "*" || candidate == etag {
			return true
		}
	}
	return false
}
