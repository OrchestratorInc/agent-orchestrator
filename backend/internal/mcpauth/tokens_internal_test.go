package mcpauth

import (
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"testing"
)

func TestPKCEAlphabet(t *testing.T) {
	challenge := func(v string) string {
		sum := sha256.Sum256([]byte(v))
		return base64.RawURLEncoding.EncodeToString(sum[:])
	}
	good := strings.Repeat("aZ09-._~", 6)
	if !pkceMatches(good, challenge(good)) {
		t.Fatal("verifier with every allowed character refused")
	}
	for _, bad := range []string{strings.Repeat("a", 42) + "!", strings.Repeat("a", 42) + " ", strings.Repeat("a", 42) + "é"} {
		if pkceMatches(bad, challenge(bad)) {
			t.Errorf("verifier %q accepted", bad)
		}
	}
	if !validChallenge(challenge(good)) {
		t.Fatal("real S256 challenge refused")
	}
	for _, bad := range []string{challenge(good)[:42], challenge(good) + "A", challenge(good)[:42] + "~", challenge(good)[:42] + "="} {
		if validChallenge(bad) {
			t.Errorf("challenge %q accepted", bad)
		}
	}
}
