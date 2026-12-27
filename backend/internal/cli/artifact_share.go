package cli

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/sharepage"
)

const (
	sharePresignBatch = 8
	sharePollEvery    = 400 * time.Millisecond
	cloudPageMaxBytes = sharepage.MaxScannedPage
)

func newArtifactShareCommands(ctx *commandContext) []*cobra.Command {
	const sessionHelp = "Omit the session argument to use the current session. An explicit session ID cannot be blank."
	var shareJSON bool
	share := &cobra.Command{
		Use:   "share [<session>] <path>",
		Short: "Publish an artifact as a private share link",
		Long: "Publish a file in a session's artifacts as a private share link owned by your\n" +
			"Orchestrator account, and print the link. Only you can open it; you review it and\n" +
			"make it public from the Share menu in the Orchestrator app. An HTML page goes with\n" +
			"the images and other files it uses from its own folder. Sharing a file again\n" +
			"updates the same link, unless the link is public or shared with someone: then only\n" +
			"you can change it, in the app.\n\n" +
			sessionHelp + "\nAn agent shares only its own session's artifacts.\n\n" +
			"Sign in on the desktop or run `ao login`. Local agents using AO_TOKEN need `ao login`.\n" +
			"With --host cloud, Orchestrator must also run here to keep the record of each link.\n" +
			"In an Orchestrator Cloud session, no login is needed. The link belongs to the person\n" +
			"who started the session.",
		Example: `  ao artifact share proof/index.html
  ao artifact share 4f0c9e2a-... report.html --host cloud`,
		Args: usageArgs(cobra.RangeArgs(1, 2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactShare(cmd.Context(), cmd.OutOrStdout(), args, shareJSON)
		},
	}
	ctx.bindJSON(share, &shareJSON)

	var unshareJSON bool
	unshare := &cobra.Command{
		Use:   "unshare [<session>] <path>",
		Short: "Unpublish an artifact's share link",
		Long:  "Unpublish the share link a session's artifact was published to. The link stops opening at once.\n\n" + sessionHelp,
		Args:  usageArgs(cobra.RangeArgs(1, 2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactUnshare(cmd.Context(), cmd.OutOrStdout(), args, unshareJSON)
		},
	}
	ctx.bindJSON(unshare, &unshareJSON)

	var sharesJSON bool
	shares := &cobra.Command{
		Use:   "shares [<session>]",
		Short: "List a session's share links",
		Long:  "List the share links a session's artifacts are published to: path, link, who it opens for, and who it is shared with.\n\n" + sessionHelp,
		Args:  usageArgs(cobra.MaximumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactShares(cmd.Context(), cmd.OutOrStdout(), args, sharesJSON)
		},
	}
	ctx.bindJSON(shares, &sharesJSON)
	return []*cobra.Command{share, unshare, shares}
}

type cloudShareLink struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	ContentURL string `json:"contentUrl"`
	ViewerURL  string `json:"viewerUrl,omitempty"`
	SHA256     string `json:"sha256"`
	RevokedAt  string `json:"revokedAt,omitempty"`
	Access     string `json:"access,omitempty"`
	FileCount  int    `json:"fileCount,omitempty"`
}

func (s cloudShareLink) url() string { return cmp.Or(s.ViewerURL, s.ContentURL) }

func (s cloudShareLink) access() string {
	if s.Access == sessionartifacts.ShareAccessRestricted {
		return sessionartifacts.ShareAccessRestricted
	}
	return sessionartifacts.ShareAccessAnyone
}

type cloudShareList struct {
	Shares       []cloudShareLink `json:"shares"`
	PrivateLinks bool             `json:"privateLinks"`
}

type shareGrant struct {
	ID     string `json:"id"`
	Email  string `json:"email,omitempty"`
	TeamID string `json:"teamId,omitempty"`
	Name   string `json:"name,omitempty"`
}

type shareGrants struct {
	Grants     []shareGrant `json:"grants"`
	Teams      []shareGrant `json:"teams"`
	Workspaces []shareGrant `json:"workspaces"`
}

func (g shareGrants) names() []string {
	names := []string{}
	for _, grant := range g.Grants {
		names = append(names, grant.Email)
	}
	for _, team := range g.Teams {
		names = append(names, "team:"+cmp.Or(team.Name, team.TeamID))
	}
	if len(g.Workspaces) > 0 {
		names = append(names, "workspace")
	}
	return names
}

type shareScope struct {
	desktopSignedIn bool
	previousShareID string
	session         string
	recordSession   string
	baseURL         string
	cloud           bool
	localRecords    bool
	hosted          bool
}

func (s shareScope) hostedShares() string {
	return "sessions/" + url.PathEscape(s.session) + "/artifact-shares"
}

func (c *commandContext) shareScope(ctx context.Context, args []string, withPath bool) (shareScope, string, error) {
	session := c.fromSession
	var file string
	switch {
	case withPath && len(args) == 2:
		session, file = strings.TrimSpace(args[0]), args[1]
	case withPath:
		file = args[0]
	case len(args) == 1:
		session = strings.TrimSpace(args[0])
	}
	if session == "" {
		return shareScope{}, "", usageError{errors.New("provide a non-empty session ID or omit the session argument inside a session")}
	}
	if own := c.fromSession; own != "" && session != own {
		return shareScope{}, "", exitError{code: exitRefused, err: fmt.Errorf("an agent shares only its own session's artifacts; this is %s", own)}
	}
	given := strings.TrimSpace(file)
	file = path.Clean(strings.Trim(given, "/"))
	if withPath && (file == "." || file == ".." || strings.HasPrefix(file, "../")) {
		return shareScope{}, "", usageError{errors.New("usage: a path in the session's artifacts is required")}
	}
	if c.daemonHosted() {
		if path.IsAbs(given) {
			file = path.Clean(given)
		}
		return shareScope{session: session, hosted: true}, file, nil
	}
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return shareScope{}, "", err
	}
	scope := shareScope{session: session, recordSession: session, baseURL: account.root, cloud: c.onCloud(), desktopSignedIn: account.desktopSignedIn}
	if scope.cloud {
		scope.recordSession = "cloud:" + account.orgID + "/" + session
	}
	return scope, file, nil
}

