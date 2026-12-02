package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A made-up ID: no real one exists yet.
func mappingTestID(t *testing.T) errid.ID {
	t.Helper()
	id, ok := errid.Parse("1418000121")
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	return id
}

// The mappers build a fresh API error from the original's text, so the
// original's chain is gone. The ID must be carried across.
func TestMappersKeepTheErrorID(t *testing.T) {
	id := mappingTestID(t)
	place := errid.New(id, "fatal: a branch named 'x' already exists")
	alreadyMapped := apierr.Conflict("AUTO_SPAWN_PAUSED", "paused", nil)

	for name, tc := range map[string]struct {
		mapped   error
		wantCode string
	}{
		"spawn stage sentinel": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrWorkspaceCreate, place)),
			"WORKSPACE_CREATE_FAILED",
		},
		"runtime stage sentinel": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrRuntimeCreate, place)),
			"RUNTIME_CREATE_FAILED",
		},
		"inner sentinel through toAPIError": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w", errid.Wrap(id, ports.ErrWorkspaceBranchNotFetched))),
			"",
		},
		"already mapped inside the chain": {
			toSpawnAPIError(fmt.Errorf("gate: %w", errors.Join(alreadyMapped, place))),
			"AUTO_SPAWN_PAUSED",
		},
		"toAPIError": {
			toAPIError(errid.Wrap(id, sessionmanager.ErrNotFound)),
			"SESSION_NOT_FOUND",
		},
		"unrecognized passes through": {
			toAPIError(fmt.Errorf("storage: %w", place)),
			"",
		},
	} {
		if got, ok := errid.Of(tc.mapped); !ok || got != id {
			t.Errorf("%s: Of(mapped) = %q, %v; want %q", name, got, ok, id)
		}
		if tc.wantCode == "" {
			continue
		}
		var apiErr *apierr.Error
		if !errors.As(tc.mapped, &apiErr) || apiErr.Code != tc.wantCode {
			t.Errorf("%s: mapped = %v, want code %s", name, tc.mapped, tc.wantCode)
		}
	}
	if alreadyMapped.OriginID != "" {
		t.Error("an already-mapped error was changed in place")
	}
}

// An error with no ID maps exactly as before: the same error, no ID.
func TestMappersAddNoIDWhenThereIsNone(t *testing.T) {
	raw := fmt.Errorf("spawn s1: %w: boom", sessionmanager.ErrRuntimeCreate)
	mapped := toSpawnAPIError(raw)
	if id, ok := errid.Of(mapped); ok {
		t.Fatalf("an ID appeared: %q", id)
	}
	already := apierr.Conflict("AUTO_SPAWN_PAUSED", "paused", nil)
	if got := toSpawnAPIError(fmt.Errorf("gate: %w", already)); got != error(already) { //nolint:errorlint // identity: an already-mapped error comes back as it is
		t.Fatalf("an already-mapped error with no ID was replaced: %v", got)
	}
}

// KeepID sets a field, not Cause, so error_type and the old name are what they
// were before the ID existed.
func TestKeptIDLeavesErrorTypeAndCodeAlone(t *testing.T) {
	id := mappingTestID(t)
	withoutID := toSpawnAPIError(fmt.Errorf("spawn s1: %w: boom", sessionmanager.ErrWorkspaceCreate))
	withID := toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrWorkspaceCreate, errid.New(id, "boom")))

	if got, want := telemetrymeta.ErrorType(withID), telemetrymeta.ErrorType(withoutID); got != want || got != "api_error" {
		t.Fatalf("error_type = %q with an ID, %q without; want api_error for both", got, want)
	}
	kindWith, codeWith := telemetrymeta.ErrorKindAndCode(withID)
	kindWithout, codeWithout := telemetrymeta.ErrorKindAndCode(withoutID)
	if kindWith != kindWithout || codeWith != codeWithout {
		t.Fatalf("kind and code = %s %s with an ID, %s %s without", kindWith, codeWith, kindWithout, codeWithout)
	}
	if withID.Error() != withoutID.Error() {
		t.Fatalf("message = %q with an ID, %q without", withID.Error(), withoutID.Error())
	}
	var apiErr *apierr.Error
	if !errors.As(withID, &apiErr) || apiErr.Cause != nil {
		t.Fatalf("the kept ID set a cause: %#v", apiErr)
	}
}

