package gitlab

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.SCMReviewPublisher = (*Provider)(nil)

const (
	// reviewPostReserve is the time a note needs before the caller's deadline.
	reviewPostReserve = 4 * time.Second
	// reviewRecheckTimeout bounds the read that settles an unclear answer.
	reviewRecheckTimeout = 5 * time.Second
	// reviewClockSkew is how far this computer's clock may be off GitLab's.
	reviewClockSkew = time.Hour
)

// PublishReview posts each finding as an inline discussion, then the body as a
// merge-request note. GitLab has no single call for this, so every note carries
// a hidden marker of the run and finding: a retry reads the markers back and
// posts only what is missing, and the summary goes last to mark the end. Draft
// notes are not used: before GitLab 19.7 publishing them in bulk also publishes
// the user's own unfinished drafts.
func (p *Provider) PublishReview(ctx context.Context, request ports.SCMReviewPostRequest) (ports.SCMReviewPostResult, error) {
	if p == nil || p.client == nil {
		return ports.SCMReviewPostResult{}, errors.Errorf("gitlab scm: review provider is not configured")
	}
	if request.PR.Number <= 0 || strings.TrimSpace(request.PR.Repo.Owner) == "" || strings.TrimSpace(request.PR.Repo.Name) == "" {
		return ports.SCMReviewPostResult{}, errors.Errorf("gitlab scm: invalid merge request reference")
	}
	if strings.TrimSpace(request.Body) == "" || request.RunID == "" {
		return ports.SCMReviewPostResult{}, errors.Errorf("gitlab scm: review body and run id are required")
	}
	client, err := p.clientForRepoErr(request.PR.Repo)
	if err != nil {
		return ports.SCMReviewPostResult{}, err
	}
	account, err := p.identityForHost(ctx, request.PR.Repo.Host, true)
	if err != nil {
		return ports.SCMReviewPostResult{}, errors.Errorf("read the posting GitLab account: %w", err)
	}
	if account.Login == "" {
		return ports.SCMReviewPostResult{}, errors.Errorf("gitlab scm: the posting GitLab account has no username")
	}
	poster := &reviewPoster{
		client: client,
		path:   fmt.Sprintf("/projects/%s/merge_requests/%d", projectPath(request.PR.Repo.Owner, request.PR.Repo.Name), request.PR.Number),
		runID:  request.RunID,
		author: account.Login,
		since:  request.StartedAt.Add(-reviewClockSkew),
	}
	if poster.posted, err = poster.postedNotes(ctx); err != nil {
		return ports.SCMReviewPostResult{}, errors.Errorf("read merge request notes: %w", err)
	}
	summaryID, done := poster.posted[""]
	if !done {
		if err := poster.postFindings(ctx, request.CommitID, request.Findings); err != nil {
			return ports.SCMReviewPostResult{}, err
		}
		summaryID, err = poster.post(ctx, "", request.Body, nil)
		if err != nil {
			return ports.SCMReviewPostResult{}, errors.Errorf("post review summary: %w", err)
		}
	}
	return ports.SCMReviewPostResult{ID: strconv.Itoa(summaryID), URL: (&restNote{ID: summaryID}).noteURL(request.PR)}, nil
}

type reviewPoster struct {
	client *Client
	path   string
	runID  string
	author string
	// since is a time before the run posted anything.
	since time.Time
	// posted maps a finding key to its note; the summary's key is empty.
	posted map[string]int
}