func (c *commandContext) recordsJSON(ctx context.Context, scope shareScope, method, rel string, body, out any) error {
	if scope.cloud || scope.localRecords {
		return (&commandContext{deps: c.deps}).doJSON(ctx, method, rel, body, out)
	}
	return c.doJSON(ctx, method, rel, body, out)
}

type shareRecords struct {
	Records    map[string]sessionartifacts.ShareRecord `json:"records"`
	Generation uint64                                  `json:"generation"`
}

func (c *commandContext) shareRecords(ctx context.Context, scope shareScope) (shareRecords, error) {
	var records shareRecords
	err := c.recordsJSON(ctx, scope, http.MethodGet, "share-links", nil, &records)
	return records, err
}

type sessionShare struct {
	key        string
	baseURL    string
	artifactID string
	path       string
	record     sessionartifacts.ShareRecord
}

func (r shareRecords) ofSession(recordSession string) []sessionShare {
	var out []sessionShare
	for key, record := range r.Records {
		var parts []string
		if json.Unmarshal([]byte(key), &parts) != nil || len(parts) < 3 || parts[1] != recordSession {
			continue
		}
		share := sessionShare{key: key, baseURL: parts[0], path: parts[2], record: record}
		if len(parts) == 4 {
			share.artifactID, share.path = parts[3], "(artifact "+parts[3]+")"
		}
		out = append(out, share)
	}
	return out
}

func nameShares(shares []sessionShare, paths map[string]string) {
	for i, share := range shares {
		if share.artifactID != "" {
			shares[i].path = cmp.Or(paths[share.artifactID], share.path)
		}
	}
	slices.SortFunc(shares, func(a, b sessionShare) int { return strings.Compare(a.path, b.path) })
}

func (c *commandContext) sessionShares(ctx context.Context, scope shareScope) ([]sessionShare, error) {
	records, err := c.shareRecords(ctx, scope)
	if err != nil {
		return nil, err
	}
	out := slices.DeleteFunc(records.ofSession(scope.recordSession), func(s sessionShare) bool { return s.baseURL != scope.baseURL })
	paths, err := c.artifactPaths(ctx, scope)
	if err != nil && (len(out) == 0 || cloudStatus(err) != http.StatusNotFound) {
		return nil, err
	}
	nameShares(out, paths)
	return out, nil
}

func (c *commandContext) artifactPaths(ctx context.Context, scope shareScope) (map[string]string, error) {
	paths := map[string]string{}
	if scope.cloud {
		artifacts, err := c.cloudArtifacts(ctx, scope.session)
		if err != nil {
			return nil, err
		}
		for _, artifact := range artifacts {
			if artifact.ID != "" {
				paths[artifact.ID] = artifact.Path
			}
		}
	} else {
		var res sessionResponse
		if err := c.getJSON(ctx, "sessions/"+url.PathEscape(scope.session), &res); err != nil {
			return nil, err
		}
		for _, file := range res.Session.ArtifactFiles {
			if file.ID != "" {
				paths[file.ID] = file.Path
			}
		}
	}
	return paths, nil
}

