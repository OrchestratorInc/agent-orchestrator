package sessionmove

import (
	"bytes"
	"path/filepath"
	"regexp"
	"strings"
)

// The rules of the desktop's folder upload (secretPathKind and
// contentHoldsSecret in frontend/src/main/cloud-folder-push.ts), with more
// credential folders and names, since these files come from anywhere on the
// computer.
var (
	secretLocalNames = map[string]bool{
		".netrc": true, ".pypirc": true, ".git-credentials": true, ".pgpass": true, "id_rsa": true, "id_dsa": true,
		"id_ecdsa": true, "id_ed25519": true, "credentials.json": true, "credentials": true, "known_hosts": true,
		"authorized_keys": true, ".htpasswd": true,
	}
	secretLocalExtensions = []string{".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".keychain", ".keychain-db", ".ppk", ".asc", ".gpg"}
	secretLocalFolders    = map[string]bool{
		".ssh": true, ".aws": true, ".gnupg": true, ".kube": true, ".docker": true, ".azure": true, ".password-store": true,
		"keychains": true, ".terraform.d": true,
	}
	secretLocalFolderPairs = [][2]string{{".config", "gcloud"}, {".config", "gh"}, {".config", "hub"}, {".config", "op"}}
	secretLocalWords       = map[string]bool{
		"token": true, "tokens": true, "secret": true, "secrets": true, "credential": true, "credentials": true,
		"password": true, "passwords": true, "passwd": true, "apikey": true, "apikeys": true,
	}
	keptEnvFiles       = map[string]bool{".env.example": true, ".env.sample": true, ".env.template": true}
	secretJSONPattern  = regexp.MustCompile(`^(?:client_secret.*|service-account.*)\.json$`)
	nameWordSeparators = regexp.MustCompile(`[^a-z0-9]+`)
)

// IsSecretLocalFile reports a file a move never copies, by its path alone:
// environment files, keys and key stores, tool and cloud credentials, anything
// in a credential folder, and a file whose name says it holds a token,
// secret, credential or password.
func IsSecretLocalFile(p string) bool {
	segments := strings.Split(strings.ToLower(filepath.ToSlash(p)), "/")
	name := segments[len(segments)-1]
	for i, segment := range segments[:len(segments)-1] {
		if secretLocalFolders[segment] {
			return true
		}
		for _, pair := range secretLocalFolderPairs {
			if segment == pair[0] && i+1 < len(segments)-1 && segments[i+1] == pair[1] {
				return true
			}
		}
	}
	if secretLocalNames[name] || secretJSONPattern.MatchString(name) {
		return true
	}
	if name == ".env" || strings.HasPrefix(name, ".env.") {
		return !keptEnvFiles[name]
	}
	for _, ext := range secretLocalExtensions {
		if strings.HasSuffix(name, ext) {
			return true
		}
	}
	for _, word := range nameWordSeparators.Split(name, -1) {
		if secretLocalWords[word] {
			return true
		}
	}
	return false
}

// secretContentKind reports a file whose content decides: .npmrc, *.pem and *.key.
func secretContentKind(p string) bool {
	name := strings.ToLower(filepath.Base(p))
	return name == ".npmrc" || strings.HasSuffix(name, ".pem") || strings.HasSuffix(name, ".key")
}

var (
	npmrcCredentialKey   = regexp.MustCompile(`(?i)_(?:authToken|auth|password)$`)
	npmrcEnvReference    = regexp.MustCompile(`^\$\{[A-Za-z_][A-Za-z0-9_]*\}$`)
	pemPrivateBlock      = regexp.MustCompile(`-----BEGIN [^\r\n-]*PRIVATE[^\r\n-]*-----`)
	pemPublicLabels      = `CERTIFICATE|TRUSTED CERTIFICATE|X509 CRL|PUBLIC KEY|RSA PUBLIC KEY|CERTIFICATE REQUEST|NEW CERTIFICATE REQUEST`
	pemPublicBlock       = regexp.MustCompile(`-----BEGIN (?:` + pemPublicLabels + `)-----`)
	pemPublicBlocks      = regexp.MustCompile(`(?s)-----BEGIN (` + pemPublicLabels + `)-----.*?-----END (` + pemPublicLabels + `)-----`)
	base64Run            = regexp.MustCompile(`^[A-Za-z0-9+/]{40,}={0,2}$`)
	settingLine          = regexp.MustCompile(`^\s*(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*=\s*\S`)
	certificateSettings  = map[string]bool{"subject": true, "issuer": true, "serial": true, "notbefore": true, "notafter": true, "depth": true}
	lineBreaks           = regexp.MustCompile(`\r\n|\r|\n`)
	utf16ByteOrderMarks  = [][]byte{{0xFF, 0xFE}, {0xFE, 0xFF}}
	upperCase, lowerCase = regexp.MustCompile(`[A-Z]`), regexp.MustCompile(`[a-z]`)
)

// ContentHoldsSecret reports a .npmrc, .pem or .key file that holds a
// credential: anything not plain text, a PEM private key, an .npmrc auth
// value other than an environment reference, or a .pem or .key file with
// anything beside PEM blocks of public material that could be a key.
func ContentHoldsSecret(p string, content []byte) bool {
	if bytes.IndexByte(content, 0) >= 0 {
		return true
	}
	for _, bom := range utf16ByteOrderMarks {
		if bytes.HasPrefix(content, bom) {
			return true
		}
	}
	text := string(content)
	if pemPrivateBlock.MatchString(text) {
		return true
	}
	if strings.ToLower(filepath.Base(p)) == ".npmrc" {
		return npmrcHoldsCredential(text)
	}
	return !pemPublicBlock.MatchString(text) || besidePublicBlocks(text)
}

func unquoted(value string) string {
	value = strings.TrimSpace(value)
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
		value = value[1 : len(value)-1]
	}
	return strings.TrimSpace(value)
}

func npmrcHoldsCredential(text string) bool {
	for _, line := range lineBreaks.Split(text, -1) {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok || !npmrcCredentialKey.MatchString(unquoted(key)) {
			continue
		}
		if value = unquoted(value); value != "" && !npmrcEnvReference.MatchString(value) {
			return true
		}
	}
	return false
}

func besidePublicBlocks(text string) bool {
	rest := pemPublicBlocks.ReplaceAllStringFunc(text, func(block string) string {
		m := pemPublicBlocks.FindStringSubmatch(block)
		if m[1] != m[2] {
			return block
		}
		return "\n"
	})
	for _, line := range lineBreaks.Split(rest, -1) {
		if m := settingLine.FindStringSubmatch(line); m != nil && !certificateSettings[strings.ToLower(m[1])] {
			return true
		}
		for _, word := range strings.Fields(line) {
			if base64Run.MatchString(word) && upperCase.MatchString(word) && lowerCase.MatchString(word) {
				return true
			}
		}
	}
	return false
}
