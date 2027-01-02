package agentauth

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

func stubDeviceEnvironment(t *testing.T) (published, withdrawn map[string]string) {
	t.Helper()
	published, withdrawn = map[string]string{}, map[string]string{}
	previousPublish, previousUnpublish := publishProviderKey, unpublishProviderKey
	publishProviderKey = func(_ context.Context, name, value, _ string) error {
		published[name] = value
		return nil
	}
	unpublishProviderKey = func(_ context.Context, name, _ string) error {
		withdrawn[name] = ""
		return nil
	}
	t.Cleanup(func() { publishProviderKey, unpublishProviderKey = previousPublish, previousUnpublish })
	allowDeviceEnvironment(t)
	return published, withdrawn
}

// allowDeviceEnvironment lets tests whose OS environment calls are stubbed
// share keys on platforms where AO does not publish them.
func allowDeviceEnvironment(t *testing.T) {
	t.Helper()
	previous := deviceSupported
	deviceSupported = true
	t.Cleanup(func() { deviceSupported = previous })
}

func TestProviderKeysListSharedProvidersWithoutValues(t *testing.T) {
	stubDeviceEnvironment(t)
	t.Setenv("ANTHROPIC_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "ANTHROPIC_API_KEY", "sk-ant-test-secret-1234", false); err != nil {
		t.Fatal(err)
	}
	keys, err := svc.ProviderKeys(t.Context())
	if err != nil || len(keys) == 0 {
		t.Fatalf("ProviderKeys = %v, %v", keys, err)
	}
	if len(keys[0].Agents) < len(keys[len(keys)-1].Agents) {
		t.Fatal("shared provider keys are not listed first")
	}
	for _, key := range keys {
		if key.Name != "ANTHROPIC_API_KEY" {
			continue
		}
		if !key.Configured || key.Hint != "1234" || key.Device || !key.Checkable || len(key.Agents) < 2 {
			t.Fatalf("Anthropic key = %+v", key)
		}
		return
	}
	t.Fatal("Anthropic key missing")
}

func TestSaveProviderKeyPublishesOnlyWhenChosen(t *testing.T) {
	published, withdrawn := stubDeviceEnvironment(t)
	t.Setenv("OPENAI_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "openai-secret", false); err != nil {
		t.Fatal(err)
	}
	if len(published) != 0 || len(withdrawn) != 0 {
		t.Fatalf("touched device environment: published %v, withdrawn %v", published, withdrawn)
	}
	// An empty secret keeps the saved key and only changes the device setting.
	key, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "", true)
	if err != nil || !key.Device || published["OPENAI_API_KEY"] != "openai-secret" {
		t.Fatalf("publish = %+v, %v, %v", key, published, err)
	}
	key, err = svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "", false)
	if _, ok := withdrawn["OPENAI_API_KEY"]; err != nil || key.Device || !ok {
		t.Fatalf("withdraw = %+v, %v, %v", key, withdrawn, err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "PATH", "value", false); err == nil {
		t.Fatal("accepted an unreviewed variable")
	}
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "", false); err == nil {
		t.Fatal("saved an empty key")
	}
}