func (c *commandContext) shareLinks(ctx context.Context) (cloudShareList, error) {
	var list cloudShareList
	err := c.cloudCall(ctx, http.MethodGet, "/me/artifact-shares", nil, "", &list)
	return list, err
}

func activeShare(list cloudShareList, id string) (cloudShareLink, bool) {
	for _, share := range list.Shares {
		if share.ID == id && share.RevokedAt == "" {
			return share, true
		}
	}
	return cloudShareLink{}, false
}

func findShare(shares []sessionShare, file string) (sessionShare, bool) {
	for _, share := range shares {
		if share.path == file {
			return share, true
		}
	}
	return sessionShare{}, false
}

func findShareByID(shares []sessionShare, id string) (sessionShare, bool) {
	for _, share := range shares {
		if share.record.ShareID == id {
			return share, true
		}
	}
	return sessionShare{}, false
}

type shareResult struct {
	Session   string           `json:"session"`
	Path      string           `json:"path"`
	URL       string           `json:"url"`
	ShareID   string           `json:"shareId"`
	Access    string           `json:"access"`
	Replaced  bool             `json:"replaced"`
	PageFiles *sharedPageFiles `json:"pageFiles,omitempty"`
}

type sharedPageFiles struct {
	Included int      `json:"included"`
	LeftOut  []string `json:"leftOut"`
}

func (c *commandContext) artifactShare(ctx context.Context, out io.Writer, args []string, asJSON bool) error {
	scope, file, err := c.shareScope(ctx, args, true)
	if err != nil {
		return err
	}
	if err := c.refuseSlidesOrSheet(ctx, scope, file); err != nil {
		return err
	}
	if scope.hosted {
		var result shareResult
		if err := c.postJSON(ctx, scope.hostedShares(), map[string]string{"path": file}, &result); err != nil {
			return err
		}
		if asJSON {
			return writeJSON(out, result)
		}
		return writeShareSummary(out, result)
	}
	shares, err := c.sessionShares(ctx, scope)
	if err != nil {
		return err
	}
	shareID := ""
	if existing, ok := findShare(shares, file); ok {
		scope.previousShareID = existing.record.ShareID
		if shareID, err = c.privateShare(ctx, file, scope); err != nil {
			return err
		}
	}
	var result shareResult
	if scope.cloud {
		result, err = c.shareCloudArtifact(ctx, scope, file, shareID)
	} else {
		result, err = c.shareLocalArtifact(ctx, scope, file, shareID)
	}
	if err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, result)
	}
	return writeShareSummary(out, result)
}

// refuseSlidesOrSheet refuses a slide deck or sheet while the More Artifacts
// preview is on. A hosted session cannot read the person's setting, so it publishes as before.
func (c *commandContext) refuseSlidesOrSheet(ctx context.Context, scope shareScope, file string) error {
	if scope.hosted || !sharepage.IsSlidesOrSheet(file) {
		return nil
	}
	var settings struct {
		MoreArtifacts bool `json:"moreArtifacts"`
	}
	if err := c.recordsJSON(ctx, scope, http.MethodGet, "settings", nil, &settings); err != nil {
		return err
	}
	if !settings.MoreArtifacts {
		return nil
	}
	return exitError{code: exitRefused, err: errors.New(sharepage.SlidesOrSheetMessage)}
}

func (c *commandContext) privateShare(ctx context.Context, file string, scope shareScope) (string, error) {
	shareID := scope.previousShareID
	list, err := c.shareLinks(ctx)
	if err != nil {
		return "", err
	}
	link, live := activeShare(list, shareID)
	if !live {
		if scope.desktopSignedIn && !slices.ContainsFunc(list.Shares, func(s cloudShareLink) bool { return s.ID == shareID }) {
			return "", exitError{code: exitRefused, err: fmt.Errorf("%s already has a link outside the selected account. Sign in as the account that published it", file)}
		}
		return "", nil
	}
	opensFor := "anyone with the link"
	if link.access() == sessionartifacts.ShareAccessRestricted {
		var grants shareGrants
		if err := c.cloudCall(ctx, http.MethodGet, "/me/artifact-shares/"+url.PathEscape(link.ID)+"/grants", nil, "", &grants); err != nil {
			return "", err
		}
		names := grants.names()
		if len(names) == 0 {
			return link.ID, nil
		}
		opensFor = strings.Join(names, ", ")
	}
	return "", exitError{code: exitRefused, err: fmt.Errorf("%s is shared at %s and opens for %s; only the user can change a link they made public or shared, from the Share menu in the Orchestrator app", file, link.url(), opensFor)}
}