// The ID survives redaction and then the mapper: the two layers on the spawn
// path that drop the error chain.
func TestErrorIDSurvivesRedactionAndMapping(t *testing.T) {
	id := mappingTestID(t)
	env := map[string]string{"API_KEY": "sk-very-secret"}
	place := errid.New(id, "agent rejected key sk-very-secret")
	redacted := agentlaunch.RedactError(place, env)
	mapped := toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrRuntimeCreate, redacted))

	if got, ok := errid.Of(mapped); !ok || got != id {
		t.Fatalf("Of(mapped) = %q, %v; want %q", got, ok, id)
	}
	if got := mapped.Error(); got != "spawn s1: runtime: agent rejected key [REDACTED]" {
		t.Fatalf("mapped text = %q", got)
	}
}

// A spawn that fails with an ID at the bottom carries it to every place the
// service hands the failure to: the returned error (which the request logger
// gives to Sentry, where errid.Of becomes the error_id tag), the HTTP error
// body, and the spawn_failed payload. The second case redacts the error first.
func TestSpawnFailureCarriesTheErrorIDEverywhere(t *testing.T) {
	id := mappingTestID(t)
	const secret = "sk-very-secret"
	place := errid.New(id, "git worktree add failed for token "+secret)
	for name, bottom := range map[string]error{
		"plain":    place,
		"redacted": agentlaunch.RedactError(place, map[string]string{"API_KEY": secret}),
	} {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
		fc := &fakeCommander{spawnErr: fmt.Errorf("spawn mer-1: %w: %w", sessionmanager.ErrWorkspaceCreate, bottom)}
		ts := &fakeTelemetrySink{}
		svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

		_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
		var apiErr *apierr.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "WORKSPACE_CREATE_FAILED" {
			t.Fatalf("%s: err = %v, want WORKSPACE_CREATE_FAILED", name, err)
		}
		if got, ok := errid.Of(err); !ok || got != id {
			t.Fatalf("%s: Of(spawn error) = %q, %v; want %q", name, got, ok, id)
		}

		rec := httptest.NewRecorder()
		envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
		var body envelope.APIError
		if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
			t.Fatal(decodeErr)
		}
		if body.ErrorID != "1418000121" || body.Code != "WORKSPACE_CREATE_FAILED" {
			t.Fatalf("%s: HTTP body = %s, want errorId 1418000121", name, rec.Body.String())
		}
		if name == "redacted" && strings.Contains(rec.Body.String(), secret) {
			t.Fatalf("the secret reached the HTTP body: %s", rec.Body.String())
		}

		if len(ts.events) != 1 || ts.events[0].Name != "ao.sessions.spawn_failed" {
			t.Fatalf("%s: telemetry events = %+v, want one spawn_failed", name, ts.events)
		}
		payload := ts.events[0].Payload
		if payload["error_id"] != "1418000121" || payload["error_code"] != "WORKSPACE_CREATE_FAILED" {
			t.Fatalf("%s: spawn_failed payload = %v, want error_id 1418000121", name, payload)
		}
	}
}

// With no ID the body and the payload are exactly what they were before.
func TestSpawnFailureWithoutAnIDAddsNothing(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{spawnErr: fmt.Errorf("spawn mer-1: %w: boom", sessionmanager.ErrWorkspaceCreate)}
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
	rec := httptest.NewRecorder()
	envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
	if strings.Contains(rec.Body.String(), "errorId") {
		t.Fatalf("an errorId appeared: %s", rec.Body.String())
	}
	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	if _, has := ts.events[0].Payload["error_id"]; has {
		t.Fatalf("an error_id appeared in the payload: %v", ts.events[0].Payload)
	}
}

