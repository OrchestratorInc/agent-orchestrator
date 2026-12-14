package agyacp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// fakeLanguageServer is agy's language server as far as rollback uses it: a
// Connect JSON endpoint over one cascade's steps, reverting the way agy 1.5.29
// does (stepIndex itself is kept; -1 empties the conversation).
type fakeLanguageServer struct {
	mu      sync.Mutex
	cascade string
	steps   []trajectoryStep
	reverts []map[string]any
	// dropReverted drops the reverted step too, as a server with the other
	// semantics would.
	dropReverted bool
	// readBack, when set, is the answer to every trajectory read after a revert.
	readBack string
	// skew makes the next revert keep that many steps fewer, or more when
	// negative, than it was asked to.
	skew int
	// failReads fails that many trajectory reads after a revert.
	failReads int
	// revertFails answers a revert with an error; revertApplies says whether
	// the revert happened anyway, as when the answer is lost.
	revertFails, revertApplies bool
}

// userStep is a user-input step as agy records it: the prompt's text blocks
// as items, and userResponse joining them with no separator.
func userStep(blocks ...string) trajectoryStep {
	step := trajectoryStep{Type: userInputStepType, UserInput: &userInput{UserResponse: strings.Join(blocks, "")}}
	for _, block := range blocks {
		step.UserInput.Items = append(step.UserInput.Items, userInputItem{Text: block})
	}
	return step
}