// A CLI login and a desktop sign-in can publish to the same record.
// Serialize only publication and recording, not file uploads.
// Recheck both keys because recording by artifact ID replaces the path key.
func (c *commandContext) lockPublication(ctx context.Context, scope shareScope, file, id string) (func(), error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, cfg.DataDir, "cli-share.lock", 30*time.Second)
	if errors.Is(err, datadirlock.ErrUnsupported) && !scope.desktopSignedIn {
		return func() {}, nil
	}
	if err != nil {
		return nil, err
	}
	unlock := func() { _ = lock.Release() }
	records, err := c.shareRecords(ctx, scope)
	if err != nil {
		unlock()
		return nil, err
	}
	keys := []string{sessionartifacts.ShareRecordKey(scope.baseURL, scope.recordSession, file)}
	if id != "" {
		keys = append(keys, sessionartifacts.ArtifactRecordKey(scope.baseURL, scope.recordSession, id))
	}
	var current string
	for _, key := range keys {
		if record, ok := records.Records[key]; ok {
			current = record.ShareID
			if current != scope.previousShareID {
				break
			}
		}
	}
	if current != scope.previousShareID {
		unlock()
		return nil, exitError{code: exitRefused, err: fmt.Errorf("the link for %s changed during upload. Check `ao artifact shares` before trying again", file)}
	}
	return unlock, nil
}

func writeShareSummary(out io.Writer, r shareResult) error {
	verb := "Published " + r.Path
	if r.Replaced {
		verb = "Updated " + r.Path
	}
	if _, err := fmt.Fprintf(out, "%s: %s\nIt opens only for you. Make it public from the Share menu in the Orchestrator app.\n", verb, r.URL); err != nil {
		return err
	}
	if r.PageFiles != nil {
		_, _ = fmt.Fprintf(out, "Files the page uses that went with it: %d.\n", r.PageFiles.Included)
		if len(r.PageFiles.LeftOut) > 0 {
			_, _ = fmt.Fprintf(out, "Left out: %s.\n", strings.Join(r.PageFiles.LeftOut, ", "))
		}
	}
	return nil
}

type shareUpload struct {
	UploadToken string `json:"uploadToken"`
	PartSize    int64  `json:"partSize"`
	PartCount   int    `json:"partCount"`
}

type sharePart struct {
	PartNumber int    `json:"partNumber"`
	SHA256     string `json:"sha256"`
	ETag       string `json:"etag,omitempty"`
}

type presignedPart struct {
	PartNumber int               `json:"partNumber"`
	Method     string            `json:"method"`
	URL        string            `json:"url"`
	Headers    map[string]string `json:"headers"`
	Size       int64             `json:"size"`
}

type snapshotDTO struct {
	ID     string `json:"id"`
	Path   string `json:"path"`
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Files  []struct {
		Path   string `json:"path"`
		Size   int64  `json:"size"`
		SHA256 string `json:"sha256"`
	} `json:"files"`
	Skipped []struct {
		Reference string `json:"reference"`
		Reason    string `json:"reason"`
	} `json:"skipped"`
	Uploads []struct {
		File  string `json:"file"`
		Parts []struct {
			PartNumber int    `json:"partNumber"`
			State      string `json:"state"`
			ETag       string `json:"etag"`
			Error      string `json:"error"`
		} `json:"parts"`
	} `json:"uploads"`
}

type sharePublished struct {
	Share    cloudShareLink `json:"share"`
	Replaced bool           `json:"replaced"`
}

