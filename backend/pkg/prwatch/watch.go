package prwatch

import (
	"fmt"
	"strings"
	"time"
)

// Judge compares a watch with its pull request. Seen after an outcome is what the next look compares with, so a watch kept
// open tells each thing once.
func Judge(event string, before Seen, pr WatchedPR, threads WatchedThreads, threadsRead bool, now time.Time) Verdict {
	seen := before
	if pr.Read != WatchedPRFound {
		seen.Misses++
		if (pr.Read == WatchedPRNotFound && !before.Looked) || seen.Misses >= MaxMisses {
			return Verdict{Seen: seen, Outcome: "GitHub does not show this PR to the user's account, so it is no longer watched."}
		}
		return Verdict{Seen: seen}
	}
	seen.Misses = 0
	if pr.Merged || pr.Closed {
		if event != PRWatchClosed {
			return Verdict{Seen: seen, Satisfied: true}
		}
		outcome := "It was closed without merging."
		if pr.Merged {
			outcome = "It was merged."
		}
		return Verdict{Seen: seen, Outcome: outcome}
	}
	// A request that was withdrawn and made again counts as new, so its absence is stored too.
	seen.Looked, seen.ReviewRequest = true, pr.ReviewRequestID
	// A head with no checks may get its first one in a moment, so CI counts as finished only once it stayed without any.
	seen.NoChecks, seen.NoChecksAt = "", time.Time{}
	if pr.CI == WatchedCINone && pr.HeadSHA != "" {
		seen.NoChecks, seen.NoChecksAt = pr.HeadSHA, now
		if before.NoChecks == pr.HeadSHA {
			seen.NoChecksAt = before.NoChecksAt
		}
		if event == PRWatchCIFinished && before.NoChecks == pr.HeadSHA && now.Sub(before.NoChecksAt) >= NoChecksGrace {
			if ciReported(before, pr) {
				return Verdict{Seen: seen}
			}
			seen.ReportedCI = ciResult(pr)
			return Verdict{Seen: seen, Outcome: "No CI checks ran on the latest commit, so there is no CI to wait for."}
		}
	}
	if event == PRWatchNeedsUser {
		if pr.CI == WatchedCINone && now.Sub(seen.NoChecksAt) < NoChecksGrace {
			pr.CI = ""
		}
		var outcome string
		outcome, seen.Needs = attend(before.Needs, pr, now)
		if outcome != "" {
			return Verdict{Seen: seen, Outcome: outcome}
		}
	}
	outcome := happened(event, before, pr, threads, threadsRead)
	if outcome != "" && event == PRWatchCIFinished {
		seen.ReportedCI = ciResult(pr)
	}
	if !before.Looked || (outcome != "" && pr.HeadSHA != "") {
		seen.Head = pr.HeadSHA
	}
	if outcome != "" && threadsRead {
		seen.SawOpen = false
	}
	if threadsRead && threads.Open() > 0 {
		seen.SawOpen = true
	}
	if threadsRead && !threads.Partial {
		seen.ThreadsFor, seen.ThreadsAt = pr.UpdatedAt, now
	}
	return Verdict{Seen: seen, Outcome: outcome}
}

func ciResult(pr WatchedPR) string {
	return pr.HeadSHA + ":" + pr.CI + ":" + pr.CIRun
}

// ciReported leaves a rerun unreported while its checks still run.
func ciReported(before Seen, pr WatchedPR) bool {
	if pr.CIRun == "" {
		return strings.HasPrefix(before.ReportedCI, ciResult(pr))
	}
	return before.ReportedCI == ciResult(pr)
}

// happened says in one sentence that what a watch waits for happened, or returns "". Merged and closed PRs are handled before it.
func happened(event string, before Seen, pr WatchedPR, threads WatchedThreads, threadsRead bool) string {
	switch event {
	case PRWatchReviewRequested:
		// A request already open when the watch was made is not news; a new one, or one made again after it was
		// withdrawn, is.
		if before.Looked && pr.ReviewRequestID != "" && pr.ReviewRequestID != before.ReviewRequest {
			return "The user's review is requested."
		}
	case PRWatchNewCommits:
		if before.Looked && pr.HeadSHA != "" && pr.HeadSHA != before.Head {
			return fmt.Sprintf("New commits were pushed; the latest is %s.", pr.HeadSHA[:min(len(pr.HeadSHA), 10)])
		}
	case PRWatchCIFinished:
		if ciReported(before, pr) {
			return ""
		}
		switch pr.CI {
		case WatchedCIPassed:
			return "CI finished and passed."
		case WatchedCIFailed:
			return "CI finished and failed."
		}
	case PRWatchAddressed:
		if before.Looked && pr.ReviewRequestID != "" && pr.ReviewRequestID != before.ReviewRequest {
			return "The user's review was requested again."
		}
		// Only threads seen open since the watch was set can be answered for it: a review without new line comments on
		// a PR whose earlier threads are answered waits for the next request.
		if before.SawOpen && threadsRead && !threads.Partial && threads.Mine > 0 && threads.Open() == 0 {
			var how []string
			for _, part := range []struct {
				count int
				text  string
			}{{threads.Resolved, "resolved"}, {threads.Replied, "replied to"}, {threads.Outdated, "outdated"}} {
				if part.count > 0 {
					how = append(how, fmt.Sprintf("%d %s", part.count, part.text))
				}
			}
			outcome := fmt.Sprintf("Every review comment of the user is answered (%s).", strings.Join(how, ", "))
			// GitHub gives no snapshot across pages, so two agreeing reads make a mistake unlikely, not impossible.
			if threads.Total > ThreadsPerPage {
				outcome += fmt.Sprintf(" The PR has %d review threads, read in several requests: check that each of the user's comments is still answered before acting.", threads.Total)
			}
			return outcome
		}
	}
	return ""
}
