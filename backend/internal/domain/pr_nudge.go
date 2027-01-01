package domain

import (
	"encoding/base64"
	"strings"
)

// PRNudgeClientIDPrefix marks a client message id minted for a PR reaction
// nudge. Chat only revalidates queued automation messages carrying it.
const PRNudgeClientIDPrefix = "pr-nudge:"

// PRNudgeClientID is the client message id a PR reaction nudge is sent under:
// the prefix, the reaction key (base64url, so URLs and colons survive), and a
// discriminator that keeps distinct sends distinct.
func PRNudgeClientID(key, discriminator string) string {
	return PRNudgeClientIDPrefix + base64.RawURLEncoding.EncodeToString([]byte(key)) + ":" + discriminator
}

// PRNudgeKeyFromClientID returns the reaction key a PRNudgeClientID carries.
func PRNudgeKeyFromClientID(clientMessageID string) (string, bool) {
	rest, ok := strings.CutPrefix(clientMessageID, PRNudgeClientIDPrefix)
	if !ok {
		return "", false
	}
	encoded, _, ok := strings.Cut(rest, ":")
	if !ok || encoded == "" {
		return "", false
	}
	key, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(key) == 0 {
		return "", false
	}
	return string(key), true
}
