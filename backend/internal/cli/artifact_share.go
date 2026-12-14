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
	"net/mail"
	"net/url"
	"path"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/sharepage"
)

const (
	sharePresignBatch = 8
	sharePollEvery    = 400 * time.Millisecond
	cloudPageMaxBytes = sharepage.MaxScannedPage
)

type shareOptions struct {
	access   string
	invite   []string
	uninvite []string
	asJSON   bool
}

func newArtifactShareCommands(ctx *commandContext) []*cobra.Command {
	var opts shareOptions
	share := &cobra.Command{
		Use:   "share [<session>] <path>",
		Short: "Publish an artifact as a share link, or change who it opens for",
		Long: "Publish a file in a session's artifacts as a share link owned by your Orchestrator\n" +
			"account, and print the link. An HTML page goes with the images and other files it\n" +
			"uses from its own folder. Sharing a file again updates the same link; with --access,\n" +
			"--invite or --uninvite, a published file's link only changes who it opens for.\n\n" +
			"Inside a session, the session is this one; an agent shares only its own session's\n" +
			"artifacts. A new link opens for anyone; --access restricted opens it only for you\n" +
			"and the people, teams or workspace it is shared with. --invite and --uninvite take\n" +
			"an email, team:NAME, or workspace; inviting sends no email.\n\n" +
			"These commands need `ao login`. With --host cloud, Orchestrator must also be running on\n" +
			"this machine: it keeps the record of each link.",
		Example: `  ao artifact share proof/index.html
  ao artifact share report.html --access restricted --invite dev@acme.co
  ao artifact share 4f0c9e2a-... report.html --host cloud`,
		Args: usageArgs(cobra.RangeArgs(1, 2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactShare(cmd.Context(), cmd.OutOrStdout(), args, opts)
		},
	}
	share.Flags().StringVar(&opts.access, "access", "", "Who the link opens for: anyone or restricted")
	share.Flags().StringArrayVar(&opts.invite, "invite", nil, "Share the link with an email, team:NAME or workspace (repeatable)")
	share.Flags().StringArrayVar(&opts.uninvite, "uninvite", nil, "Stop sharing the link with an email, team:NAME or workspace (repeatable)")
	ctx.bindJSON(share, &opts.asJSON)

	var unshareJSON bool
	unshare := &cobra.Command{
		Use:   "unshare [<session>] <path>",
		Short: "Unpublish an artifact's share link",
		Long:  "Unpublish the share link a session's artifact was published to. The link stops opening at once.",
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
		Long:  "List the share links a session's artifacts are published to: path, link, who it opens for, and who it is shared with.",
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
	session       string
	recordSession string
	baseURL       string
	cloud         bool
	org           string
}

func (c *commandContext) shareScope(ctx context.Context, args []string, withPath bool) (shareScope, string, error) {
	var session, file string
	switch {
	case withPath && len(args) == 2:
		session, file = strings.TrimSpace(args[0]), args[1]
	case withPath:
		file = args[0]
	case len(args) == 1:
		session = strings.TrimSpace(args[0])
	}
	own := c.fromSession
	if session == "" {
		session = own
	}
	if session == "" {
		return shareScope{}, "", usageError{errors.New("name the session, as in `ao artifact share <session> <path>`; inside a session it is that session")}
	}
	if own != "" && session != own {
		return shareScope{}, "", exitError{code: exitRefused, err: fmt.Errorf("an agent shares only its own session's artifacts; this is %s", own)}
	}
	file = path.Clean(strings.Trim(strings.TrimSpace(file), "/"))
	if withPath && (file == "." || file == ".." || strings.HasPrefix(file, "../")) {
		return shareScope{}, "", usageError{errors.New("usage: a path in the session's artifacts is required")}
	}
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return shareScope{}, "", err
	}
	scope := shareScope{session: session, recordSession: session, baseURL: account.root, cloud: c.onCloud(), org: account.orgID}
	if scope.cloud {
		scope.recordSession = "cloud:" + account.orgID + "/" + session
	}
	return scope, file, nil
}

func (c *commandContext) recordsJSON(ctx context.Context, scope shareScope, method, rel string, body, out any) error {
	if scope.cloud {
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
	key    string
	path   string
	record sessionartifacts.ShareRecord
}

func (c *commandContext) sessionShares(ctx context.Context, scope shareScope) ([]sessionShare, error) {
	records, err := c.shareRecords(ctx, scope)
	if err != nil {
		return nil, err
	}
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
	var out []sessionShare
	for key, record := range records.Records {
		var parts []string
		if json.Unmarshal([]byte(key), &parts) != nil || len(parts) < 3 || parts[0] != scope.baseURL || parts[1] != scope.recordSession {
			continue
		}
		file := parts[2]
		if len(parts) == 4 {
			file = cmp.Or(paths[parts[3]], "(artifact "+parts[3]+")")
		}
		out = append(out, sessionShare{key: key, path: file, record: record})
	}
	slices.SortFunc(out, func(a, b sessionShare) int { return strings.Compare(a.path, b.path) })
	return out, nil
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

type shareResult struct {
	Session   string           `json:"session"`
	Path      string           `json:"path"`
	URL       string           `json:"url"`
	ShareID   string           `json:"shareId"`
	Access    string           `json:"access"`
	Replaced  bool             `json:"replaced"`
	Invited   []string         `json:"invited"`
	PageFiles *sharedPageFiles `json:"pageFiles,omitempty"`

	changedOnly bool
}

type sharedPageFiles struct {
	Included int      `json:"included"`
	LeftOut  []string `json:"leftOut"`
}

func (c *commandContext) artifactShare(ctx context.Context, out io.Writer, args []string, opts shareOptions) error {
	if opts.access != "" && opts.access != sessionartifacts.ShareAccessAnyone && opts.access != sessionartifacts.ShareAccessRestricted {
		return usageError{errors.New("--access is anyone or restricted")}
	}
	for _, who := range append(slices.Clone(opts.invite), opts.uninvite...) {
		if kind, _ := shareSubject(who); kind == "" {
			return usageError{fmt.Errorf("%q is not an email, team:NAME or workspace", who)}
		}
	}
	scope, file, err := c.shareScope(ctx, args, true)
	if err != nil {
		return err
	}
	shares, err := c.sessionShares(ctx, scope)
	if err != nil {
		return err
	}
	list, err := c.shareLinks(ctx)
	if err != nil {
		return err
	}
	var link cloudShareLink
	live := false
	if existing, ok := findShare(shares, file); ok {
		link, live = activeShare(list, existing.record.ShareID)
	}
	var result shareResult
	switch {
	case live && (opts.access != "" || len(opts.invite) > 0 || len(opts.uninvite) > 0):
		if c.dryRun {
			return c.checkAccess(ctx, http.MethodPost, "/api/v1/share-links/access", map[string]string{"shareId": link.ID, "access": cmp.Or(opts.access, link.access())}, nil)
		}
		result = shareResult{Session: scope.session, Path: file, URL: link.url(), ShareID: link.ID, Access: link.access(), changedOnly: true}
	case scope.cloud:
		result, err = c.shareCloudArtifact(ctx, scope, file, link.ID, opts.access)
	default:
		result, err = c.shareLocalArtifact(ctx, scope, file, link.ID, opts.access)
	}
	if err != nil {
		return err
	}
	if opts.access != "" && result.Access != opts.access {
		if err := c.setShareAccess(ctx, scope, result.ShareID, opts.access); err != nil {
			return fmt.Errorf("%s is published at %s, but changing who it opens for failed: %w", file, result.URL, err)
		}
		result.Access = opts.access
	}
	grants, err := c.changeShareGrants(ctx, scope, result.ShareID, opts.invite, opts.uninvite)
	if err != nil {
		return fmt.Errorf("%s is published at %s, but sharing it failed: %w", file, result.URL, err)
	}
	result.Invited = grants.names()
	if opts.asJSON {
		return writeJSON(out, result)
	}
	return writeShareSummary(out, result)
}

func (c *commandContext) setShareAccess(ctx context.Context, scope shareScope, shareID, access string) error {
	record := "share-links/access"
	body := map[string]string{"shareId": shareID, "access": access}
	if c.dryRun {
		return c.checkAccess(ctx, http.MethodPost, "/api/v1/"+record, body, nil)
	}
	var changed cloudShareLink
	if err := c.cloudCall(ctx, http.MethodPatch, "/me/artifact-shares/"+url.PathEscape(shareID), map[string]string{"access": access}, "", &changed); err != nil {
		return err
	}
	if changed.access() != access {
		return fmt.Errorf("the link still opens for %s", changed.access())
	}
	return c.recordsJSON(ctx, scope, http.MethodPost, record, body, nil)
}

func writeShareSummary(out io.Writer, r shareResult) error {
	opens := "anyone with the link"
	if r.Access == sessionartifacts.ShareAccessRestricted {
		opens = "you"
		if len(r.Invited) > 0 {
			opens += " and " + strings.Join(r.Invited, ", ")
		}
	}
	verb := "Published " + r.Path
	switch {
	case r.changedOnly:
		verb = "Changed who " + r.Path + " opens for"
	case r.Replaced:
		verb = "Updated " + r.Path
	}
	if _, err := fmt.Fprintf(out, "%s: %s\nIt opens for %s.\n", verb, r.URL, opens); err != nil {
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

func (c *commandContext) shareLocalArtifact(ctx context.Context, scope shareScope, file, shareID, access string) (shareResult, error) {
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
			_ = c.cloudCall(context.WithoutCancel(ctx), http.MethodPost, "/me/artifact-shares/uploads/abort", map[string]string{"uploadToken": upload.UploadToken}, "", nil)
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
	finalize := map[string]any{"uploadToken": upload.UploadToken, "parts": parts}
	if access != "" {
		finalize["access"] = access
	}
	if tokens != nil {
		finalize["files"] = tokens
	}
	var published sharePublished
	if err := c.cloudCall(ctx, http.MethodPost, "/me/artifact-shares/finalize", finalize, "", &published); err != nil {
		return shareResult{}, err
	}
	finalized = true
	share := published.Share
	record := map[string]any{"baseUrl": scope.baseURL, "shareId": share.ID, "url": share.url(), "access": share.access(), "pageFiles": page && tokens != nil}
	if id := artifactID(res.Session.ArtifactFiles, snap.Path); id != "" {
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

func (c *commandContext) shareCloudArtifact(ctx context.Context, scope shareScope, file, shareID, access string) (shareResult, error) {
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
	body := map[string]any{"path": file, "sha256": target.SHA256}
	if shareID != "" {
		body["shareId"] = shareID
	}
	if access != "" {
		body["access"] = access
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
		found, skipped := sharepage.Files(file, html)
		for _, skip := range skipped {
			leftOut = append(leftOut, skip.Reference+" ("+skip.Reason+")")
		}
		for index, used := range found {
			artifact, ok := byPath[used.Relative]
			switch {
			case index >= sharepage.MaxLookups || len(files) >= sharepage.MaxFiles:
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
	if err := c.cloudCall(ctx, http.MethodPost, sessionPath+"/artifacts/share", body, "", &published); err != nil {
		return shareResult{}, err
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

func (c *commandContext) changeShareGrants(ctx context.Context, scope shareScope, shareID string, invite, uninvite []string) (shareGrants, error) {
	grantsPath := "/me/artifact-shares/" + url.PathEscape(shareID) + "/grants"
	if len(invite) > 0 {
		body := map[string]any{}
		var emails, teams []string
		for _, who := range invite {
			switch kind, value := shareSubject(who); kind {
			case "email":
				emails = append(emails, value)
			case "team":
				id, err := c.teamID(ctx, value)
				if err != nil {
					return shareGrants{}, err
				}
				teams = append(teams, id)
			case "workspace":
				body["workspace"] = true
			default:
				return shareGrants{}, usageError{fmt.Errorf("%q is not an email, team:NAME or workspace", who)}
			}
		}
		if len(emails) > 0 {
			body["emails"] = emails
		}
		if len(teams) > 0 {
			body["teamIds"] = teams
		}
		if len(teams) > 0 || body["workspace"] == true {
			body["orgId"] = scope.org
		}
		if err := c.cloudCall(ctx, http.MethodPost, grantsPath, body, "", nil); err != nil {
			return shareGrants{}, err
		}
	}
	var grants shareGrants
	if err := c.cloudCall(ctx, http.MethodGet, grantsPath, nil, "", &grants); err != nil {
		return shareGrants{}, err
	}
	if len(uninvite) == 0 {
		return grants, nil
	}
	for _, who := range uninvite {
		kind, value := shareSubject(who)
		var matched []shareGrant
		switch kind {
		case "email":
			matched = slices.DeleteFunc(slices.Clone(grants.Grants), func(g shareGrant) bool { return !strings.EqualFold(g.Email, value) })
		case "team":
			matched = slices.DeleteFunc(slices.Clone(grants.Teams), func(g shareGrant) bool { return !strings.EqualFold(g.Name, value) && g.TeamID != value })
		case "workspace":
			matched = grants.Workspaces
		default:
			return shareGrants{}, usageError{fmt.Errorf("%q is not an email, team:NAME or workspace", who)}
		}
		if len(matched) == 0 {
			return shareGrants{}, fmt.Errorf("the link is not shared with %s", who)
		}
		for _, grant := range matched {
			if err := c.cloudCall(ctx, http.MethodDelete, grantsPath+"/"+url.PathEscape(grant.ID), nil, "", nil); err != nil {
				return shareGrants{}, err
			}
		}
	}
	grants = shareGrants{}
	err := c.cloudCall(ctx, http.MethodGet, grantsPath, nil, "", &grants)
	return grants, err
}

func shareSubject(who string) (kind, value string) {
	who = strings.TrimSpace(who)
	switch {
	case strings.EqualFold(who, "workspace"):
		return "workspace", ""
	case strings.HasPrefix(strings.ToLower(who), "team:"):
		return "team", strings.TrimSpace(who[len("team:"):])
	}
	if address, err := mail.ParseAddress(who); err == nil && address.Address == who {
		return "email", who
	}
	return "", who
}

func (c *commandContext) teamID(ctx context.Context, name string) (string, error) {
	var teams struct {
		Teams []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"teams"`
	}
	if err := c.cloudCall(ctx, http.MethodGet, "/teams", nil, "", &teams); err != nil {
		return "", err
	}
	for _, team := range teams.Teams {
		if team.ID == name || strings.EqualFold(team.Name, name) {
			return team.ID, nil
		}
	}
	return "", fmt.Errorf("no team named %q in this workspace", name)
}

func (c *commandContext) artifactUnshare(ctx context.Context, out io.Writer, args []string, asJSON bool) error {
	scope, file, err := c.shareScope(ctx, args, true)
	if err != nil {
		return err
	}
	shares, err := c.sessionShares(ctx, scope)
	if err != nil {
		return err
	}
	share, ok := findShare(shares, file)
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
		if err := c.cloudCall(ctx, http.MethodDelete, "/me/artifact-shares/"+url.PathEscape(share.record.ShareID), nil, "", nil); err != nil && cloudStatus(err) != http.StatusNotFound {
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
	if asJSON {
		return writeJSON(out, map[string]any{"session": scope.session, "shares": listings})
	}
	if len(listings) == 0 {
		_, err := fmt.Fprintf(out, "%s has no share links\n", scope.session)
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "PATH\tLINK\tOPENS FOR\tSHARED WITH")
	for _, listing := range listings {
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", listing.Path, listing.URL, listing.Access, strings.Join(listing.Invited, ", "))
	}
	return tw.Flush()
}