func TestRemoveProviderKeyWithdrawsOnlyWhatAOPublished(t *testing.T) {
	_, withdrawn := stubDeviceEnvironment(t)
	t.Setenv("LLM_API_KEY", "")
	t.Setenv("LLM_MODEL", "")
	t.Setenv("XAI_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("openhands"), nil, nil, dir)
	if _, err := svc.StartLoginWithOptions(t.Context(), "openhands", "env_LLM_API_KEY", "test-secret", LoginOptions{Model: "openai/gpt-5", Device: new(true)}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "XAI_API_KEY", "xai-secret", false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "LLM_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "XAI_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	if _, ok := withdrawn["LLM_MODEL"]; !ok {
		t.Fatalf("companion model stayed in the device environment: %v", withdrawn)
	}
	if _, ok := withdrawn["XAI_API_KEY"]; ok {
		t.Fatal("withdrew a variable AO never published")
	}
	keys, err := providerkeys.Load(dir)
	if err != nil || len(keys) != 0 || os.Getenv("LLM_API_KEY") != "" || os.Getenv("LLM_MODEL") != "" {
		t.Fatalf("keys after removal = %v, %v", keys, err)
	}
}

func TestEnvironmentLoginReusesSavedKey(t *testing.T) {
	stubDeviceEnvironment(t)
	t.Setenv("LLM_API_KEY", "")
	t.Setenv("LLM_MODEL", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("openhands"), nil, nil, dir)
	if _, err := svc.StartLoginWithModel(t.Context(), "openhands", "env_LLM_API_KEY", "", "openai/gpt-5"); err == nil {
		t.Fatal("accepted an empty key with nothing saved")
	}
	if _, err := svc.SaveProviderKey(t.Context(), "LLM_API_KEY", "saved-secret", false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartLoginWithModel(t.Context(), "openhands", "env_LLM_API_KEY", "", "anthropic/claude-sonnet-4-5"); err != nil {
		t.Fatal(err)
	}
	keys, err := providerkeys.Load(dir)
	if err != nil || keys["LLM_API_KEY"] != "saved-secret" || keys["LLM_MODEL"] != "anthropic/claude-sonnet-4-5" {
		t.Fatalf("keys = %v, %v", keys, err)
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "codex", "browser", "", LoginOptions{Device: new(true)}); err == nil {
		t.Fatal("accepted a device setting for a native login")
	}
}

func TestHarnessPanelClaimsItsKey(t *testing.T) {
	stubDeviceEnvironment(t)
	t.Setenv("ANTHROPIC_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("claude"), nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "ANTHROPIC_API_KEY", "page-key", false); err != nil {
		t.Fatal(err)
	}
	if _, withhold, _ := providerkeys.ForSession(dir, "claude-code"); len(withhold) != 1 {
		t.Fatalf("a key saved for another harness reached Claude Code: withhold=%v", withhold)
	}
	if _, err := svc.StartLogin(t.Context(), "claude-code", "env_ANTHROPIC_API_KEY", "panel-key"); err != nil {
		t.Fatal(err)
	}
	if inject, withhold, _ := providerkeys.ForSession(dir, "claude-code"); len(withhold) != 0 || inject["ANTHROPIC_API_KEY"] != "panel-key" {
		t.Fatalf("Claude Code's own key was withheld: inject=%v withhold=%v", inject, withhold)
	}
}

func TestFailedSaveNeverLeavesAnUntrackedDeviceKey(t *testing.T) {
	published, withdrawn := stubDeviceEnvironment(t)
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	// Make AO's key store unwritable after the device marker exists.
	if err := os.WriteFile(filepath.Join(dir, "provider-api-keys.json"), []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-secret", true); err == nil {
		t.Fatal("reported success with an unreadable key store")
	}
	device, _ := providerkeys.DeviceNames(dir)
	if _, stillPublished := published["GROQ_API_KEY"]; stillPublished {
		if _, ok := withdrawn["GROQ_API_KEY"]; !ok || device["GROQ_API_KEY"] {
			t.Fatalf("published key left behind: published=%v withdrawn=%v device=%v", published, withdrawn, device)
		}
	}
}

func TestSaveProviderKeyLeavesTheUsersOwnDeviceValue(t *testing.T) {
	stubDeviceEnvironment(t)
	publishProviderKey = func(context.Context, string, string, string) error { return providerkeys.ErrUserValue }
	t.Setenv("OPENAI_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	_, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "ao-secret", true)
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "AGENT_AUTH_DEVICE_ENV_TAKEN" {
		t.Fatalf("err = %v, want AGENT_AUTH_DEVICE_ENV_TAKEN", err)
	}
	keys, _ := providerkeys.Load(dir)
	device, _ := providerkeys.DeviceNames(dir)
	if keys["OPENAI_API_KEY"] != "" || device["OPENAI_API_KEY"] {
		t.Fatalf("refused save left state: keys=%v device=%v", keys, device)
	}
}

func TestSaveProviderKeyReplacesOnlyAOsOwnDeviceCopy(t *testing.T) {
	stubDeviceEnvironment(t)
	var previous []string
	publishProviderKey = func(_ context.Context, _, _, prior string) error {
		previous = append(previous, prior)
		return nil
	}
	t.Setenv("OPENAI_API_KEY", "")
	svc := NewWithAgentResolver(nil, nil, nil, t.TempDir())
	if _, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "first-secret", false); err != nil {
		t.Fatal(err)
	}
	// A key saved without sharing was never AO's copy in the OS environment.
	if _, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "second-secret", true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "OPENAI_API_KEY", "third-secret", true); err != nil {
		t.Fatal(err)
	}
	if len(previous) != 2 || previous[0] != "" || previous[1] != "second-secret" {
		t.Fatalf("previous values = %q", previous)
	}
}

func TestDeviceWithdrawalNeverBlocksRemoval(t *testing.T) {
	stubDeviceEnvironment(t)
	var withdrawnValue string
	unpublishProviderKey = func(_ context.Context, _, value string) error {
		withdrawnValue = value
		return errors.New("no user bus")
	}
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	key, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-secret", true)
	if err != nil || !key.DeviceAvailable {
		t.Fatalf("save = %+v, %v", key, err)
	}
	off, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "", false)
	if err != nil {
		t.Fatalf("turning sharing off failed: %v", err)
	}
	// The user hears that apps outside AO may still see it.
	if !off.WithdrawFailed {
		t.Fatal("turning sharing off did not report the failed withdrawal")
	}
	if withdrawnValue != "groq-secret" {
		t.Fatalf("withdrew %q, want AO's copy", withdrawnValue)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "", true); err != nil {
		t.Fatal(err)
	}
	removed, err := svc.RemoveProviderKey(t.Context(), "GROQ_API_KEY", "")
	if err != nil {
		t.Fatalf("removal failed: %v", err)
	}
	if !removed.WithdrawFailed || removed.Configured {
		t.Fatalf("removal = %+v, want it done and the failed withdrawal reported", removed)
	}
	keys, err := providerkeys.Load(dir)
	if err != nil || keys["GROQ_API_KEY"] != "" {
		t.Fatalf("key survived removal: %v, %v", keys, err)
	}
}

func TestFailedSaveRestoresTheEarlierSharedValue(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a data directory the test user cannot write")
	}
	published, _ := stubDeviceEnvironment(t)
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-old", true); err != nil {
		t.Fatal(err)
	}
	// The device marker is already set, so only the key store write fails.
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-new", true); err == nil {
		t.Fatal("reported success with an unwritable key store")
	}
	keys, _ := providerkeys.Load(dir)
	if keys["GROQ_API_KEY"] != "groq-old" || published["GROQ_API_KEY"] != "groq-old" {
		t.Fatalf("store has %q but the user environment has %q", keys["GROQ_API_KEY"], published["GROQ_API_KEY"])
	}
}

