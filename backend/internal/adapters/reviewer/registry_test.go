package reviewer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// TestRegistryMatchesDomainVocabulary enforces that the shipped reviewer
// adapters and domain.AllReviewerHarnesses stay in sync: every registered
// adapter is a known reviewer harness, and every known harness has an adapter.
func TestRegistryMatchesDomainVocabulary(t *testing.T) {
	registered := map[domain.ReviewerHarness]bool{}
	oneShotReviewers := map[domain.ReviewerHarness]bool{
		domain.ReviewerAider:  true,
		domain.ReviewerAuggie: true,
		domain.ReviewerDroid:  true,
	}
	for _, a := range Constructors() {
		h := a.Harness()
		if !h.IsKnown() {
			t.Errorf("adapter harness %q is not in domain.AllReviewerHarnesses", h)
		}
		if registered[h] {
			t.Errorf("reviewer harness %q registered twice", h)
		}
		if _, ok := a.(ports.ReviewerRestorer); !ok {
			t.Errorf("reviewer harness %q does not implement restore", h)
		}
		canceller, ok := a.(ports.ReviewerCanceller)
		if !ok {
			t.Errorf("reviewer harness %q does not implement cancellation", h)
		} else if spec, err := canceller.ReviewCancel(context.Background()); err != nil {
			t.Errorf("reviewer harness %q cancel spec: %v", h, err)
		} else {
			switch h {
			case domain.ReviewerCodex, domain.ReviewerKiro, domain.ReviewerPi, domain.ReviewerMuse:
				if spec.Mode != ports.ReviewCancelInput {
					t.Errorf("reviewer harness %q cancel mode = %q, want %q", h, spec.Mode, ports.ReviewCancelInput)
				}
				if spec.Input != "\x1b" || len(spec.Inputs) != 0 {
					t.Errorf("reviewer harness %q cancel input = %q inputs=%#v, want single escape", h, spec.Input, spec.Inputs)
				}
			case domain.ReviewerClaudeCode, domain.ReviewerOpenCode, domain.ReviewerOpenCodeV2:
				if spec.Mode != ports.ReviewCancelInput {
					t.Errorf("reviewer harness %q cancel mode = %q, want %q", h, spec.Mode, ports.ReviewCancelInput)
				}
				if len(spec.Inputs) != 2 || spec.Inputs[0] != "\x1b" || spec.Inputs[1] != "\x1b" {
					t.Errorf("reviewer harness %q cancel inputs = %#v, want double escape", h, spec.Inputs)
				}
			case domain.ReviewerAgy, domain.ReviewerDevin, domain.ReviewerDroid:
				if spec.Mode != ports.ReviewCancelInterrupt {
					t.Errorf("reviewer harness %q cancel mode = %q, want %q", h, spec.Mode, ports.ReviewCancelInterrupt)
				}
				if spec.Interrupts != 1 {
					t.Errorf("reviewer harness %q cancel interrupts = %d, want 1", h, spec.Interrupts)
				}
			default:
				if spec.Mode != ports.ReviewCancelInterrupt {
					t.Errorf("reviewer harness %q cancel mode = %q, want %q", h, spec.Mode, ports.ReviewCancelInterrupt)
				}
				if spec.Interrupts != 2 {
					t.Errorf("reviewer harness %q cancel interrupts = %d, want 2", h, spec.Interrupts)
				}
			}
		}
		policy, hasPolicy := a.(ports.ReviewerReusePolicy)
		reusable := !hasPolicy || policy.ReviewProcessReusable()
		if oneShotReviewers[h] == reusable {
			t.Errorf("reviewer harness %q reusable = %v, want %v", h, reusable, !oneShotReviewers[h])
		}
		registered[h] = true
	}
	for _, h := range domain.AllReviewerHarnesses {
		if !registered[h] {
			t.Errorf("reviewer harness %q has no registered adapter", h)
		}
	}
}

func TestNewResolverResolvesShippedReviewers(t *testing.T) {
	resolver, err := NewResolver()
	if err != nil {
		t.Fatalf("NewResolver: %v", err)
	}
	for _, h := range domain.AllReviewerHarnesses {
		if _, ok := resolver.Reviewer(h); !ok {
			t.Errorf("resolver missing reviewer %q", h)
		}
	}
	if _, ok := resolver.Reviewer("nope"); ok {
		t.Error("resolver returned an adapter for an unknown harness")
	}
	for _, removed := range []domain.ReviewerHarness{"continue", "goose", "vibe", "qwen"} {
		if _, ok := resolver.Reviewer(removed); ok {
			t.Errorf("resolver returned removed reviewer %q", removed)
		}
	}
}

