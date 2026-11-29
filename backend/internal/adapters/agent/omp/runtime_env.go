package omp

// agyFileTokenStorageEnv makes the Antigravity CLI (agy) keep its OAuth grant
// in a file instead of the operating system's credential store.
const agyFileTokenStorageEnv = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" //nolint:gosec // an environment variable's name, not a credential

// AugmentRuntimeEnv keeps OMP's Antigravity CLI sign-in out of the user's
// keychain. OMP signs agy in against a private folder and asks for file
// storage with SSH_TTY only. agy 1.5.16 and later ignore SSH_TTY, so the grant
// lands in the global macOS keychain entry instead, replacing the user's own
// agy login (the one AO's Agy harness uses), and OMP then reports that agy
// "did not write its isolated credential file". Forcing file storage protects
// that login; it does not make OMP's sign-in succeed, which needs an OMP fix
// (can1357/oh-my-pi#20363). A value the project already sets wins.
func (p *Plugin) AugmentRuntimeEnv(env map[string]string, _ string) {
	if env == nil {
		return
	}
	if _, set := env[agyFileTokenStorageEnv]; set {
		return
	}
	env[agyFileTokenStorageEnv] = "1"
}
