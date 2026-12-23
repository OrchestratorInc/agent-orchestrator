package systeminstall

import (
	"context"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ghVersion is the GitHub CLI release AO downloads on Linux, where every
// package manager needs root. Bumping it means re-pinning each digest.
const ghVersion = "2.108.0"

const ghReleaseURL = "https://github.com/cli/cli/releases/download/v" + ghVersion + "/"

// ghDownloads pins one asset per platform, keyed by GOOS/GOARCH, with the
// SHA-256 listed in the release's checksums file.
var ghDownloads = map[string]ports.ManagedBinaryDownload{
	"linux/amd64": {
		URL:           ghReleaseURL + "gh_" + ghVersion + "_linux_amd64.tar.gz",
		SHA256:        "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e",
		ArchiveMember: "gh_" + ghVersion + "_linux_amd64/bin/gh",
	},
	"linux/arm64": {
		URL:           ghReleaseURL + "gh_" + ghVersion + "_linux_arm64.tar.gz",
		SHA256:        "46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02",
		ArchiveMember: "gh_" + ghVersion + "_linux_arm64/bin/gh",
	},
}

func (s *Service) ghDownloadPlan() (Plan, bool) {
	download, ok := ghDownloads[s.goos+"/"+s.goarch]
	if !ok || s.managedBinaries == nil || s.ghDownloadRejected.Load() {
		return Plan{}, false
	}
	download.Name, download.Dir = "gh", ports.ManagedToolsDir
	return Plan{Target: TargetGH, Method: "download", download: &download}, true
}

func (s *Service) runGHDownload(parent context.Context, download ports.ManagedBinaryDownload, job *Job) {
	ctx, cancel := context.WithTimeout(parent, s.installTimeout)
	defer cancel()
	path, err := s.managedBinaries.InstallManagedBinary(ctx, download)
	now := time.Now()

	s.mu.Lock()
	job.FinishedAt = &now
	switch {
	case parent.Err() != nil:
		job.Status = StatusInterrupted
		job.Error = "daemon shutdown interrupted the install"
	case err != nil:
		s.ghDownloadRejected.Store(errors.Is(err, ports.ErrDownloadRejected))
		job.Status = StatusFailed
		job.Error = fmt.Sprintf("Could not download the GitHub CLI %s: %v", ghVersion, err)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			job.FailureCause = FailureTimeout
		} else {
			job.FailureCause = classifyFailure(job.Status, job.Error, job.Output)
		}
	default:
		job.Status = StatusSucceeded
		job.ExpectedDestination = path
		job.Output = fmt.Sprintf("gh %s installed at %s (sha256 %s verified)", ghVersion, path, download.SHA256)
	}
	succeeded, onSucceeded := job.Status == StatusSucceeded, s.onSucceeded
	s.mu.Unlock()
	if succeeded && onSucceeded != nil {
		onSucceeded(TargetGH)
	}
}