func (c *commandContext) shareLocalArtifact(ctx context.Context, scope shareScope, file, shareID string) (shareResult, error) {
	var res sessionResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(scope.session), &res); err != nil {
		return shareResult{}, err
	}
	if res.Session.ProjectID == "" {
		return shareResult{}, errors.New("this session has no project, so its files cannot be shared")
	}
	base := "sessions/" + url.PathEscape(scope.session) + "/artifact-snapshots"
	var prepared struct {
		Snapshot snapshotDTO `json:"snapshot"`
	}
	if err := c.postJSON(ctx, base, map[string]string{"path": file}, &prepared); err != nil {
		return shareResult{}, err
	}
	snap := prepared.Snapshot
	snapPath := base + "/" + url.PathEscape(snap.ID)
	defer func() { _ = c.deleteJSON(context.WithoutCancel(ctx), snapPath, nil) }()

	feature := scope.session
	if folder := path.Dir(snap.Path); folder != "." {
		feature += "/" + folder
	}
	start := map[string]any{"name": snap.Name, "size": snap.Size, "sha256": snap.SHA256, "project": res.Session.ProjectID, "feature": feature}
	if shareID != "" {
		start["shareId"] = shareID
	}
	var upload shareUpload
	if err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/uploads", start, "", &upload); err != nil {
		return shareResult{}, err
	}
	finalized := false
	defer func() {
		if !finalized {
			err := c.cloudCall(context.WithoutCancel(ctx), http.MethodPost, "/me/artifact-shares/uploads/abort", map[string]string{"uploadToken": upload.UploadToken}, "", nil)
			if err != nil && scope.desktopSignedIn && c.deps.Err != nil {
				_, _ = fmt.Fprintln(c.deps.Err, "Could not confirm cleanup of the unfinished upload in Cloud.")
			}
		}
	}()
	page := sharepage.IsPage(snap.Name)
	var leftOut []string
	for _, skip := range snap.Skipped {
		leftOut = append(leftOut, skip.Reference+" ("+skip.Reason+")")
	}
	var tokens []map[string]string
	if page && len(snap.Files) > 0 {
		tokens = []map[string]string{}
	}
	if page && len(snap.Files) == 0 {
		probe := map[string]any{"uploadToken": upload.UploadToken, "path": "", "size": 0, "sha256": strings.Repeat("0", 64)}
		err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/uploads/files", probe, "", nil)
		if status := cloudStatus(err); err != nil && status != http.StatusBadRequest && status != http.StatusNotFound {
			return shareResult{}, err
		} else if status != http.StatusNotFound {
			tokens = []map[string]string{}
		}
	}
	for _, pageFile := range snap.Files {
		if !page {
			break
		}
		var fileUpload shareUpload
		err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/uploads/files",
			map[string]any{"uploadToken": upload.UploadToken, "path": pageFile.Path, "size": pageFile.Size, "sha256": pageFile.SHA256}, "", &fileUpload)
		if status := cloudStatus(err); status == http.StatusRequestEntityTooLarge || status == http.StatusUnsupportedMediaType {
			leftOut = append(leftOut, pageFile.Path+" (video)")
			continue
		}
		if err != nil {
			return shareResult{}, err
		}
		parts, err := c.sendSnapshotFile(ctx, snapPath, pageFile.Path, fileUpload)
		if err != nil {
			return shareResult{}, err
		}
		var done struct {
			FileToken string `json:"fileToken"`
		}
		if err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/uploads/files/complete", map[string]any{"uploadToken": fileUpload.UploadToken, "parts": parts}, "", &done); err != nil {
			return shareResult{}, err
		}
		tokens = append(tokens, map[string]string{"fileToken": done.FileToken})
	}
	parts, err := c.sendSnapshotFile(ctx, snapPath, "", upload)
	if err != nil {
		return shareResult{}, err
	}
	finalize := map[string]any{"uploadToken": upload.UploadToken, "parts": parts, "access": sessionartifacts.ShareAccessRestricted, "privateOnly": true}
	if tokens != nil {
		finalize["files"] = tokens
	}
	id := artifactID(res.Session.ArtifactFiles, snap.Path)
	unlock, err := c.lockPublication(ctx, scope, snap.Path, id)
	if err != nil {
		return shareResult{}, err
	}
	defer unlock()
	var published sharePublished
	if err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/finalize", finalize, "", &published); err != nil {
		return shareResult{}, ownerOnly(err)
	}
	finalized = true
	share := published.Share
	record := map[string]any{"baseUrl": scope.baseURL, "shareId": share.ID, "url": share.url(), "access": share.access(), "pageFiles": page && tokens != nil}
	if id != "" {
		record["artifactId"] = id
	}
	if err := c.postJSON(ctx, snapPath+"/share-record", record, nil); err != nil {
		return shareResult{}, fmt.Errorf("%s is published at %s, but recording it failed: %w", snap.Path, share.url(), err)
	}
	result := shareResult{Session: scope.session, Path: snap.Path, URL: share.url(), ShareID: share.ID, Access: share.access(), Replaced: shareID != ""}
	if page {
		result.PageFiles = &sharedPageFiles{Included: len(tokens), LeftOut: append([]string{}, leftOut...)}
	}
	return result, nil
}