func (r *reviewPoster) postFindings(ctx context.Context, commitID string, findings []domain.ReviewFinding) error {
	var missing []domain.ReviewFinding
	for _, finding := range findings {
		if _, ok := r.posted[findingKey(finding)]; !ok {
			missing = append(missing, finding)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	diff, err := r.reviewedDiff(ctx, commitID)
	if err != nil {
		return err
	}
	// Place every comment before posting any, so a bad line posts nothing.
	positions := make([]notePosition, len(missing))
	var refused []error
	for i, finding := range missing {
		if positions[i], err = diff.position(finding); err != nil {
			refused = append(refused, err)
		}
	}
	if len(refused) > 0 {
		return errors.Errorf("%w: %w", ports.ErrSCMRejected, errors.Join(refused...))
	}
	for i, finding := range missing {
		key := findingKey(finding)
		if _, ok := r.posted[key]; ok {
			continue
		}
		_, err := r.post(ctx, key, finding.Body, &positions[i])
		if err == nil {
			continue
		}
		err = errors.Errorf("inline comment on %s line %d: %w", finding.Path, finding.Line, err)
		if !errors.Is(err, ports.ErrSCMRejected) {
			return errors.Errorf("%d of %d inline comments are posted; %w", len(findings)-len(missing)+i-len(refused), len(findings), err)
		}
		refused = append(refused, err)
	}
	return errors.Join(refused...)
}

// post creates one note: a discussion when it has a position, else a plain
// note. An unclear answer is settled by looking for the note's marker.
func (r *reviewPoster) post(ctx context.Context, key, body string, position *notePosition) (int, error) {
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < reviewPostReserve {
		return 0, errors.Errorf("gitlab scm: out of time; submit the same review again to post the rest")
	}
	marker := domain.ReviewRunMarker(r.runID)
	path := r.path + "/notes"
	if position != nil {
		marker = domain.ReviewRunMarker(r.runID + ":" + key)
		path = r.path + "/discussions"
	}
	body = withoutQuickActions(body)
	if !strings.HasSuffix(body, marker) {
		body += "\n\n" + marker
	}
	resp, err := r.client.doPOST(ctx, path, nil, struct {
		Body     string        `json:"body"`
		Position *notePosition `json:"position,omitempty"`
	}{Body: body, Position: position})
	if err != nil && (errors.Is(err, ErrNoToken) || resp.StatusCode >= 400 && resp.StatusCode < 500) {
		if resp.StatusCode == http.StatusForbidden {
			return 0, errors.Errorf("%w: %w", ports.ErrSCMForbidden, err)
		}
		return 0, mapMutationStatus(resp.StatusCode, err)
	}
	if err == nil {
		var created struct {
			ID    json.RawMessage `json:"id"`
			Notes []restNote      `json:"notes"`
		}
		if json.Unmarshal(resp.Body, &created) == nil {
			id, _ := strconv.Atoi(string(created.ID))
			if len(created.Notes) > 0 {
				id = created.Notes[0].ID
			}
			if id > 0 {
				r.posted[key] = id
				return id, nil
			}
		}
		err = errors.Errorf("gitlab scm: note response has no id")
	}
	recheckCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), reviewRecheckTimeout)
	defer cancel()
	posted, readErr := r.postedNotes(recheckCtx)
	if id, ok := posted[key]; ok {
		r.posted[key] = id
		return id, nil
	}
	// A 500 is GitLab's own final answer; behind a gateway error or a lost
	// connection the note may still be on its way.
	if readErr == nil && resp.StatusCode == http.StatusInternalServerError {
		return 0, errors.Errorf("gitlab did not save the comment: %w", err)
	}
	return 0, errors.Errorf("%w: %w", ports.ErrSCMOutcomeUnknown, err)
}

// postedNotes finds this run's notes by author and marker. It reads newest
// first and fails when the page cap ends the list before reaching the run's
// start, unless it saw the summary, which is posted last.
func (r *reviewPoster) postedNotes(ctx context.Context) (map[string]int, error) {
	posted := map[string]int{}
	var oldest time.Time
	q := url.Values{"sort": {"desc"}, "order_by": {"created_at"}}
	truncated, err := r.client.doGETPaginated(ctx, r.path+"/notes", q, func(body []byte) error {
		var notes []restNote
		if err := json.Unmarshal(body, &notes); err != nil {
			return errors.Errorf("gitlab scm: decode notes: %w", err)
		}
		for _, note := range notes {
			oldest = safeTime(note.CreatedAt)
			if runID, key, ok := note.reviewMarker(r.author); ok && runID == r.runID {
				posted[key] = note.ID
			}
		}
		return nil
	})
	if _, done := posted[""]; err == nil && truncated && !done && (oldest.IsZero() || !oldest.Before(r.since)) {
		err = errors.Errorf("gitlab scm: too many newer notes to tell which comments are already posted")
	}
	return posted, err
}

// reviewedDiff loads the merge-request diff version of the reviewed commit, so
// comments stay on the code the reviewer read when the head has moved on.
func (r *reviewPoster) reviewedDiff(ctx context.Context, commitID string) (reviewDiff, error) {
	versionID := 0
	truncated, err := r.client.doGETPaginated(ctx, r.path+"/versions", nil, func(body []byte) error {
		var versions []reviewDiff
		if err := json.Unmarshal(body, &versions); err != nil {
			return errors.Errorf("gitlab scm: decode diff versions: %w", err)
		}
		for _, version := range versions {
			if versionID == 0 && commitID != "" && strings.EqualFold(version.HeadSHA, commitID) {
				versionID = version.ID
			}
		}
		return nil
	})
	if err != nil {
		return reviewDiff{}, errors.Errorf("read merge request diff versions: %w", err)
	}
	if versionID == 0 && truncated {
		return reviewDiff{}, errors.Errorf("gitlab scm: too many diff versions to find reviewed commit %s", commitID)
	}
	if versionID == 0 {
		return reviewDiff{}, errors.Errorf("%w: the merge request has no diff for reviewed commit %s", ports.ErrSCMHeadChanged, commitID)
	}
	resp, err := r.client.doGET(ctx, r.path+"/versions/"+strconv.Itoa(versionID), nil)
	if err != nil {
		return reviewDiff{}, errors.Errorf("read merge request diff: %w", err)
	}
	var diff reviewDiff
	if err := json.Unmarshal(resp.Body, &diff); err != nil {
		return reviewDiff{}, errors.Errorf("gitlab scm: decode merge request diff: %w", err)
	}
	return diff, nil
}

type reviewDiff struct {
	ID       int              `json:"id"`
	BaseSHA  string           `json:"base_commit_sha"`
	StartSHA string           `json:"start_commit_sha"`
	HeadSHA  string           `json:"head_commit_sha"`
	Files    []reviewDiffFile `json:"diffs"`
}

