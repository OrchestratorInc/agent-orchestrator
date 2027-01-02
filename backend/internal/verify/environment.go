package verify

import (
	"slices"
	"strings"
)

// Environment is what the commands of a recipe, and the apps of a preview, get
// of env: what programs need to run, to find Docker and to reach the network.
// The code under test can be another person's, so a key in the shell stays out.
func Environment(env []string) []string {
	return only(env, func(name string) bool {
		return strings.HasPrefix(name, "AO_VERIFY_") || slices.Contains(passedOn, strings.ToUpper(name))
	})
}

var passedOn = []string{
	"PATH", "HOME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "XDG_RUNTIME_DIR",
	"USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "SYSTEMROOT", "COMSPEC", "PATHEXT",
	"DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
	"DOCKER_API_VERSION", "DOCKER_BUILDKIT", "DOCKER_DEFAULT_PLATFORM",
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
}

// recipeEnvironment is Environment with the way to this machine's Orchestrator,
// for the `ao` commands of a recipe.
func recipeEnvironment(env []string) []string {
	return append(Environment(env), only(env, func(name string) bool { return name == "AO_DATA_DIR" || name == "AO_RUN_FILE" })...)
}

// sessionBrowser is what `ao browser` needs of env to reach the session's
// browser, for the test of a run that has no browser of its own.
func sessionBrowser(env []string) []string {
	return only(env, func(name string) bool {
		return slices.Contains([]string{"AO_SESSION_ID", "AO_BROWSER_CAPABILITY", "AO_AGENT_BROWSER_URL", "AO_AGENT_BROWSER_TOKEN",
			"AO_SIDE_CONVERSATION_ID", "AO_SHELL_TERMINAL"}, name)
	})
}

func only(env []string, keep func(name string) bool) (kept []string) {
	for _, variable := range env {
		if name, _, _ := strings.Cut(variable, "="); keep(name) {
			kept = append(kept, variable)
		}
	}
	return kept
}