func artifactID(files []sessionArtifactDTO, file string) string {
	for _, artifact := range files {
		if artifact.Path == file {
			return artifact.ID
		}
	}
	return ""
}

func ownerOnly(err error) error {
	var refused apiResponseError
	if errors.As(err, &refused) && refused.ErrorBody.Code == "artifact_share_user_shared" {
		return exitError{code: exitRefused, err: err}
	}
	return err
}

func cloudStatus(err error) int {
	var refused apiResponseError
	if errors.As(err, &refused) {
		return refused.StatusCode
	}
	return 0
}

func (c *commandContext) sendSnapshotFile(ctx context.Context, snapPath, file string, upload shareUpload) ([]sharePart, error) {
	var hashes struct {
		Parts []sharePart `json:"parts"`
	}
	if err := c.postJSON(ctx, snapPath+"/part-hashes", map[string]any{"file": file, "partSize": upload.PartSize}, &hashes); err != nil {
		return nil, err
	}
	if len(hashes.Parts) != upload.PartCount {
		return nil, errors.New("the machine split this file differently from the upload; try again")
	}
	var done []sharePart
	for first := 0; first < len(hashes.Parts); first += sharePresignBatch {
		batch := hashes.Parts[first:min(first+sharePresignBatch, len(hashes.Parts))]
		pending := batch
		for attempt := 0; len(pending) > 0; attempt++ {
			var presigned struct {
				Parts []presignedPart `json:"parts"`
			}
			if err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/uploads/parts", map[string]any{"uploadToken": upload.UploadToken, "parts": pending}, "", &presigned); err != nil {
				return nil, err
			}
			if err := c.postJSON(ctx, snapPath+"/uploads", map[string]any{"file": file, "parts": presigned.Parts}, nil); err != nil {
				return nil, err
			}
			sent, failed, err := c.waitForParts(ctx, snapPath, file, pending)
			if err != nil {
				return nil, err
			}
			done = append(done, sent...)
			if len(failed) == 0 {
				break
			}
			if attempt >= 1 {
				return nil, fmt.Errorf("uploading %s failed: %s", cmp.Or(file, "the file"), failed[0])
			}
			pending = slices.DeleteFunc(slices.Clone(pending), func(p sharePart) bool {
				return slices.ContainsFunc(sent, func(s sharePart) bool { return s.PartNumber == p.PartNumber })
			})
		}
	}
	slices.SortFunc(done, func(a, b sharePart) int { return a.PartNumber - b.PartNumber })
	return done, nil
}

func (c *commandContext) waitForParts(ctx context.Context, snapPath, file string, pending []sharePart) ([]sharePart, []string, error) {
	for {
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-time.After(sharePollEvery):
		}
		var view struct {
			Snapshot snapshotDTO `json:"snapshot"`
		}
		if err := c.getJSON(ctx, snapPath, &view); err != nil {
			return nil, nil, err
		}
		states := map[int]struct{ state, etag, err string }{}
		for _, upload := range view.Snapshot.Uploads {
			if upload.File != file {
				continue
			}
			for _, part := range upload.Parts {
				states[part.PartNumber] = struct{ state, etag, err string }{part.State, part.ETag, part.Error}
			}
		}
		settled := true
		var sent []sharePart
		var failed []string
		for _, part := range pending {
			state := states[part.PartNumber]
			switch state.state {
			case "done":
				sent = append(sent, sharePart{PartNumber: part.PartNumber, SHA256: part.SHA256, ETag: state.etag})
			case "failed":
				failed = append(failed, cmp.Or(state.err, "storage refused a part"))
			default:
				settled = false
			}
		}
		if settled {
			return sent, failed, nil
		}
	}
}