func TestFailedPublishNeverUnsetsAValueAONeverPublished(t *testing.T) {
	_, withdrawn := stubDeviceEnvironment(t)
	publishProviderKey = func(context.Context, string, string, string) error { return errors.New("no user bus") }
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-secret", true); err == nil {
		t.Fatal("reported success without publishing")
	}
	// The user may already hold this exact value; AO put nothing there.
	if _, ok := withdrawn["GROQ_API_KEY"]; ok {
		t.Fatal("withdrew a value AO never published")
	}
	if device, _ := providerkeys.DeviceNames(dir); device["GROQ_API_KEY"] {
		t.Fatal("left a device marker for a key AO never published")
	}
}

func TestPublishUndoRunsAfterTheRequestEnds(t *testing.T) {
	stubDeviceEnvironment(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var cleanupErr error
	unpublishProviderKey = func(cleanupCtx context.Context, _, _ string) error {
		cleanupErr = cleanupCtx.Err()
		return nil
	}
	// The request ends right after publishing, so the store write fails.
	publishProviderKey = func(context.Context, string, string, string) error {
		cancel()
		return nil
	}
	t.Setenv("GROQ_API_KEY", "")
	svc := NewWithAgentResolver(nil, nil, nil, t.TempDir())
	if _, err := svc.SaveProviderKey(ctx, "GROQ_API_KEY", "groq-secret", true); err == nil {
		t.Fatal("saved after the request ended")
	}
	if cleanupErr != nil {
		t.Fatalf("cleanup ran with an ended context: %v", cleanupErr)
	}
}

func TestSharingNeverRemovesTheUsersIdenticalValue(t *testing.T) {
	_, withdrawn := stubDeviceEnvironment(t)
	// The user's environment already holds exactly this key.
	publishProviderKey = func(context.Context, string, string, string) error { return providerkeys.ErrAlreadySet }
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	key, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-secret", true)
	if err != nil || !key.Device {
		t.Fatalf("save = %+v, %v", key, err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "", false); err != nil {
		t.Fatal(err)
	}
	if _, ok := withdrawn["GROQ_API_KEY"]; ok {
		t.Fatal("removed the user's own value from their environment")
	}
	users, _ := providerkeys.UserValueNames(dir)
	device, _ := providerkeys.DeviceNames(dir)
	if users["GROQ_API_KEY"] || device["GROQ_API_KEY"] {
		t.Fatalf("markers left after sharing was turned off: users=%v device=%v", users, device)
	}
}

// A withdrawal that worked, or had nothing to withdraw, reports nothing.
func TestSuccessfulWithdrawalReportsNoFailure(t *testing.T) {
	stubDeviceEnvironment(t)
	t.Setenv("GROQ_API_KEY", "")
	svc := NewWithAgentResolver(nil, nil, nil, t.TempDir())
	if key, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-secret", true); err != nil || key.WithdrawFailed {
		t.Fatalf("save = %+v, %v", key, err)
	}
	if key, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "", false); err != nil || key.WithdrawFailed {
		t.Fatalf("turning sharing off = %+v, %v", key, err)
	}
	if key, err := svc.RemoveProviderKey(t.Context(), "GROQ_API_KEY", ""); err != nil || key.WithdrawFailed {
		t.Fatalf("removal = %+v, %v", key, err)
	}
	keys, err := svc.ProviderKeys(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range keys {
		if key.WithdrawFailed {
			t.Fatalf("the list reports a withdrawal for %s", key.Name)
		}
	}
}

// A value that was the user's stops being theirs once they clear it and AO
// publishes a replacement, so turning sharing off or removing the key takes
// AO's copy back out.
func TestPublishingAReplacementTakesOverTheUsersName(t *testing.T) {
	stubDeviceEnvironment(t)
	calls := 0
	publishProviderKey = func(context.Context, string, string, string) error {
		calls++
		if calls == 1 {
			return providerkeys.ErrAlreadySet // the user already had this exact value
		}
		return nil // they cleared it since; AO's replacement goes in
	}
	var unpublished []string
	unpublishProviderKey = func(_ context.Context, _, value string) error {
		unpublished = append(unpublished, value)
		return nil
	}
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-users-own", true); err != nil {
		t.Fatal(err)
	}
	if users, _ := providerkeys.UserValueNames(dir); !users["GROQ_API_KEY"] {
		t.Fatal("the user's identical value was not recorded as theirs")
	}
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-replacement", true); err != nil {
		t.Fatal(err)
	}
	if users, _ := providerkeys.UserValueNames(dir); users["GROQ_API_KEY"] {
		t.Fatal("AO's published replacement is still marked as the user's")
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "GROQ_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	if len(unpublished) != 1 || unpublished[0] != "groq-replacement" {
		t.Fatalf("withdrew %q, want AO's replacement", unpublished)
	}
}