func TestRelaunchFailureCarriesTheErrorID(t *testing.T) {
	id := mappingTestID(t)
	rec := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex}
	st := newFakeStore()
	st.sessions[rec.ID] = rec
	mapped := apierr.Conflict("AGENT_RESUME_FAILED", "Agent resume failed", nil)

	originalCapture := captureRelaunchError
	var sentryTags map[string]string
	var sentryFingerprint string
	captureRelaunchError = func(_ context.Context, _ error, tags map[string]string, fingerprint string) {
		sentryTags, sentryFingerprint = tags, fingerprint
	}
	t.Cleanup(func() { captureRelaunchError = originalCapture })

	for name, tc := range map[string]struct {
		err    error
		wantID any
	}{
		"with an id": {&sessionmanager.RelaunchError{Step: "runtime", Err: errid.New(id, "launch failed")}, "1418000121"},
		"without":    {&sessionmanager.RelaunchError{Step: "runtime", Err: errors.New("launch failed")}, nil},
	} {
		sink := &fakeTelemetrySink{}
		svc := NewWithDeps(Deps{Store: st, Telemetry: sink})
		sentryTags = nil
		svc.emitRelaunchFailed(context.Background(), "resume_agent", rec.ID, tc.err, mapped)
		if len(sink.events) != 1 || sink.events[0].Name != "ao.session.relaunch_failed" {
			t.Fatalf("%s: events = %+v", name, sink.events)
		}
		payload := sink.events[0].Payload
		if payload["error_id"] != tc.wantID {
			t.Errorf("%s: payload error_id = %#v, want %#v", name, payload["error_id"], tc.wantID)
		}
		// The root cause's Go type is reported as before, with or without an ID.
		if payload["cause_type"] != "*errors.errorString" || payload["step"] != "runtime" {
			t.Errorf("%s: payload = %v", name, payload)
		}
		wantTag, _ := tc.wantID.(string)
		if sentryTags["error_id"] != wantTag {
			t.Errorf("%s: Sentry tag error_id = %q, want %q", name, sentryTags["error_id"], wantTag)
		}
		// PostHog's fingerprint never changes. Sentry's is the same one with no
		// ID, and its own group when there is one.
		plain := telemetrymeta.Fingerprint("session_service", "resume_agent", "runtime")
		if payload["fingerprint"] != plain {
			t.Errorf("%s: payload fingerprint = %v, want %s", name, payload["fingerprint"], plain)
		}
		wantSentry := plain
		if wantTag != "" {
			wantSentry = telemetrymeta.Fingerprint("session_service", "resume_agent", "runtime", wantTag)
		}
		if sentryFingerprint != wantSentry || (wantTag != "") == (sentryFingerprint == plain) {
			t.Errorf("%s: Sentry fingerprint = %s, want %s (plain is %s)", name, sentryFingerprint, wantSentry, plain)
		}
	}
}