func agentStep() trajectoryStep { return trajectoryStep{Type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE"} }

func (f *fakeLanguageServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if body["cascadeId"] != f.cascade {
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"code":"not_found","message":"trajectory not found"}`)
		return
	}
	switch strings.TrimPrefix(r.URL.Path, "/"+languageServerService+"/") {
	case "GetCascadeTrajectory":
		if len(f.reverts) > 0 && f.failReads > 0 {
			f.failReads--
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if len(f.reverts) > 0 && f.readBack != "" {
			fmt.Fprint(w, f.readBack)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"trajectory": map[string]any{"steps": f.steps}})
	case "RevertToCascadeStep":
		f.reverts = append(f.reverts, body)
		if f.revertFails && !f.revertApplies {
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprint(w, `{"code":"internal","message":"revert failed"}`)
			return
		}
		keep := int(body["stepIndex"].(float64)) + 1
		if f.dropReverted {
			keep--
		}
		keep -= f.skew
		f.skew = 0
		f.steps = f.steps[:max(keep, 0)]
		if f.revertFails {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		fmt.Fprint(w, `{"metadata":{}}`)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// startRollback serves server and returns a request whose launch points at an
// agy log naming its port.
func startRollback(t *testing.T, server *fakeLanguageServer, sent ...string) acpdriver.RollbackRequest {
	t.Helper()
	httpServer := httptest.NewServer(server)
	t.Cleanup(httpServer.Close)
	parsed, err := url.Parse(httpServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	launch := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"}
	path := rollbackLogPath(launch)
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	log := "I1207 16:52:12.492135 66 server.go:1407] Language server listening on random port at 1 for HTTP\n" +
		"I1207 16:52:12.492135 66 server.go:1407] Language server listening on random port at 41117 for HTTPS (gRPC)\n" +
		"I1207 16:52:12.492323 66 server.go:1415] Language server listening on random port at " + parsed.Port() + " for HTTP\n"
	if err := os.WriteFile(path, []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	return acpdriver.RollbackRequest{
		Launch: launch, SessionID: server.cascade,
		Target: ports.ChatRollbackTarget{ProviderTurnID: "provider-turn", ClientMessageID: "client-turn", UserMessages: sent},
	}
}

// fruitConversation is the probe's APPLE, BANANA, CHERRY conversation.
func fruitConversation() []trajectoryStep {
	return []trajectoryStep{
		userStep("Remember the word APPLE. Reply with just OK."), agentStep(),
		userStep("Remember the word BANANA. Reply with just OK."), agentStep(),
		userStep("Remember the word CHERRY. Reply with just OK."), agentStep(),
	}
}

// rollbackErr runs a rollback for its error alone.
func rollbackErr(ctx context.Context, req acpdriver.RollbackRequest) error {
	_, err := testRewinder().run(ctx, req)
	return err
}

func requireRefusal(t *testing.T, err error) {
	t.Helper()
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a refusal", err)
	}
}

func TestRollbackRevertsToTheStepBeforeTheTurn(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	req := startRollback(t, server,
		"Remember the word BANANA. Reply with just OK.", "Remember the word CHERRY. Reply with just OK.")

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if result.Emptied {
		t.Fatal("a middle-turn rollback reported an emptied conversation")
	}
	if len(server.reverts) != 1 {
		t.Fatalf("reverts = %v, want one", server.reverts)
	}
	revert := server.reverts[0]
	if revert["stepIndex"] != float64(1) || revert["conversationOnly"] != true || revert["cascadeId"] != "cascade-1" {
		t.Fatalf("revert = %v, want step 1 of cascade-1, conversation only", revert)
	}
	if len(server.steps) != 2 {
		t.Fatalf("steps left = %d, want the APPLE turn's 2", len(server.steps))
	}
}

func TestRollbackOfTheFirstTurnEmptiesTheConversation(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	req := startRollback(t, server,
		"Remember the word APPLE. Reply with just OK.",
		"Remember the word BANANA. Reply with just OK.",
		"Remember the word CHERRY. Reply with just OK.")

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if !result.Emptied {
		t.Fatal("rolling back the first turn did not report an emptied conversation")
	}
	if server.reverts[0]["stepIndex"] != float64(-1) || len(server.steps) != 0 {
		t.Fatalf("revert = %v leaving %d steps, want step -1 leaving none", server.reverts[0], len(server.steps))
	}
}

func TestRollbackTellsRepeatedMessagesApartByPosition(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("Remember APPLE"), agentStep(),
		userStep("Remember APPLE"), agentStep(),
		userStep("Remember BANANA"), agentStep(),
	}}
	req := startRollback(t, server, "Remember APPLE", "Remember BANANA")

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if server.reverts[0]["stepIndex"] != float64(1) {
		t.Fatalf("revert = %v, want the second APPLE's step 2 minus one", server.reverts[0])
	}
}

func TestRollbackFindsTextAfterStandingInstructions(t *testing.T) {
	// The first prompt carries AO's standing instructions as an extra block.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("STANDING INSTRUCTIONS: be brief.", "Remember the word APPLE.\n Reply with just OK."), agentStep(),
		userStep("Remember the word BANANA."), agentStep(),
	}}
	req := startRollback(t, server, "Remember the word APPLE. Reply with just OK.", "Remember the word BANANA.")

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if server.reverts[0]["stepIndex"] != float64(-1) {
		t.Fatalf("revert = %v, want the whole conversation", server.reverts[0])
	}
}

func TestRollbackRefusesAHistoryThatDoesNotLineUp(t *testing.T) {
	for name, sent := range map[string][]string{
		"different text":        {"Remember the word KIWI. Reply with just OK."},
		"later message missing": {"Remember the word BANANA. Reply with just OK.", "something agy never got"},
		"more than agy holds":   {"a", "b", "c", "d"},
	} {
		t.Run(name, func(t *testing.T) {
			server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
			err := rollbackErr(context.Background(), startRollback(t, server, sent...))
			requireRefusal(t, err)
			if len(server.reverts) != 0 {
				t.Fatalf("agy was asked to revert: %v", server.reverts)
			}
		})
	}
}

func TestRollbackRefusesATurnWithoutAMessage(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	requireRefusal(t, rollbackErr(context.Background(), startRollback(t, server)))
	if len(server.reverts) != 0 {
		t.Fatalf("agy was asked to revert: %v", server.reverts)
	}
}

func TestRollbackReportsARevertThatTookTheWrongSteps(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", dropReverted: true, steps: fruitConversation()}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")

	err := rollbackErr(context.Background(), req)
	if err == nil || !strings.Contains(err.Error(), "the timeline was left unchanged") {
		t.Fatalf("err = %v, want the unexpected revert reported", err)
	}
}

func TestRollbackRefusesAnotherProcessesConversation(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	req.SessionID = "cascade-of-another-process"

	err := rollbackErr(context.Background(), req)
	requireRefusal(t, err)
	if !strings.Contains(err.Error(), "trajectory not found") {
		t.Fatalf("err = %v, want agy's not-found message", err)
	}
}

func TestRollbackRefusesWithoutALoggedPort(t *testing.T) {
	launch := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"}
	requireRefusal(t, rollbackErr(context.Background(), acpdriver.RollbackRequest{
		Launch: launch, SessionID: "cascade-1",
		Target: ports.ChatRollbackTarget{UserMessages: []string{"hello"}},
	}))
}

func TestPrepareRollbackLogClearsThePreviousProcesssLog(t *testing.T) {
	path := rollbackLogPath(acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"})
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("listening on random port at 4242 for HTTP\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	if _, err := languageServerPort(path); err == nil {
		t.Fatal("a cleared log still named a port")
	}
	if filepath.Base(filepath.Dir(path)) != "session-1" {
		t.Fatalf("log path %s is not under the session's host directory", path)
	}
}

func TestRollbackLogPathNeedsAnAODataDir(t *testing.T) {
	if path := rollbackLogPath(acpdriver.LaunchConfig{SessionID: "session-1"}); path != "" {
		t.Fatalf("path = %q without a data dir", path)
	}
}

func TestCLILaunchArgsMoveTheLogOnlyWhenAsked(t *testing.T) {
	none := func(string) string { return "" }
	if args := cliLaunchArgs(nil, none, ""); slices.Contains(args, "--log-file") {
		t.Fatalf("args = %v, want no --log-file", args)
	}
	args := cliLaunchArgs(nil, none, "/data/agy-acp.log")
	if i := slices.Index(args, "--log-file"); i < 0 || i+1 >= len(args) || args[i+1] != "/data/agy-acp.log" {
		t.Fatalf("args = %v, want --log-file /data/agy-acp.log", args)
	}
}

func TestRollbackIsSupportedFromTheVerifiedRelease(t *testing.T) {
	for _, tc := range []struct {
		name, version string
		want          bool
	}{
		{cliServerAgentName, "1.5.23", false},
		{cliServerAgentName, "1.5.28", false},
		{cliServerAgentName, "1.5.29", true},
		{cliServerAgentName, "1.6.0", true},
		{cliServerAgentName, "garbage", false},
		{serverAgentName, "1.9.0", false},
	} {
		init := acpsdk.InitializeResponse{AgentInfo: &acpsdk.Implementation{Name: tc.name, Version: tc.version}}
		if got := rollbackSupported(init); got != tc.want {
			t.Errorf("%s %s: supported = %v, want %v", tc.name, tc.version, got, tc.want)
		}
	}
	if rollbackSupported(acpsdk.InitializeResponse{}) {
		t.Error("a server with no agent info supports rollback")
	}
}

func TestRollbackNeverTakesAnEarlierTurnForAFailedPrompt(t *testing.T) {
	// "a continue", "continue", then a "continue" that failed when agy had lost
	// the session. Lining all three up with agy's last inputs would take the
	// first turn too; "a continue" contains "continue", so it is refused.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("a continue"), agentStep(),
		userStep("continue"), agentStep(),
	}}
	req := startRollback(t, server, "continue", "continue")
	req.Target.MaybeUndelivered = []bool{false, true}

	requireRefusal(t, rollbackErr(context.Background(), req))
	if len(server.reverts) != 0 || len(server.steps) != 4 {
		t.Fatalf("rollback reverted %v", server.reverts)
	}
}

func TestRollbackLeavesOutAFailedPromptAgyNeverRecorded(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("start"), agentStep(),
		userStep("continue"), agentStep(),
	}}
	req := startRollback(t, server, "continue", "continue")
	req.Target.MaybeUndelivered = []bool{false, true}

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if server.reverts[0]["stepIndex"] != float64(1) || len(server.steps) != 2 {
		t.Fatalf("revert = %v leaving %d steps, want step 1 leaving the first turn", server.reverts[0], len(server.steps))
	}
}

func TestRollbackKeepsAFailedPromptAgyDidRecord(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	req := startRollback(t, server,
		"Remember the word BANANA. Reply with just OK.", "Remember the word CHERRY. Reply with just OK.")
	req.Target.MaybeUndelivered = []bool{false, true}

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if server.reverts[0]["stepIndex"] != float64(1) {
		t.Fatalf("revert = %v, want step 1", server.reverts[0])
	}
}

func TestRollbackRefusesWhenAFailedPromptLeavesTwoPlacesToStart(t *testing.T) {
	// Whether the failed "continue" reached agy decides which turn goes.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("continue"), agentStep(),
		userStep("continue"), agentStep(),
	}}
	req := startRollback(t, server, "continue", "continue")
	req.Target.MaybeUndelivered = []bool{false, true}

	requireRefusal(t, rollbackErr(context.Background(), req))
	if len(server.reverts) != 0 || len(server.steps) != 4 {
		t.Fatalf("an ambiguous rollback reverted %v", server.reverts)
	}
}

func TestRollbackOfFailedPromptsAgyNeverRecordedRevertsNothing(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{userStep("first"), agentStep()}}
	req := startRollback(t, server, "second")
	req.Target.MaybeUndelivered = []bool{true}

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if result.Emptied || len(server.reverts) != 0 || len(server.steps) != 2 {
		t.Fatalf("result = %#v, reverts = %v; want agy left untouched", result, server.reverts)
	}
}

func TestLanguageServerPortSurvivesALongLog(t *testing.T) {
	filler := strings.Repeat("I1207 16:52:13.000000 66 planner.go:1] working on the turn\n", maxLogScan/40)
	listening := func(port string) string {
		return "I1207 16:52:12.492323 66 server.go:1415] Language server listening on random port at " + port + " for HTTP\n"
	}
	for _, tc := range []struct {
		name, log string
		want      int
	}{
		{"startup line far from the end", listening("46649") + filler, 46649},
		{"restarted server logged near the end", listening("46649") + filler + listening("51234") + "tail\n", 51234},
		// In a log under twice the bound, the head window ends inside the line.
		{"restart line cut by the head window", straddling(listening("46649"), listening("51234"), 20) + filler[:maxLogScan/4], 51234},
		{"https line cut right after \"for HTTP\"", straddling(listening("46649"),
			"I1207 16:52:12.492135 66 server.go:1407] Language server listening on random port at 41117 for HTTPS (gRPC)\n",
			len(" for HTTPS (gRPC)\n")-len(" for HTTP")) + filler[:maxLogScan/4], 46649},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), rollbackLogName)
			if err := os.WriteFile(path, []byte(tc.log), 0o600); err != nil {
				t.Fatal(err)
			}
			if len(tc.log) <= maxLogScan {
				t.Fatalf("log of %d bytes does not exceed the %d-byte scan bound", len(tc.log), maxLogScan)
			}
			port, err := languageServerPort(path)
			if err != nil || port != tc.want {
				t.Fatalf("port = %d, %v; want %d", port, err, tc.want)
			}
		})
	}
}

// straddling is head, filler, then line placed so the first window of the log
// ends tail bytes before the end of line.
func straddling(head, line string, tail int) string {
	fillerLine := "I1207 16:52:13.000000 66 planner.go:1] working on the turn\n"
	pad := maxLogScan - (len(line) - tail) - len(head)
	var b strings.Builder
	b.WriteString(head)
	for pad > len(fillerLine)+80 {
		b.WriteString(fillerLine)
		pad -= len(fillerLine)
	}
	b.WriteString(strings.Repeat("x", pad-1) + "\n")
	b.WriteString(line)
	return b.String()
}

// testRewinder confirms without waiting between reads.
func testRewinder() *rewinder {
	r := newRewinder()
	r.confirmTries, r.confirmWait = 2, 0
	return r
}

func twoSameTurns() []trajectoryStep {
	return []trajectoryStep{
		userStep("same"), agentStep(),
		userStep("same"), agentStep(),
	}
}

func TestUnconfirmedRollbackIsFinishedNotRepeated(t *testing.T) {
	// The revert lands, but agy cannot be read back. Repeating it would line
	// ["same"] up with the surviving first "same" and drop that turn too.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: twoSameTurns(), failReads: 2}
	req := startRollback(t, server, "same")

	_, err := testRewinder().run(context.Background(), req)
	if !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("err = %v, want unconfirmed", err)
	}
	requirePendingTurn(t, err, req.Target)
	blocked := unsettledRewind(req.Launch, req.SessionID)
	if blocked == nil {
		t.Fatal("prompts are not blocked while the rollback is unconfirmed")
	}
	// Another client, or a reopened chat, learns which turn to roll back.
	requirePendingTurn(t, blocked, req.Target)
	if err := unsettledRewind(req.Launch, "another-cascade"); err != nil {
		t.Fatalf("another provider conversation is blocked: %v", err)
	}

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if result.Emptied || len(server.reverts) != 1 || len(server.steps) != 2 {
		t.Fatalf("retry reverted again (%v), leaving %d steps; want the first turn kept", server.reverts, len(server.steps))
	}
	requireRecordedReleases(t, req)
}

// requireRecordedReleases checks that prompts stay blocked after agy's revert
// until AO records the rollback, and are released once it has.
func requireRecordedReleases(t *testing.T, req acpdriver.RollbackRequest) {
	t.Helper()
	if err := unsettledRewind(req.Launch, req.SessionID); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("before AO recorded the rollback: unsettled = %v, want prompts blocked", err)
	}
	recorded(req.Launch, req.SessionID, req.Target)
	if err := unsettledRewind(req.Launch, req.SessionID); err != nil {
		t.Fatalf("prompts still blocked after AO recorded the rollback: %v", err)
	}
}

func TestUnconfirmedRollbackOfAnotherTurnIsRefused(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), failReads: 2}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	if _, err := testRewinder().run(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("err = %v, want unconfirmed", err)
	}

	req.Target.UserMessages = []string{"Remember the word BANANA. Reply with just OK."}
	requireRefusal(t, rollbackErr(context.Background(), req))
	if len(server.reverts) != 1 || len(server.steps) != 4 {
		t.Fatalf("reverts = %v leaving %d steps; want the first revert alone", server.reverts, len(server.steps))
	}
}

func TestUnconfirmedRollbackThatNeverLandedRunsAgain(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: twoSameTurns()}
	req := startRollback(t, server, "same")
	// A record from a revert agy never applied.
	if err := writePendingRewind(pendingRewindPath(req.Launch), pendingRewind{
		CascadeID: "cascade-1", Before: 4, Keep: 2, Messages: []string{"same"},
	}); err != nil {
		t.Fatal(err)
	}

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if len(server.reverts) != 1 || len(server.steps) != 2 {
		t.Fatalf("reverts = %v leaving %d steps, want one revert to 2", server.reverts, len(server.steps))
	}
}

func TestRevertWhoseAnswerWasLostStillCounts(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), revertFails: true, revertApplies: true}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	requireRecordedReleases(t, req)
}

func TestRefusedRevertLeavesNothingPending(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), revertFails: true}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")

	requireRefusal(t, rollbackErr(context.Background(), req))
	if len(server.steps) != 6 {
		t.Fatalf("steps = %d, want all 6 kept", len(server.steps))
	}
	if err := unsettledRewind(req.Launch, req.SessionID); err != nil {
		t.Fatalf("a refused revert blocks prompts: %v", err)
	}
}

func TestRollbackFindsATurnWhetherAgyRecordsItsSteerOrNot(t *testing.T) {
	for _, tc := range []struct {
		name  string
		steps []trajectoryStep
	}{
		{"steer as its own input", []trajectoryStep{
			userStep("first"), agentStep(),
			userStep("second"), agentStep(), userStep("use the other file"), agentStep(),
			userStep("third"), agentStep(),
		}},
		{"steer folded into the turn", []trajectoryStep{
			userStep("first"), agentStep(),
			userStep("second"), agentStep(),
			userStep("third"), agentStep(),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := &fakeLanguageServer{cascade: "cascade-1", steps: tc.steps}
			req := startRollback(t, server, "second", "use the other file", "third")
			req.Target.MaybeUndelivered = []bool{false, true, false}

			if err := rollbackErr(context.Background(), req); err != nil {
				t.Fatalf("rollback: %v", err)
			}
			if server.reverts[0]["stepIndex"] != float64(1) || len(server.steps) != 2 {
				t.Fatalf("revert = %v leaving %d steps, want the first turn kept", server.reverts[0], len(server.steps))
			}
		})
	}
}

func TestRollbackAORecordFailedIsFinishedNotRepeated(t *testing.T) {
	// agy drops the second "same", but AO's write fails, so AO still shows
	// both. The retry sends ["same"] again; matched afresh, it would take the
	// surviving first turn too.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: twoSameTurns()}
	req := startRollback(t, server, "same")
	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if result.Emptied || len(server.reverts) != 1 || len(server.steps) != 2 {
		t.Fatalf("retry reverted again (%v), leaving %d steps; want the first turn kept", server.reverts, len(server.steps))
	}
	requireRecordedReleases(t, req)
}

func TestDivergedRollbackBlocksPromptsUntilAnEarlierTurnIsRolledBack(t *testing.T) {
	// agy also drops BANANA's reply, which AO still shows.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), skew: 1}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")

	if err := rollbackErr(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("err = %v, want diverged", err)
	}
	blocked := unsettledRewind(req.Launch, req.SessionID)
	if !errors.Is(blocked, ports.ErrChatRollbackDiverged) {
		t.Fatalf("unsettled = %v, want prompts blocked as diverged", blocked)
	}
	requirePendingTurn(t, blocked, req.Target)
	recorded(req.Launch, req.SessionID, req.Target)
	if err := unsettledRewind(req.Launch, req.SessionID); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("a diverged history was released by AO's record: %v", err)
	}

	// The same turn again cannot fix it: agy has lost part of the turn before.
	if err := rollbackErr(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("retry err = %v, want still diverged", err)
	}
	if len(server.reverts) != 1 {
		t.Fatalf("retry reverted again: %v", server.reverts)
	}

	// Rolling BANANA back too brings the two in line.
	req.Target.UserMessages = []string{"Remember the word BANANA. Reply with just OK.", "Remember the word CHERRY. Reply with just OK."}
	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("rollback of the earlier turn: %v", err)
	}
	if len(server.steps) != 2 || server.reverts[len(server.reverts)-1]["stepIndex"] != float64(1) {
		t.Fatalf("reverts = %v leaving %d steps, want APPLE's 2", server.reverts, len(server.steps))
	}
	requireRecordedReleases(t, req)
}

func TestDivergedRollbackThatKeptTheTurnIsRevertedFurther(t *testing.T) {
	// agy keeps CHERRY's input, so it still remembers the turn.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), skew: -1}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	if err := rollbackErr(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("err = %v, want diverged", err)
	}

	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if len(server.steps) != 4 || len(server.reverts) != 2 {
		t.Fatalf("reverts = %v leaving %d steps, want CHERRY dropped leaving 4", server.reverts, len(server.steps))
	}
	requireRecordedReleases(t, req)
}

func TestRevertThatChangedNothingReleasesPrompts(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), skew: -2}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	requireRefusal(t, rollbackErr(context.Background(), req))
	if err := unsettledRewind(req.Launch, req.SessionID); err != nil {
		t.Fatalf("an unchanged history blocks prompts: %v", err)
	}
}

func TestReadBackWithoutATrajectoryDoesNotConfirmARevert(t *testing.T) {
	// The revert fails and leaves the first turn, but the read-back answers
	// with no trajectory: read as no steps, it would confirm an emptied chat.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), revertFails: true, readBack: `{}`}
	req := startRollback(t, server,
		"Remember the word APPLE. Reply with just OK.",
		"Remember the word BANANA. Reply with just OK.",
		"Remember the word CHERRY. Reply with just OK.")

	result, err := testRewinder().run(context.Background(), req)
	if !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("result = %+v, err = %v; want unconfirmed", result, err)
	}
	if err := unsettledRewind(req.Launch, req.SessionID); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("unsettled = %v, want prompts blocked", err)
	}
}

func TestEmptyTrajectoryWithoutStepsConfirmsAnEmptiedChat(t *testing.T) {
	// Connect's JSON leaves an empty list out.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), readBack: `{"trajectory":{"cascadeId":"cascade-1"}}`}
	req := startRollback(t, server,
		"Remember the word APPLE. Reply with just OK.",
		"Remember the word BANANA. Reply with just OK.",
		"Remember the word CHERRY. Reply with just OK.")

	result, err := testRewinder().run(context.Background(), req)
	if err != nil || !result.Emptied {
		t.Fatalf("result = %+v, err = %v; want an emptied chat", result, err)
	}
}

func requirePendingTurn(t *testing.T, err error, want ports.ChatRollbackTarget) {
	t.Helper()
	var pending *ports.ChatRollbackPending
	if !errors.As(err, &pending) {
		t.Fatalf("err = %v names no pending turn", err)
	}
	if pending.Target.ProviderTurnID != want.ProviderTurnID || pending.Target.ClientMessageID != want.ClientMessageID ||
		!slices.Equal(pending.Target.UserMessages, want.UserMessages) {
		t.Fatalf("pending target = %+v, want %+v", pending.Target, want)
	}
}

// A log a launch could not clear may name an earlier agy process that still
// serves the conversation, so rollback is refused rather than reverting there.
func TestRollbackRefusesALogTheLaunchCouldNotClear(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation()}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	path := rollbackLogPath(req.Launch)
	// What a launch that could not remove the log leaves.
	if err := os.WriteFile(path+staleLogSuffix, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	requireRefusal(t, rollbackErr(context.Background(), req))
	if len(server.reverts) != 0 || len(server.steps) != 6 {
		t.Fatalf("reverts = %v, steps = %d: a stale log reached agy", server.reverts, len(server.steps))
	}
}

func TestPrepareRollbackLogMarksALogItCannotClear(t *testing.T) {
	path := rollbackLogPath(acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"})
	// A non-empty directory where the log goes cannot be removed.
	if err := os.MkdirAll(filepath.Join(path, "held"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := prepareRollbackLog(path); err == nil {
		t.Fatal("prepareRollbackLog cleared a log it could not remove")
	}
	if !rollbackLogStale(path) {
		t.Fatal("a log the launch could not clear is not marked stale")
	}

	// A later launch that clears it clears the mark too.
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	if rollbackLogStale(path) {
		t.Fatal("a cleared log is still marked stale")
	}
}

// A first prompt that failed before agy recorded it spent the standing
// instructions; rolling it back reverts nothing but leaves agy with no input,
// so the next prompt must carry them again.
func TestRollbackOfAFailedFirstPromptAgyNeverRecordedEmptiesTheConversation(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1"}
	req := startRollback(t, server, "first")
	req.Target.MaybeUndelivered = []bool{true}

	result, err := testRewinder().run(context.Background(), req)
	if err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if !result.Emptied || len(server.reverts) != 0 {
		t.Fatalf("result = %#v, reverts = %v; want an emptied conversation and no revert", result, server.reverts)
	}
}

// A revert meant to bring a diverged history back in line that changes nothing
// leaves agy as apart as before: prompts stay blocked rather than going to a
// history that still lacks the turn's reply.
func TestRecoveryRevertThatChangesNothingKeepsPromptsBlocked(t *testing.T) {
	// agy keeps CHERRY's input, but not its reply.
	server := &fakeLanguageServer{cascade: "cascade-1", steps: fruitConversation(), skew: -1}
	req := startRollback(t, server, "Remember the word CHERRY. Reply with just OK.")
	if err := rollbackErr(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("err = %v, want diverged", err)
	}

	// The recovery revert keeps every step it found.
	server.mu.Lock()
	server.skew = -1
	server.mu.Unlock()
	if err := rollbackErr(context.Background(), req); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("retry err = %v, want still diverged", err)
	}
	if err := unsettledRewind(req.Launch, req.SessionID); !errors.Is(err, ports.ErrChatRollbackDiverged) {
		t.Fatalf("unsettled = %v, want prompts still blocked", err)
	}

	// A recovery that lands brings them back in line, then AO's write releases them.
	if err := rollbackErr(context.Background(), req); err != nil {
		t.Fatalf("second retry: %v", err)
	}
	if len(server.steps) != 4 {
		t.Fatalf("steps = %d, want CHERRY dropped leaving 4", len(server.steps))
	}
	requireRecordedReleases(t, req)
}

// A rollback to the start of a long conversation lines up every prompt once,
// not once per count of prompts agy might hold.
func TestTurnStepOverALongHistory(t *testing.T) {
	const prompts = 2000
	var steps []trajectoryStep
	sent := make([]string, prompts)
	maybe := make([]bool, prompts)
	for i := range prompts {
		sent[i] = fmt.Sprintf("prompt %d", i)
		steps = append(steps, userStep(sent[i]), agentStep())
	}
	if got, ok := turnStep(steps, sent, nil); !ok || got != 0 {
		t.Fatalf("turnStep = %d, %v; want the first step", got, ok)
	}
	// The last prompt failed and agy never recorded it.
	maybe[prompts-1] = true
	if got, ok := turnStep(steps[:len(steps)-2], sent, maybe); !ok || got != 0 {
		t.Fatalf("turnStep without the failed prompt = %d, %v; want the first step", got, ok)
	}
}
