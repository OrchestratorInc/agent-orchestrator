package omp

import "testing"

// The session manager applies runtime env through this anonymous interface.
var _ interface {
	AugmentRuntimeEnv(map[string]string, string)
} = (*Plugin)(nil)

func TestAugmentRuntimeEnvForcesAgyFileTokenStorage(t *testing.T) {
	env := map[string]string{"AO_SESSION_ID": "s-1"}
	(&Plugin{}).AugmentRuntimeEnv(env, t.TempDir())
	if got := env[agyFileTokenStorageEnv]; got != "1" {
		t.Fatalf("%s = %q, want 1 so agy keeps OMP's grant out of the keychain", agyFileTokenStorageEnv, got)
	}
	if env["AO_SESSION_ID"] != "s-1" {
		t.Fatalf("other env changed: %v", env)
	}
}

func TestAugmentRuntimeEnvKeepsTheProjectValue(t *testing.T) {
	for _, value := range []string{"0", ""} {
		env := map[string]string{agyFileTokenStorageEnv: value}
		(&Plugin{}).AugmentRuntimeEnv(env, "")
		if got := env[agyFileTokenStorageEnv]; got != value {
			t.Fatalf("project value %q became %q", value, got)
		}
	}
	(&Plugin{}).AugmentRuntimeEnv(nil, "")
}

func TestAugmentRuntimeEnvKeepsAProjectValueInAnotherCaseWhereKeysFold(t *testing.T) {
	previous := envKeysCaseInsensitive
	t.Cleanup(func() { envKeysCaseInsensitive = previous })

	envKeysCaseInsensitive = true
	env := map[string]string{"agy_cli_force_file_token_storage": "0"}
	(&Plugin{}).AugmentRuntimeEnv(env, "")
	if _, added := env[agyFileTokenStorageEnv]; added || len(env) != 1 {
		t.Fatalf("env = %v, want only the project's lowercase value where keys fold", env)
	}

	envKeysCaseInsensitive = false
	env = map[string]string{"agy_cli_force_file_token_storage": "0"}
	(&Plugin{}).AugmentRuntimeEnv(env, "")
	if env[agyFileTokenStorageEnv] != "1" {
		t.Fatalf("env = %v, want the exact name set where keys are case-sensitive", env)
	}
}