// Every ID of every session-start place reaches the HTTP body's errorId, under
// the stage the session manager wraps that area's errors in. Each area's own
// tests prove its places attach these IDs.
func TestSessionStartPlacesReachTheHTTPBody(t *testing.T) {
	for _, area := range []struct {
		name   string
		stage  error
		code   string
		places []errid.Causes
	}{
		{"WorkspaceGitworktree", sessionmanager.ErrWorkspaceCreate, "WORKSPACE_CREATE_FAILED", []errid.Causes{
			errid.WorkspaceGitworktreeConfigValidateCauses, errid.WorkspaceGitworktreeRepoResolveCauses,
			errid.WorkspaceGitworktreeWorktreeConfigEnableCauses, errid.WorkspaceGitworktreeBranchValidateCauses,
			errid.WorkspaceGitworktreeNewBranchCheckCauses, errid.WorkspaceGitworktreePathBuildCauses,
			errid.WorkspaceGitworktreeExistingWorktreeCheckCauses, errid.WorkspaceGitworktreeBaseRefsResolveCauses,
			errid.WorkspaceGitworktreeStartPointResolveCauses, errid.WorkspaceGitworktreeStartRefResolveCauses,
			errid.WorkspaceGitworktreeWorktreeListCauses, errid.WorkspaceGitworktreeCheckoutConflictCheckCauses,
			errid.WorkspaceGitworktreeStaleRegistrationCheckCauses, errid.WorkspaceGitworktreeOrphanedPathClearCauses,
			errid.WorkspaceGitworktreeLocalBranchCheckCauses, errid.WorkspaceGitworktreeWorktreeAddExistingBranchCauses,
			errid.WorkspaceGitworktreeWorktreeAddNewBranchCauses, errid.WorkspaceGitworktreeRemoteBranchCheckCauses,
		}},
		{"Gitdefault", sessionmanager.ErrWorkspaceCreate, "WORKSPACE_CREATE_FAILED", []errid.Causes{
			errid.GitdefaultInitialBranchReadCauses, errid.GitdefaultInitialBranchRecordCauses, errid.GitdefaultRemoteSelectCauses,
			errid.GitdefaultCachedDefaultResolveCauses, errid.GitdefaultRequestedBranchValidateCauses, errid.GitdefaultLiveDefaultResolveCauses,
			errid.GitdefaultCachedHeadRecordCauses, errid.GitdefaultRecordedDefaultResolveCauses, errid.GitdefaultRecordedDefaultBackfillCauses,
			errid.GitdefaultRefreshHeadLookupCauses, errid.GitdefaultRefreshBranchValidateCauses, errid.GitdefaultRefreshFetchCauses,
		}},
		{"ChatdriverAcp", sessionmanager.ErrChatController, "CHAT_CONTROLLER_FAILED", []errid.Causes{
			errid.ChatdriverAcpWorkspacePathCheckCauses, errid.ChatdriverAcpSettingsValidateCauses, errid.ChatdriverAcpReadOnlyCheckCauses,
			errid.ChatdriverAcpProcessOpenCauses, errid.ChatdriverAcpStaleHostStopCauses, errid.ChatdriverAcpInitializeCauses,
			errid.ChatdriverAcpFreshStartCheckCauses, errid.ChatdriverAcpDirectoriesResolveCauses, errid.ChatdriverAcpMCPServersNormalizeCauses,
			errid.ChatdriverAcpSessionNewCauses, errid.ChatdriverAcpLaunchOptionsApplyCauses, errid.ChatdriverAcpInitialSettingsApplyCauses,
			errid.ChatdriverAcpLaunchPrepareCauses, errid.ChatdriverAcpResumeRequestCheckCauses, errid.ChatdriverAcpLiveSessionAdoptCauses,
			errid.ChatdriverAcpRestoreSupportCheckCauses, errid.ChatdriverAcpSessionLoadCauses, errid.ChatdriverAcpSessionResumeCauses,
			errid.ChatdriverAcpNativeHistoryReplayCauses,
		}},
		{"ChatdriverPersistenthost", sessionmanager.ErrChatController, "CHAT_CONTROLLER_FAILED", []errid.Causes{
			errid.ChatdriverPersistenthostExistingHostAttachCauses, errid.ChatdriverPersistenthostStartRequestCheckCauses,
			errid.ChatdriverPersistenthostHostSpawnCauses, errid.ChatdriverPersistenthostHostStartWaitCauses,
			// Recorded inside the host and adopted by the daemon's start wait.
			errid.ChatdriverPersistenthostHostLockAcquireCauses, errid.ChatdriverPersistenthostHostListenCauses,
			errid.ChatdriverPersistenthostProviderStartCauses, errid.ChatdriverPersistenthostDescriptorWriteCauses,
			errid.ChatdriverPersistenthostPromptJournalOpenCauses, errid.ChatdriverPersistenthostProviderStartupExitCauses,
			// Recorded inside the host and adopted by the ACP driver.
			errid.ChatdriverPersistenthostProviderHandshakeExitCauses,
		}},
		{"ServiceChat", sessionmanager.ErrChatController, "CHAT_CONTROLLER_FAILED", []errid.Causes{
			errid.ServiceChatControllerGateWaitCauses, errid.ServiceChatDriverLookupCauses, errid.ServiceChatCapabilitiesProbeCauses, errid.ServiceChatAdmissionCheckCauses, errid.ServiceChatSessionReadCauses, errid.ServiceChatConversationOpenCauses, errid.ServiceChatEditRepairCauses, errid.ServiceChatBranchLoadCauses, errid.ServiceChatRunningTurnsReadCauses, errid.ServiceChatCompactionConfigCauses, errid.ServiceChatForkSettingsRecordCauses, errid.ServiceChatAdmissionRecheckCauses, errid.ServiceChatSettingsRecordCauses, errid.ServiceChatEnvPrepareCauses, errid.ServiceChatDriverStartCauses, errid.ServiceChatOpenCodeModeRestoreCauses, errid.ServiceChatAuthReconcileCauses, errid.ServiceChatControllerClaimCauses, errid.ServiceChatQueuedBatchSettleCauses, errid.ServiceChatAgyModelPrepareCauses, errid.ServiceChatControllerReadyNotifyCauses,
			errid.ServiceChatHistoryCheckpointReadCauses, errid.ServiceChatHistoryCheckpointVerifyCauses, errid.ServiceChatProviderHandleCheckCauses,
			errid.ServiceChatResumedHandleCheckCauses, errid.ServiceChatResumeAdmissionCheckCauses, errid.ServiceChatLiveSnapshotLoadCauses,
			errid.ServiceChatNativeHistoryImportCauses, errid.ServiceChatNativeHistoryProjectCauses,
		}},
		{"SessionManager", sessionmanager.ErrSpawnCommit, "", []errid.Causes{
			errid.SessionManagerArtifactOutputCheckCauses, errid.SessionManagerPermissionCeilingCheckCauses, errid.SessionManagerHarnessRequiredCheckCauses, errid.SessionManagerHarnessUseBeginCauses, errid.SessionManagerHarnessKnownCheckCauses, errid.SessionManagerTerminalModeCheckCauses, errid.SessionManagerUnrealPermissionCheckCauses, errid.SessionManagerModelValidateCauses, errid.SessionManagerChatModeCheckCauses, errid.SessionManagerChatPreflightEnvCauses, errid.SessionManagerChatPreflightCauses, errid.SessionManagerChatAgentConfigResolveCauses, errid.SessionManagerTUIAgentConfigResolveCauses, errid.SessionManagerRuntimePrerequisiteCheckCauses, errid.SessionManagerAgentAccountResolveCauses, errid.SessionManagerPromptDeliveryStrategyCauses, errid.SessionManagerAfterStartPromptBuildCauses, errid.SessionManagerAfterStartPromptDeliverCauses, errid.SessionManagerSessionUpdateCauses, errid.SessionManagerMarkSpawnedCauses, errid.SessionManagerAutomationLaunchCompleteCauses, errid.SessionManagerClientRequestCommitCauses, errid.SessionManagerChatAutomationLaunchCompleteCauses, errid.SessionManagerChatClientRequestCommitCauses, errid.SessionManagerChatCommitCauses, errid.SessionManagerChatPromptDeliverCauses, errid.SessionManagerAsyncPromptQueueCauses, errid.SessionManagerAsyncPromptDrainCauses,
			errid.SessionManagerSharedFilesLinkCauses, errid.SessionManagerWorktreeIncludeCopyCauses, errid.SessionManagerSetupScriptRunCauses,
			errid.SessionManagerSessionCreateCauses, errid.SessionManagerAutomationPriorLaunchCheckCauses, errid.SessionManagerBrowserVerifierPersistCauses,
			errid.SessionManagerWorkspaceCreateCauses,
		}},
		{"Agentlaunch", sessionmanager.ErrRuntimeCreate, "RUNTIME_CREATE_FAILED", []errid.Causes{
			errid.AgentlaunchPinnedPathResolveCauses, errid.AgentlaunchExecutableResolveCauses, errid.AgentlaunchStableExecutableSetupCauses, errid.AgentlaunchLoginShellEnvBuildCauses, errid.AgentlaunchShimDirPrepareCauses, errid.AgentlaunchWindowsShimInstallCauses, errid.AgentlaunchLaunchSpecWriteCauses, errid.AgentlaunchLaunchSpecReadCauses,
		}},
		{"RuntimeRuntimeselect", sessionmanager.ErrRuntimeCreate, "RUNTIME_CREATE_FAILED", []errid.Causes{
			errid.RuntimeRuntimeselectHybridCreateCauses, errid.RuntimeRuntimeselectWorkloadCommandsCheckCauses, errid.RuntimeRuntimeselectRestartCheckCauses, errid.RuntimeRuntimeselectProcessRootsCheckCauses,
		}},
		{"RuntimeTmux", sessionmanager.ErrRuntimeCreate, "RUNTIME_CREATE_FAILED", []errid.Causes{
			errid.RuntimeTmuxSessionNameCheckCauses, errid.RuntimeTmuxWorkspaceCheckCauses, errid.RuntimeTmuxLaunchCommandCheckCauses, errid.RuntimeTmuxEnvKeysCheckCauses, errid.RuntimeTmuxLaunchEnvWriteCauses, errid.RuntimeTmuxSessionNewCauses, errid.RuntimeTmuxPaneDirVerifyCauses, errid.RuntimeTmuxStatusSetCauses, errid.RuntimeTmuxMouseSetCauses, errid.RuntimeTmuxWindowSizeSetCauses, errid.RuntimeTmuxDetachOnDestroySetCauses, errid.RuntimeTmuxSessionVerifyCauses,
			// Recorded by the pane's launch shell and adopted by SessionVerify.
			errid.RuntimeTmuxPaneWorkdirEnterCauses, errid.RuntimeTmuxPaneEnvLoadCauses, errid.RuntimeTmuxCommandExitCauses,
		}},
		{"RuntimeConpty", sessionmanager.ErrRuntimeCreate, "RUNTIME_CREATE_FAILED", []errid.Causes{
			errid.RuntimeConptySessionIDCheckCauses, errid.RuntimeConptyWorkspaceCheckCauses, errid.RuntimeConptyArgvCheckCauses, errid.RuntimeConptyExistingSessionCheckCauses, errid.RuntimeConptyOwnershipInspectCauses, errid.RuntimeConptyOwnershipReserveCauses, errid.RuntimeConptyHostSpawnCauses, errid.RuntimeConptyHostRegisterCauses,
			// Recorded inside the PTY host and adopted by its spawn.
			errid.RuntimeConptyHostListenCauses, errid.RuntimeConptyHostPTYOpenCauses,
		}},
		{"RuntimePtyexec", sessionmanager.ErrRuntimeCreate, "RUNTIME_CREATE_FAILED", []errid.Causes{
			errid.RuntimePtyexecSpawnCauses,
		}},
	} {
		for _, place := range area.places {
			for _, id := range place {
				st := newFakeStore()
				st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
				fc := &fakeCommander{spawnErr: fmt.Errorf("spawn mer-1: %w: %w", area.stage, errid.New(id, "boom"))}
				svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: &fakeTelemetrySink{}})
				_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
				rec := httptest.NewRecorder()
				envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
				var body envelope.APIError
				if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
					t.Fatal(decodeErr)
				}
				if body.ErrorID != id.String() || (area.code != "" && body.Code != area.code) {
					t.Errorf("%s %s: HTTP body = %s, want errorId %s and code %s", area.name, id, rec.Body.String(), id, area.code)
				}
			}
		}
	}
}

