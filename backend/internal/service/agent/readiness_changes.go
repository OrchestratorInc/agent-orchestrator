package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// readinessFileStamp is what a check saw of one file: the agent's binary, or
// the credential file its sign-in check relied on. Looking at the file again
// runs no process, so AO can tell whether it changed outside AO without
// re-running the agent's CLI. A nil info means the file was absent: an agent
// uninstalled or signed out keeps watching the same path, so a reinstall or a
// new sign-in there counts as a change too.
type readinessFileStamp struct {
	path string
	info os.FileInfo
}

func stampFile(path string) *readinessFileStamp {
	if path == "" {
		return nil
	}
	info, err := os.Stat(path)
	if err != nil {
		info = nil
	}
	return &readinessFileStamp{path: path, info: info}
}

// changed reports whether the file appeared, is gone, or is no longer the
// file the check saw (another file, size, mode or modification time).
func (s *readinessFileStamp) changed() bool {
	if s == nil {
		return false
	}
	info, err := os.Stat(s.path)
	if s.info == nil || err != nil {
		return (s.info == nil) != (err != nil)
	}
	return !os.SameFile(s.info, info) || s.info.Size() != info.Size() ||
		s.info.Mode() != info.Mode() || !s.info.ModTime().Equal(info.ModTime())
}

// readinessStampUpdate carries the stamps a finished check replaces.
type readinessStampUpdate struct {
	setBinary, setCredential bool
	binary, credential       *readinessFileStamp
}

// readinessStampsFor stamps what a finished check relied on. An installation
// check that confirmed the agent stamps its binary; a sign-in check stamps the
// credential file it reported, if any. Keychain and command-based sign-ins
// have no file to stamp, so changes there are left to the caller's other
// rules.
func readinessStampsFor(installChecked bool, install domain.AgentInstallationObservation, binaryPath string, authChecked bool, auth domain.AgentAuthenticationObservation) readinessStampUpdate {
	update := readinessStampUpdate{setBinary: installChecked, setCredential: authChecked}
	if installChecked && install.State == domain.AgentInstallationInstalled && binaryPath != "" {
		update.binary = stampFile(binaryPath)
	}
	if authChecked && auth.Account != nil && auth.Account.SourceKind == domain.AgentCredentialSourceFile {
		update.credential = stampFile(expandHomePath(auth.Account.Source))
	}
	return update
}

// apply records the update. A check that found no binary or credential file
// keeps watching the path the agent had, so a reinstall or a sign-in there is
// seen as a change.
func (u readinessStampUpdate) apply(entry *readinessEntry) {
	if u.setBinary {
		entry.binaryStamp = restampOrKeepPath(u.binary, entry.binaryStamp)
	}
	if u.setCredential {
		entry.credentialStamp = restampOrKeepPath(u.credential, entry.credentialStamp)
	}
}

func restampOrKeepPath(next, previous *readinessFileStamp) *readinessFileStamp {
	if next != nil || previous == nil {
		return next
	}
	return stampFile(previous.path)
}

// expandHomePath undoes authprobe.FileSource's home-relative "~/..." form.
func expandHomePath(path string) string {
	rest, ok := strings.CutPrefix(path, "~"+string(filepath.Separator))
	if !ok {
		return path
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, rest)
}

// invalidateChanged marks the agents whose files changed since their last
// check, so the next ensure checks them even inside the cache. It runs no
// process.
func (c *readinessCoordinator) invalidateChanged(ids []string) []string {
	changed := c.changedSinceLastCheck(ids)
	for _, id := range changed {
		c.Invalidate(id, readinessInvalidateAll)
	}
	return changed
}

// changedSinceLastCheck returns, in order, the ids whose binary or sign-in
// file is gone or differs from what their last check saw. It runs no process.
func (c *readinessCoordinator) changedSinceLastCheck(ids []string) []string {
	type stamps struct{ binary, credential *readinessFileStamp }
	c.mu.Lock()
	seen := make([]stamps, len(ids))
	for i, id := range ids {
		if entry := c.entries[id]; entry != nil {
			seen[i] = stamps{entry.binaryStamp, entry.credentialStamp}
		}
	}
	c.mu.Unlock()
	var changed []string
	for i, id := range ids {
		if seen[i].binary.changed() || seen[i].credential.changed() {
			changed = append(changed, id)
		}
	}
	return changed
}

// EnsureIfChanged re-checks, out of agentIDs, only the agents whose binary or
// sign-in file changed since their last check, and returns every requested
// agent's snapshot. A return to the app uses it for unused, signed-in agents:
// an uninstall or a sign-out outside AO shows at once, and an agent whose
// files are unchanged costs no CLI run, whatever its cache age.
func (c *readinessCoordinator) EnsureIfChanged(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) ([]domain.AgentReadinessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !purpose.Valid() {
		// ensure reports an invalid purpose before it checks anything.
		return c.ensure(ctx, nil, purpose, readinessInvalidateAll)
	}
	ids, err := c.normalizeIDs(agentIDs)
	if err != nil {
		return nil, err
	}
	// Never pass an empty list on: to ensure it means every agent.
	if changed := c.invalidateChanged(ids); len(changed) > 0 {
		if _, err := c.ensure(ctx, changed, purpose, readinessInvalidateAll); err != nil {
			return nil, err
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]domain.AgentReadinessSnapshot, 0, len(ids))
	for _, id := range ids {
		out = append(out, c.snapshotLocked(c.entries[id], purpose))
	}
	return out, nil
}