type cloudArtifact struct {
	ID     string `json:"id"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

func (c *commandContext) shareCloudArtifact(ctx context.Context, scope shareScope, file, shareID string) (shareResult, error) {
	sessionPath := "/sessions/" + url.PathEscape(scope.session)
	artifacts, err := c.cloudArtifacts(ctx, scope.session)
	if err != nil {
		return shareResult{}, err
	}
	byPath := map[string]cloudArtifact{}
	for _, artifact := range artifacts {
		byPath[artifact.Path] = artifact
	}
	target, ok := byPath[file]
	if !ok {
		return shareResult{}, fmt.Errorf("%s is not one of this session's artifacts; list them with `ao artifact ls %s --host cloud`", file, scope.session)
	}
	body := map[string]any{"path": file, "sha256": target.SHA256, "access": sessionartifacts.ShareAccessRestricted, "privateOnly": true}
	if shareID != "" {
		body["shareId"] = shareID
	}
	page := sharepage.IsPage(file) && target.Size <= cloudPageMaxBytes
	var leftOut []string
	versions := map[string]string{}
	if page {
		html, err := c.cloudPageText(ctx, scope.session, target)
		if err != nil {
			return shareResult{}, err
		}
		files := []map[string]string{}
		found, skipped, scriptPaths := sharepage.Scan(file, html)
		for _, skip := range skipped {
			leftOut = append(leftOut, skip.Reference+" ("+skip.Reason+")")
		}
		report := sharepage.NewGuessReport(scriptPaths)
		for index, used := range found {
			artifact, ok := byPath[used.Relative]
			if used.Guessed && !ok {
				continue
			}
			report.Found(used)
			switch {
			case used.Video:
				leftOut = append(leftOut, used.Reference+" ("+sharepage.SkipVideo+")")
			case (!used.Guessed && index >= sharepage.MaxLookups) || len(files) >= sharepage.MaxFiles:
				leftOut = append(leftOut, used.Reference+" ("+sharepage.SkipLimit+")")
			case !ok:
				versions[used.Relative] = ""
				leftOut = append(leftOut, used.Reference+" ("+sharepage.SkipMissing+")")
			case !sharepage.InFolder(file, used.Relative):
				leftOut = append(leftOut, used.Reference+" ("+sharepage.SkipOutside+")")
			default:
				versions[used.Relative] = artifact.SHA256
				files = append(files, map[string]string{"path": used.Served, "artifactPath": used.Relative, "sha256": artifact.SHA256})
			}
		}
		for _, skip := range report.Skipped() {
			leftOut = append(leftOut, skip.Reference+" ("+skip.Reason+")")
		}
		body["files"] = files
	}
	var published struct {
		sharePublished
		PageFiles *struct {
			Included       int      `json:"included"`
			Missing        []string `json:"missing"`
			RefusedVideos  []string `json:"refusedVideos"`
			TooLargeVideos []string `json:"tooLargeVideos"`
		} `json:"pageFiles"`
	}
	unlock, err := c.lockPublication(ctx, scope, file, target.ID)
	if err != nil {
		return shareResult{}, err
	}
	defer unlock()
	if err := c.cloudCall(ctx, http.MethodPost, sessionPath+"/artifacts/share", body, "", &published); err != nil {
		return shareResult{}, ownerOnly(err)
	}
	share := published.Share
	record := sessionartifacts.ShareRecord{ShareID: share.ID, Fingerprint: target.SHA256, URL: share.url(), Access: share.access()}
	result := shareResult{Session: scope.session, Path: file, URL: share.url(), ShareID: share.ID, Access: share.access(), Replaced: shareID != ""}
	if page && published.PageFiles != nil {
		for _, missing := range published.PageFiles.Missing {
			leftOut = append(leftOut, missing+" (missing)")
		}
		for _, video := range append(published.PageFiles.RefusedVideos, published.PageFiles.TooLargeVideos...) {
			leftOut = append(leftOut, video+" (video)")
		}
		record.PageFiles = versions
		result.PageFiles = &sharedPageFiles{Included: published.PageFiles.Included, LeftOut: append([]string{}, leftOut...)}
	}
	key := sessionartifacts.ShareRecordKey(scope.baseURL, scope.recordSession, file)
	pathKey := key
	if target.ID != "" {
		key = sessionartifacts.ArtifactRecordKey(scope.baseURL, scope.recordSession, target.ID)
	}
	if err := c.recordsJSON(ctx, scope, http.MethodPut, "share-links", map[string]any{"key": key, "from": pathKey, "record": record}, nil); err != nil {
		return shareResult{}, fmt.Errorf("%s is published at %s, but recording it failed: %w", file, share.url(), err)
	}
	return result, nil
}

func (c *commandContext) cloudArtifacts(ctx context.Context, session string) ([]cloudArtifact, error) {
	var listed struct {
		Artifacts []cloudArtifact `json:"artifacts"`
	}
	err := c.cloudCall(ctx, http.MethodGet, "/sessions/"+url.PathEscape(session)+"/artifacts", nil, "", &listed)
	return listed.Artifacts, err
}

func (c *commandContext) cloudPageText(ctx context.Context, session string, page cloudArtifact) (string, error) {
	resp, err := c.cloudArtifactFile(ctx, session, page.Path)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(resp.Body, cloudPageMaxBytes+1))
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != page.SHA256 {
		return "", errors.New("the page changed while it was being shared; run this again")
	}
	return string(data), nil
}

func (c *commandContext) artifactUnshare(ctx context.Context, out io.Writer, args []string, asJSON bool) error {
	scope, file, err := c.shareScope(ctx, args, true)
	if err != nil {
		return err
	}
	if scope.hosted {
		var result map[string]string
		if err := c.deleteJSON(ctx, scope.hostedShares()+"?path="+url.QueryEscape(file), &result); err != nil {
			return err
		}
		if asJSON {
			return writeJSON(out, result)
		}
		_, err = fmt.Fprintf(out, "Unpublished %s; %s no longer opens.\n", file, cmp.Or(result["url"], "its link"))
		return err
	}
	shares, err := c.sessionShares(ctx, scope)
	if err != nil {
		return err
	}
	share, ok := findShare(shares, file)
	if !ok {
		share, ok = findShareByID(shares, file)
	}
	if !ok {
		return fmt.Errorf("%s has no share link; list them with `ao artifact shares`", file)
	}
	list, err := c.shareLinks(ctx)
	if err != nil {
		return err
	}
	owned := slices.IndexFunc(list.Shares, func(s cloudShareLink) bool { return s.ID == share.record.ShareID })
	if owned < 0 {
		return exitError{code: exitRefused, err: fmt.Errorf("%s is not a link of the Orchestrator account you are signed in with; unpublish it from the account that published it", cmp.Or(share.record.URL, file))}
	}
	forget := "share-links/" + url.PathEscape(share.record.ShareID)
	if c.dryRun {
		return c.checkAccess(ctx, http.MethodDelete, "/api/v1/"+forget, nil, nil)
	}
	if _, active := activeShare(list, share.record.ShareID); active {
		if err := c.closeShare(ctx, share.record.ShareID); err != nil {
			return err
		}
	}
	if err := c.recordsJSON(ctx, scope, http.MethodDelete, forget, nil, nil); err != nil {
		return err
	}
	result := map[string]string{"session": scope.session, "path": file, "shareId": share.record.ShareID, "url": share.record.URL}
	if asJSON {
		return writeJSON(out, result)
	}
	_, err = fmt.Fprintf(out, "Unpublished %s; %s no longer opens.\n", file, cmp.Or(share.record.URL, "its link"))
	return err
}

func (c *commandContext) closeShare(ctx context.Context, shareID string) error {
	err := c.cloudCall(ctx, http.MethodDelete, "/me/artifact-shares/"+url.PathEscape(shareID), nil, "", nil)
	if cloudStatus(err) == http.StatusNotFound {
		return nil
	}
	return err
}

type shareListing struct {
	Path    string   `json:"path"`
	URL     string   `json:"url"`
	ShareID string   `json:"shareId"`
	Access  string   `json:"access"`
	Invited []string `json:"invited"`
}

func (c *commandContext) artifactShares(ctx context.Context, out io.Writer, args []string, asJSON bool) error {
	scope, _, err := c.shareScope(ctx, args, false)
	if err != nil {
		return err
	}
	if scope.hosted {
		var res struct {
			Shares []shareListing `json:"shares"`
		}
		if err := c.getJSON(ctx, scope.hostedShares(), &res); err != nil {
			return err
		}
		return writeShareListings(out, scope.session, res.Shares, asJSON)
	}
	shares, err := c.sessionShares(ctx, scope)
	if err != nil {
		return err
	}
	list, err := c.shareLinks(ctx)
	if err != nil {
		return err
	}
	listings := []shareListing{}
	for _, share := range shares {
		link, active := activeShare(list, share.record.ShareID)
		if !active {
			continue
		}
		var grants shareGrants
		if err := c.cloudCall(ctx, http.MethodGet, "/me/artifact-shares/"+url.PathEscape(link.ID)+"/grants", nil, "", &grants); err != nil {
			return err
		}
		listings = append(listings, shareListing{Path: share.path, URL: link.url(), ShareID: link.ID, Access: link.access(), Invited: grants.names()})
	}
	return writeShareListings(out, scope.session, listings, asJSON)
}

func writeShareListings(out io.Writer, session string, listings []shareListing, asJSON bool) error {
	if asJSON {
		return writeJSON(out, map[string]any{"session": session, "shares": listings})
	}
	if len(listings) == 0 {
		_, err := fmt.Fprintf(out, "%s has no share links\n", session)
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "PATH\tLINK\tOPENS FOR\tSHARED WITH")
	for _, listing := range listings {
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", listing.Path, listing.URL, listing.Access, strings.Join(listing.Invited, ", "))
	}
	return tw.Flush()
}
