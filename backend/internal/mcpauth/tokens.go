package mcpauth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
)

// Token prefixes make a leaked token recognizable in logs and scanners.
const (
	accessTokenPrefix  = "aomcp_at_" //nolint:gosec // Token prefix, not a credential.
	refreshTokenPrefix = "aomcp_rt_" //nolint:gosec // Token prefix, not a credential.
)

// randomToken returns n random bytes, base64url-encoded without padding.
func randomToken(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// hashToken is the stored form of a token or code.
func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// pkceMatches checks an S256 code verifier against its challenge.
func pkceMatches(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 || !onlyChars(verifier, true) {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	got := base64.RawURLEncoding.EncodeToString(sum[:])
	return subtle.ConstantTimeCompare([]byte(got), []byte(challenge)) == 1
}

// validChallenge reports whether challenge is an S256 code challenge: the
// unpadded base64url form of a SHA-256 digest, always 43 characters.
func validChallenge(challenge string) bool {
	return len(challenge) == 43 && onlyChars(challenge, false)
}

// onlyChars reports whether s uses only base64url characters, plus "." and
// "~" when unreserved is set (RFC 7636 section 4.1's verifier alphabet).
func onlyChars(s string, unreserved bool) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-', c == '_':
		case unreserved && (c == '.' || c == '~'):
		default:
			return false
		}
	}
	return true
}

// writeOAuthJSON writes an OAuth JSON response that must never be cached.
func writeOAuthJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// writeOAuthError writes an RFC 6749 section 5.2 error.
func writeOAuthError(w http.ResponseWriter, status int, code, description string) {
	writeOAuthJSON(w, status, map[string]string{"error": code, "error_description": description})
}