type cachingReviewer struct {
	ports.Reviewer
	invalidated int
}

func (r *cachingReviewer) InvalidateBinaryResolution() { r.invalidated++ }

// Reviewers launch through worker plugins of their own; an install must clear
// their cached executable too, or new reviews keep running the old binary.
func TestResolverInvalidatesOneReviewersBinary(t *testing.T) {
	codex, claude := &cachingReviewer{}, &cachingReviewer{}
	resolver := &Resolver{reviewers: map[domain.ReviewerHarness]ports.Reviewer{
		domain.ReviewerCodex: codex, domain.ReviewerClaudeCode: claude,
	}}

	resolver.InvalidateBinaryResolution(domain.HarnessCodex)
	resolver.InvalidateBinaryResolution(domain.HarnessAider)

	if codex.invalidated != 1 || claude.invalidated != 0 {
		t.Fatalf("invalidations codex=%d claude=%d, want 1 and 0", codex.invalidated, claude.invalidated)
	}
}

// Every reviewer built on a caching worker plugin forwards the invalidation.
func TestCachingReviewersForwardBinaryInvalidation(t *testing.T) {
	for _, harness := range []domain.ReviewerHarness{
		domain.ReviewerClaudeCode, domain.ReviewerCodex, domain.ReviewerCopilot, domain.ReviewerCursor,
		domain.ReviewerKimchi, domain.ReviewerOpenCode, domain.ReviewerKiloCode, domain.ReviewerOpenCodeV2,
	} {
		resolver, err := NewResolver()
		if err != nil {
			t.Fatal(err)
		}
		reviewer, _ := resolver.Reviewer(harness)
		if _, ok := reviewer.(ports.AgentBinaryResolutionInvalidator); !ok {
			t.Errorf("%s reviewer does not forward binary invalidation", harness)
		}
	}
}

// A chosen model must reach the reviewer's command line or profile, or the
// adapter must say it cannot take one, so the choice is refused up front.
func TestEveryTerminalReviewerRunsTheChosenModelOrRefusesIt(t *testing.T) {
	const model = "gpt-6.3-astra"
	bin := t.TempDir()
	for _, name := range []string{"aider", "auggie", "autohand", "cline", "devin", "droid", "grok", "kimi", "kiro-cli", "pi"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil { //nolint:gosec // executable test stub
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+"/bin:/usr/bin")
	t.Setenv("HOME", t.TempDir())
	resolver, err := NewResolver()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range []domain.ReviewerHarness{
		domain.ReviewerAider, domain.ReviewerAuggie, domain.ReviewerAutohand, domain.ReviewerCline, domain.ReviewerCrush,
		domain.ReviewerDevin, domain.ReviewerDroid, domain.ReviewerGrok, domain.ReviewerKimi, domain.ReviewerKiro, domain.ReviewerPi,
	} {
		reviewer, _ := resolver.Reviewer(harness)
		if _, fixed := reviewer.(ports.ReviewerModelFixed); fixed {
			continue
		}
		dataDir := t.TempDir()
		root := filepath.Join(dataDir, "prompts")
		system := filepath.Join(root, "system.md")
		if err := os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(system, []byte("review only"), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd, err := reviewer.ReviewCommand(context.Background(), ports.ReviewInvocation{
			ReviewerID: "review-mer-1", WorkerSessionID: "mer-1", RunID: "run-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: strings.Repeat("a", 40),
			Config: domain.AgentConfig{Model: model}, WorkspacePath: t.TempDir(), DataDir: dataDir,
			Prompt: "read task", SystemPromptFile: system, TaskPromptFile: system, TaskPromptRoot: root,
		})
		if err != nil {
			t.Errorf("%s: %v", harness, err)
			continue
		}
		found := strings.Contains(strings.Join(cmd.Argv, " "), model)
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err == nil && !entry.IsDir() {
				data, _ := os.ReadFile(path)
				found = found || strings.Contains(string(data), model)
			}
			return nil
		})
		if !found {
			t.Errorf("%s: chosen model is dropped: %v", harness, cmd.Argv)
		}
	}
}
