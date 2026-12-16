package orchestratorevent

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func (r *outcomeRig) setDigest(on bool) {
	r.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = on })
}

func TestDigestOffKeepsNothingForTheUser(t *testing.T) {
	t.Run("a digest outcome is not kept", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setDigest(false)
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "progress", Message: "A merged the schema"})
		if res.DigestItemID != "" || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("digest while off = %+v, pending %v", res, r.pendingDigestTexts())
		}
	})
	t.Run("a tell downgraded by a pause is dropped", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setDigest(false)
		r.setPaused(true)
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "done"})
		if res.DowngradedBy != string(domain.WakeDowngradePaused) || len(r.notes) != 0 || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("paused tell while off = %+v, notes %+v, pending %v", res, r.notes, r.pendingDigestTexts())
		}
	})
	t.Run("lines kept while on are dropped, not shown, once it is off", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: "docs merged"})
		r.setDigest(false)
		if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
			t.Fatal(err)
		}
		if len(r.digests()) != 0 || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("off delivery: chat %+v, pending %v", r.shown, r.pendingDigestTexts())
		}
		// Turning it back on shows no backlog.
		r.setDigest(true)
		if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
			t.Fatal(err)
		}
		if len(r.digests()) != 0 {
			t.Fatalf("backlog after turning on = %+v", r.shown)
		}
	})
}
