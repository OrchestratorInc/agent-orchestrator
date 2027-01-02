package domain

import "regexp"

// SecretReference names a secret kept in 1Password: the ID of an account added
// in Settings and the secret's op:// reference. It never holds the value.
type SecretReference struct {
	AccountID string `json:"accountId"`
	Reference string `json:"reference"`
}

const maxSecretReferenceLength = 1024

var (
	secretReferencePattern = regexp.MustCompile(`^op://[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?(?:/[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?){2,3}(?:\?[a-z-]+=[A-Za-z0-9_-]+)?$`)
	secretAccountPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$`)
)

// Valid reports whether r names an account and has the op://vault/item/field shape.
func (r SecretReference) Valid() bool {
	return r.AccountID != "" && len(r.Reference) <= maxSecretReferenceLength && secretReferencePattern.MatchString(r.Reference)
}

// ValidSecretAccount reports whether account is a 1Password sign-in address or
// account ID that is safe to pass to op.
func ValidSecretAccount(account string) bool { return secretAccountPattern.MatchString(account) }