// A replacement save that fails after AO published leaves the name as it was:
// AO's copy is taken back out and the name is the user's again.
func TestFailedReplacementSaveGivesTheNameBackToTheUser(t *testing.T) {
	stubDeviceEnvironment(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	publishProviderKey = func(context.Context, string, string, string) error {
		calls++
		if calls == 1 {
			return providerkeys.ErrAlreadySet
		}
		cancel() // the request ends right after publishing, so the save fails
		return nil
	}
	var unpublished []string
	unpublishProviderKey = func(_ context.Context, _, value string) error {
		unpublished = append(unpublished, value)
		return nil
	}
	t.Setenv("GROQ_API_KEY", "")
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)
	if _, err := svc.SaveProviderKey(t.Context(), "GROQ_API_KEY", "groq-users-own", true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveProviderKey(ctx, "GROQ_API_KEY", "groq-replacement", true); err == nil {
		t.Fatal("saved after the request ended")
	}
	if users, _ := providerkeys.UserValueNames(dir); !users["GROQ_API_KEY"] {
		t.Fatal("the failed save did not give the name back to the user")
	}
	if len(unpublished) == 0 || unpublished[len(unpublished)-1] != "groq-replacement" {
		t.Fatalf("withdrew %q, want AO's replacement taken back out", unpublished)
	}
	if keys, _ := providerkeys.Load(dir); keys["GROQ_API_KEY"] != "groq-users-own" {
		t.Fatalf("stored key = %q, want the earlier one", keys["GROQ_API_KEY"])
	}
}

// The login panel is where keys are set, so it hears when turning sharing
// off left AO's copy in the user environment.
func TestKeyLoginReportsAWithdrawalThatFailed(t *testing.T) {
	stubDeviceEnvironment(t)
	unpublishProviderKey = func(context.Context, string, string) error { return errors.New("no user bus") }
	t.Setenv("OPENAI_API_KEY", "")
	t.Cleanup(func() { _ = providerkeys.RestoreInherited("OPENAI_API_KEY") })
	svc := NewWithAgentResolver(foundExecutable("goose"), nil, nil, t.TempDir())
	t.Cleanup(svc.Close)
	shared, err := svc.StartLoginWithOptions(t.Context(), "goose", "env_OPENAI_API_KEY", "sk-goose-secret", LoginOptions{Device: new(true)})
	if err != nil || shared.Status != "succeeded" || shared.WithdrawFailed {
		t.Fatalf("sharing = %+v, %v", shared, err)
	}
	off, err := svc.StartLoginWithOptions(t.Context(), "goose", "env_OPENAI_API_KEY", "", LoginOptions{Device: new(false)})
	if err != nil || off.Status != "succeeded" {
		t.Fatalf("turning sharing off = %+v, %v; want it saved", off, err)
	}
	if !off.WithdrawFailed {
		t.Fatal("the login did not report that AO's copy could not be withdrawn")
	}
	if found, err := svc.Login(t.Context(), "goose", off.ID); err != nil || !found.WithdrawFailed {
		t.Fatalf("polled login = %+v, %v; want the warning kept", found, err)
	}
}

func TestRemoveProviderKeyChecksExpectedRevision(t *testing.T) {
	stubDeviceEnvironment(t)
	var unpublished []string
	unpublishProviderKey = func(_ context.Context, _, value string) error {
		unpublished = append(unpublished, value)
		return nil
	}
	t.Setenv("COMMAND_CODE_API_KEY", "")
	t.Cleanup(func() { _ = providerkeys.RestoreInherited("COMMAND_CODE_API_KEY") })
	dir := t.TempDir()
	svc := NewWithAgentResolver(nil, nil, nil, dir)

	first, err := svc.SaveProviderKey(t.Context(), "COMMAND_CODE_API_KEY", "sk-first-secret-1111", true)
	if err != nil {
		t.Fatal(err)
	}
	if first.Revision == "" {
		t.Fatal("saved key revision is empty")
	}

	second, err := svc.SaveProviderKey(t.Context(), "COMMAND_CODE_API_KEY", "sk-second-secret-2222", true)
	if err != nil {
		t.Fatal(err)
	}
	if second.Revision == "" || second.Revision == first.Revision {
		t.Fatalf("replacement revision = %q, first = %q; want distinct non-empty revision", second.Revision, first.Revision)
	}

	_, err = svc.RemoveProviderKey(t.Context(), "COMMAND_CODE_API_KEY", first.Revision)
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Kind != apierr.KindConflict || apiErr.Code != "PROVIDER_KEY_CHANGED" {
		t.Fatalf("stale revision removal error = %v, want conflict PROVIDER_KEY_CHANGED", err)
	}
	if keys, _ := providerkeys.Load(dir); keys["COMMAND_CODE_API_KEY"] != "sk-second-secret-2222" {
		t.Fatalf("stored key = %q, want replacement preserved", keys["COMMAND_CODE_API_KEY"])
	}
	if len(unpublished) != 0 {
		t.Fatalf("unpublished = %v, want none on stale revision", unpublished)
	}

	removed, err := svc.RemoveProviderKey(t.Context(), "COMMAND_CODE_API_KEY", second.Revision)
	if err != nil {
		t.Fatalf("matching revision removal err = %v", err)
	}
	if removed.Configured || removed.Revision != "" {
		t.Fatalf("removed = %+v, want unconfigured with empty revision", removed)
	}
	if keys, _ := providerkeys.Load(dir); keys["COMMAND_CODE_API_KEY"] != "" {
		t.Fatalf("stored key after matching removal = %q, want empty", keys["COMMAND_CODE_API_KEY"])
	}
}

func TestBitwardenLinks(t *testing.T) {
	const item = "12345678-1234-1234-1234-123456789abc"
	const links = `[{"project":"demo","agent":"claude-code","key":"ANTHROPIC_API_KEY","item":"` + item + `","field":"fields.token"}]`
	dir := t.TempDir()
	path := filepath.Join(dir, "bw")
	script := `#!/bin/sh
[ "$BW_SESSION" = unlocked ] && [ "$*" = "get item ` + item + ` --nointeraction" ] || exit 1
echo '{"id":"` + item + `","fields":[{"name":"token","value":"only-for-demo"}]}'
`
	if runtime.GOOS == "windows" {
		path += ".cmd"
		script = `@echo off
if not "%BW_SESSION%"=="unlocked" exit /b 1
if not "%*"=="get item ` + item + ` --nointeraction" exit /b 1
echo {"id":"` + item + `","fields":[{"name":"token","value":"only-for-demo"}]}
`
	}
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("AO_BITWARDEN_LINKS", links)
	t.Setenv("BW_SESSION", "unlocked")
	resolve, err := BitwardenFromEnv()
	if err != nil || os.Getenv("BW_SESSION") != "" || os.Getenv("AO_BITWARDEN_LINKS") != "" {
		t.Fatalf("Bitwarden environment isolation failed: %v", err)
	}
	keys, err := resolve(t.Context(), "demo", "claude-code")
	if err != nil || len(keys) != 1 || keys["ANTHROPIC_API_KEY"] != "only-for-demo" {
		t.Fatalf("field resolution failed: %v", err)
	}
	t.Setenv("AO_BITWARDEN_LINKS", links)
	t.Setenv("BW_SESSION", "locked")
	locked, err := BitwardenFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if keys, err := locked(t.Context(), "demo", "claude-code"); err == nil || keys != nil {
		t.Fatal("locked vault supplied a credential")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, scope := range [][2]string{{"other", "claude-code"}, {"demo", "goose"}} {
		if keys, err := resolve(t.Context(), scope[0], scope[1]); err != nil || keys != nil {
			t.Fatal("unrelated launch accessed Bitwarden")
		}
	}
	if keys, err := resolve(t.Context(), "demo", "claude-code"); err == nil || keys != nil {
		t.Fatal("unavailable vault returned a cached key")
	}
}

func TestBitwardenRejectsAmbiguousFields(t *testing.T) {
	link := bitwardenLink{Item: "expected", Field: "fields.token"}
	for _, data := range []string{
		`{"id":"wrong","fields":[{"name":"token","value":"secret"}]}`,
		`{"id":"expected","fields":[{"name":"token","value":"a"},{"name":"token","value":"b"}]}`,
		`{"id":"expected","fields":[{"name":"token","value":"a\nb"}]}`,
	} {
		if value, ok := link.value([]byte(data)); ok || value != "" {
			t.Fatal("accepted an invalid vault response")
		}
	}
}
