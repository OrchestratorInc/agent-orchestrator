package push

import (
	"cmp"
	"context"
	"fmt"
	"net/url"
	"path"
	"strconv"
	"strings"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// PullRequests gives a notification's pull request, for its number and title.
type PullRequests interface {
	GetPR(ctx context.Context, url string) (domain.PullRequest, bool, error)
}

const (
	needsYourInput = " needs your input"
	replied        = " replied"

	maxMachineNameRunes = 40
	maxSessionNameRunes = 40
)

// wording is what a push says.
type wording struct {
	title string
	body  string
}

// wordingFor titles a push with the orchestrator it is from, or else with what happened, so a phone that cuts the
// title short still says it. The rest goes below, one fact a line.
func wordingFor(ctx context.Context, prs PullRequests, rec domain.NotificationRecord, from *orchestratorOwner) wording {
	own := from != nil && from.sessionID == rec.SessionID
	switch rec.Type {
	case domain.NotificationNeedsInput:
		name, question := clip(strings.TrimSuffix(rec.Title, needsYourInput), maxSessionNameRunes), cmp.Or(rec.Ask.Text, rec.Body)
		if question == domain.NeedsInputBody {
			question = ""
		}
		title := cmp.Or(rec.Ask.Title, "Needs your input")
		if rec.Ask.OneLine {
			if own {
				return wording{from.Name, joinLines(question, title)}
			}
			if from != nil {
				return wording{from.Name, joinLines(question, title, name)}
			}
			return wording{title, joinLines(question, name)}
		}
		if own {
			return wording{from.Name, joinLines(title, question)}
		}
		if from != nil && rec.Ask.Title != "" {
			return wording{from.Name, joinLines(name, title, question)}
		}
		if from != nil {
			return wording{from.Name, joinLines(name+needsYourInput, question)}
		}
		return wording{title, joinLines(name, question)}
	case domain.NotificationTurnFinished:
		name := clip(strings.TrimSuffix(rec.Title, replied), maxSessionNameRunes)
		if own {
			return wording{from.Name, rec.Body}
		}
		if from != nil {
			return wording{from.Name, joinLines(name+replied, rec.Body)}
		}
		return wording{name, rec.Body}
	case domain.NotificationReadyToMerge, domain.NotificationPRMerged, domain.NotificationPRClosedUnmerged,
		domain.NotificationReviewCompleted, domain.NotificationReviewChangesRequested:
		label, title := pullRequestLabel(ctx, prs, rec)
		what := label + " " + pullRequestOutcome(rec.Type)
		if from != nil {
			return wording{from.Name, joinLines(what, title)}
		}
		return wording{what, title}
	default:
		if from == nil {
			return wording{rec.Title, rec.Body}
		}
		what := strings.TrimPrefix(rec.Title, from.Name+" · ")
		if strings.HasSuffix(what, needsYourInput) {
			what = "Needs your input"
		}
		return wording{from.Name, joinLines(what, rec.Body)}
	}
}

func pullRequestOutcome(t domain.NotificationType) string {
	switch t {
	case domain.NotificationReadyToMerge:
		return "is ready to merge"
	case domain.NotificationPRMerged:
		return "merged"
	case domain.NotificationPRClosedUnmerged:
		return "closed without merging"
	case domain.NotificationReviewCompleted:
		return "passed review"
	default:
		return "needs changes"
	}
}

// pullRequestLabel is "PR #8804" and its title. An unknown title is empty.
func pullRequestLabel(ctx context.Context, prs PullRequests, rec domain.NotificationRecord) (label, title string) {
	number := 0
	if u, err := url.Parse(rec.PRURL); err == nil {
		number, _ = strconv.Atoi(path.Base(u.Path))
	}
	if prs != nil && rec.PRURL != "" {
		if pr, ok, err := prs.GetPR(ctx, rec.PRURL); err == nil && ok {
			number, title = cmp.Or(pr.Number, number), oneLine(pr.Title)
		}
	}
	if number <= 0 {
		return "PR", title
	}
	return fmt.Sprintf("PR #%d", number), title
}

// machineName is the paired machine's label for a push. A phone paired with one machine sees none.
func machineName(hostID, hostName string, onlyHost bool) string {
	if onlyHost {
		return ""
	}
	name := oneLine(hostName)
	if name == "" {
		name = hostID[:min(len(hostID), 10)]
	}
	return clip(name, maxMachineNameRunes)
}

func joinLines(lines ...string) string {
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		if line = strings.TrimSpace(line); line != "" {
			kept = append(kept, line)
		}
	}
	return strings.Join(kept, "\n")
}

func clip(s string, limit int) string {
	if runes := []rune(s); len(runes) > limit {
		return strings.TrimSpace(string(runes[:limit])) + "…"
	}
	return s
}

// oneLine keeps a label from a device or provider on one line, without control or format characters.
func oneLine(s string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, s)), " ")
}