// The service's own refusals answer the HTTP request directly. Each carries its
// place's ID in the body, next to the code it always had.
func TestSpawnRefusalsCarryTheirErrorIDInTheHTTPBody(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg       ports.SpawnConfig
		readiness *fakeAgentReadiness
		want      errid.ID
		code      string
	}{
		"client request on an orchestrator": {cfg: ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, ClientRequestID: "r1"},
			want: errid.ServiceSessionClientRequestKindCheckRequestInvalid, code: "CLIENT_REQUEST_WORKER_REQUIRED"},
		"standalone orchestrator": {cfg: ports.SpawnConfig{Kind: domain.KindOrchestrator},
			want: errid.ServiceSessionStandaloneKindCheckRequestInvalid, code: "STANDALONE_WORKER_REQUIRED"},
		"unknown project": {cfg: ports.SpawnConfig{ProjectID: "gone", Kind: domain.KindWorker, Harness: domain.HarnessCodex},
			want: errid.ServiceSessionProjectLookupProjectNotFound, code: "PROJECT_NOT_FOUND"},
		"standalone with a branch": {cfg: ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex, Branch: "x"},
			want: errid.ServiceSessionStandaloneFeatureCheckRequestInvalid, code: "STANDALONE_PROJECT_FEATURE_UNSUPPORTED"},
		"standalone without an agent": {cfg: ports.SpawnConfig{Kind: domain.KindWorker},
			want: errid.ServiceSessionHarnessRequiredCheckRequestInvalid, code: "HARNESS_REQUIRED"},
		"fast mode on claude": {cfg: ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, FastMode: true},
			want: errid.ServiceSessionStartSettingsCheckSettingUnsupported, code: "FAST_MODE_UNSUPPORTED"},
		"agent not installed": {cfg: ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex},
			readiness: &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationNotInstalled}}},
			want:      errid.ServiceSessionInstallCheckBinaryMissing, code: "AGENT_BINARY_NOT_FOUND"},
		"readiness check failed": {cfg: ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex},
			readiness: &fakeAgentReadiness{err: context.DeadlineExceeded},
			want:      errid.ServiceSessionReadinessCheckTimeout},
	} {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
		deps := Deps{Manager: &fakeCommander{}, Store: st, Telemetry: &fakeTelemetrySink{}}
		if tc.readiness != nil {
			deps.AgentReadiness = tc.readiness
		}
		_, _, _, err := NewWithDeps(deps).Spawn(context.Background(), tc.cfg)
		rec := httptest.NewRecorder()
		envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
		var body envelope.APIError
		if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
			t.Fatal(decodeErr)
		}
		if body.ErrorID != tc.want.String() || (tc.code != "" && body.Code != tc.code) {
			t.Errorf("%s: HTTP body = %s, want errorId %s and code %s", name, rec.Body.String(), tc.want, tc.code)
		}
	}
}
