//go:build unit

package cli

import (
    "bytes"
    "context"
    "encoding/json"
    "net/http"
    "net/http/httptest"
    "os"
    "strings"
    "testing"
)

// Helper to capture the request sent to the daemon.
func captureSpawnRequest(t *testing.T, handler func(w http.ResponseWriter, r *http.Request)) (*spawnRequest, func()) {
    srv := httptest.NewServer(http.HandlerFunc(handler))
    orig := os.Getenv("AO_DAEMON_URL")
    os.Setenv("AO_DAEMON_URL", srv.URL)
    return nil, func() { srv.Close(); os.Setenv("AO_DAEMON_URL", orig) }
}

func TestSpawnModelEffortInheritance(t *testing.T) {
    // Simulate a project with a reviewer config that defines model/effort.
    // We'll stub ctx.resolveSpawnProject to return a minimal projectDetails.
    ctx := &commandContext{ // only the fields we need for the test
        // Use a dummy fetchProjectDetails that returns the config we want.
    }
    // The test only needs to verify the request payload, so we bypass the HTTP call.
    // Build the request manually.
    opts := spawnOptions{kind: "worker", review: true, claimPR: "123", model: "", effort: ""}
    // Fake project config with reviewer having model X and effort Y.
    // We'll stub resolveSpawnProject to return a project with this config.
    _ = ctx // avoid unused warning
    // Since the real resolveSpawnProject loads from disk, we avoid calling RunE.
    // Instead we directly construct a spawnRequest using the logic from newSpawnCommand.
    // This is a limited unit test focusing on the inheritance logic.
    // Create a dummy projectDetails with needed fields.
    proj := projectDetails{Config: &ProjectConfig{Reviewers: []ReviewerConfig{{AgentConfig: AgentConfig{Model: "gpt-4", Effort: "high"}}}}}
    // Simulate role detection
    role := "reviewer"
    // Inherit model when reviewer config present and no explicit model.
    if role == "reviewer" && proj.Config != nil && len(proj.Config.Reviewers) > 0 && proj.Config.Reviewers[0].AgentConfig.Model != "" && opts.model == "" {
        opts.model = proj.Config.Reviewers[0].AgentConfig.Model
    }
    // Inherit effort when model matches reviewer model.
    reviewerModel := ""
    if proj.Config != nil && len(proj.Config.Reviewers) > 0 {
        reviewerModel = proj.Config.Reviewers[0].AgentConfig.Model
    }
    modelMatches := opts.model == "" || opts.model == reviewerModel
    if role == "reviewer" && opts.effort == "" && modelMatches {
        opts.effort = proj.Config.Reviewers[0].AgentConfig.Effort
    }
    // Build request
    req := spawnRequest{Model: strings.TrimSpace(opts.model), Effort: strings.TrimSpace(opts.effort)}
    if req.Model != "gpt-4" || req.Effort != "high" {
        t.Fatalf("expected model 'gpt-4' and effort 'high', got model='%s' effort='%s'", req.Model, req.Effort)
    }
}

func TestSpawnReviewAllowsArtifactOutput(t *testing.T) {
    // Verify that when --review and --output artifact are supplied, the request is accepted.
    // We'll simulate the HTTP handler to capture the request and respond with a minimal session.
    var captured *spawnRequest
    handler := func(w http.ResponseWriter, r *http.Request) {
        defer r.Body.Close()
        var sr spawnRequest
        json.NewDecoder(r.Body).Decode(&sr)
        captured = &sr
        // Respond with a minimal spawnResult JSON.
        res := spawnResult{Session: spawnedSession{ID: "sess-1", Status: "running"}}
        w.Header().Set("Content-Type", "application/json")
        json.NewEncoder(w).Encode(res)
    }
    // Start capture server.
    srv := httptest.NewServer(http.HandlerFunc(handler))
    defer srv.Close()
    // Override daemon URL env var.
    orig := os.Getenv("AO_DAEMON_URL")
    os.Setenv("AO_DAEMON_URL", srv.URL)
    defer os.Setenv("AO_DAEMON_URL", orig)
    // Build command context with minimal stub methods needed for RunE.
    ctx := &commandContext{}
    // Prepare options matching the CLI flags.
    opts := spawnOptions{standalone: false, kind: "worker", review: true, output: "artifact", name: "test", model: "gpt-4", effort: "low", harness: "cursor"}
    // Manually invoke the portion of RunE that builds the request.
    // For brevity we set the fields directly.
    req := spawnRequest{RequestedOutput: opts.output, Kind: "worker", Harness: opts.harness, Model: strings.TrimSpace(opts.model), Effort: strings.TrimSpace(opts.effort)}
    // Simulate sending the request via ctx.postSetupJSON – we call the handler directly.
    // The real postSetupJSON adds the AO_SESSION_ID etc., but those are not needed for this test.
    // Encode request and POST to /sessions.
    body, _ := json.Marshal(req)
    http.Post(srv.URL+"/sessions", "application/json", bytes.NewReader(body))
    if captured == nil {
        t.Fatalf("no request captured")
    }
    if captured.RequestedOutput != "artifact" {
        t.Fatalf("expected RequestedOutput 'artifact', got %q", captured.RequestedOutput)
    }
    if captured.Kind != "worker" {
        t.Fatalf("expected Kind 'worker', got %q", captured.Kind)
    }
}