type reviewDiffFile struct {
	OldPath string `json:"old_path"`
	NewPath string `json:"new_path"`
	Diff    string `json:"diff"`
}

type notePosition struct {
	Type     string `json:"position_type"`
	BaseSHA  string `json:"base_sha"`
	StartSHA string `json:"start_sha"`
	HeadSHA  string `json:"head_sha"`
	OldPath  string `json:"old_path"`
	NewPath  string `json:"new_path"`
	OldLine  int    `json:"old_line,omitempty"`
	NewLine  int    `json:"new_line,omitempty"`
}

// position follows GitLab's rules: an added line has only new_line, a deleted
// line only old_line, an unchanged line both.
func (d reviewDiff) position(finding domain.ReviewFinding) (notePosition, error) {
	file, ok := d.file(finding.Path)
	if !ok {
		return notePosition{}, errors.Errorf("%s is not in the merge request diff", finding.Path)
	}
	position := notePosition{
		Type: "text", BaseSHA: d.BaseSHA, StartSHA: d.StartSHA, HeadSHA: d.HeadSHA,
		OldPath: file.OldPath, NewPath: file.NewPath,
	}
	left := finding.Side == "LEFT"
	if file.Diff == "" {
		// GitLab leaves out large diffs; send the likely position and let it decide.
		if left {
			position.OldLine = finding.Line
		} else {
			position.NewLine = finding.Line
		}
		return position, nil
	}
	if position.OldLine, position.NewLine, ok = diffLine(file.Diff, finding.Line, left); !ok {
		side := "new"
		if left {
			side = "old"
		}
		return notePosition{}, errors.Errorf("line %d of the %s version of %s is not in the merge request diff", finding.Line, side, finding.Path)
	}
	return position, nil
}

func (d reviewDiff) file(path string) (reviewDiffFile, bool) {
	for _, file := range d.Files {
		if file.NewPath == path {
			return file, true
		}
	}
	for _, file := range d.Files {
		if file.OldPath == path {
			return file, true
		}
	}
	return reviewDiffFile{}, false
}

var hunkHeader = regexp.MustCompile(`^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@`)

// diffLine finds a line of the old (left) or new version in a unified diff and
// returns its number in each version, 0 where the line does not exist.
func diffLine(diff string, line int, left bool) (oldLine, newLine int, ok bool) {
	inHunk := false
	oldNext, newNext := 0, 0
	for _, text := range strings.Split(strings.TrimSuffix(diff, "\n"), "\n") {
		if m := hunkHeader.FindStringSubmatch(text); m != nil {
			oldNext, _ = strconv.Atoi(m[1])
			newNext, _ = strconv.Atoi(m[2])
			inHunk = true
			continue
		}
		if !inHunk || strings.HasPrefix(text, `\`) {
			continue
		}
		oldLine, newLine = oldNext, newNext
		switch {
		case strings.HasPrefix(text, "+"):
			oldLine = 0
			newNext++
		case strings.HasPrefix(text, "-"):
			newLine = 0
			oldNext++
		default:
			oldNext++
			newNext++
		}
		if left && oldLine == line || !left && newLine == line {
			return oldLine, newLine, true
		}
	}
	return 0, 0, false
}

func findingKey(finding domain.ReviewFinding) string {
	side := "RIGHT"
	if finding.Side == "LEFT" {
		side = "LEFT"
	}
	sum := sha256.Sum256([]byte(strings.Join([]string{finding.Path, side, strconv.Itoa(finding.Line), finding.Body}, "\x00")))
	return hex.EncodeToString(sum[:8])
}

var reviewMarkerPattern = regexp.MustCompile(`\s*` + strings.Replace(regexp.QuoteMeta(domain.ReviewRunMarker("RUN")), "RUN", `([^\s>:]+)(?::([0-9a-f]+))?`, 1) + `\s*$`)

// reviewMarker reads the marker of a note AO posted as author. Anyone who can
// comment can copy a marker, so one from another account means nothing. The
// summary is never an inline comment.
func (n *restNote) reviewMarker(author string) (runID, key string, ok bool) {
	if author == "" || n.System || !strings.EqualFold(n.Author.Username, author) {
		return "", "", false
	}
	runID, key, ok = parseReviewMarker(n.Body)
	if key == "" && n.Position != nil {
		return "", "", false
	}
	return runID, key, ok
}

// parseReviewMarker reads the marker that ends a note; key is empty on the
// summary.
func parseReviewMarker(body string) (runID, key string, ok bool) {
	m := reviewMarkerPattern.FindStringSubmatch(body)
	if m == nil {
		return "", "", false
	}
	return m[1], m[2], true
}

var quickActionLine = regexp.MustCompile(`(?m)^/`)

// withoutQuickActions indents lines that start with a slash: GitLab runs such a
// line (/merge, /close) as a command of the posting account. It drops carriage
// returns first, as GitLab does before it looks for commands.
func withoutQuickActions(body string) string {
	return quickActionLine.ReplaceAllString(strings.ReplaceAll(body, "\r", ""), " /")
}
