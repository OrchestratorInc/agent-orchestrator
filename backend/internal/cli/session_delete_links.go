package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

const (
	closeLinkAttempts = 3
	keepFilesInstead  = "or delete without `--delete-artifacts`, which keeps the files"
	signInToCloseLink = "sign in with `ao login` as the account that published them and try again, " + keepFilesInstead
)

type linkToClose struct {
	sessionShare
	scope shareScope
}

type deletedLink struct {
	Path    string `json:"path"`
	URL     string `json:"url,omitempty"`
	ShareID string `json:"shareId"`
}

func deletedLinks(links []linkToClose) []deletedLink {
	out := make([]deletedLink, 0, len(links))
	for _, link := range links {
		out = append(out, deletedLink{Path: link.path, URL: link.record.URL, ShareID: link.record.ShareID})
	}
	return out
}

func listLinks(links []linkToClose) string {
	var b strings.Builder
	for _, link := range links {
		b.WriteString("\n  " + strings.TrimSpace(link.path+"  "+link.record.URL))
	}
	return b.String()
}

func linksNotIn(links, shown []linkToClose) []linkToClose {
	return slices.DeleteFunc(slices.Clone(links), func(link linkToClose) bool {
		return slices.ContainsFunc(shown, func(s linkToClose) bool { return s.record.ShareID == link.record.ShareID })
	})
}

func deleteBlocked(session string, reason error, hint string, links []linkToClose) error {
	return exitError{code: exitRefused, err: hintedError{
		fmt.Errorf("session %s was not deleted: %w%s", session, reason, listLinks(links)), hint,
	}}
}

func (c *commandContext) linksToClose(ctx context.Context, session string) ([]linkToClose, error) {
	links, err := c.recordedLinks(ctx, session)
	if err != nil || len(links) == 0 {
		return nil, err
	}
	account, err := c.cloudLogin(ctx, false)
	var list cloudShareList
	if err == nil {
		list, err = c.shareLinks(ctx)
	}
	if err != nil {
		hint := signInToCloseLink
		if errors.Is(err, errDaemonUnavailable) || cloudStatus(err) >= http.StatusInternalServerError {
			hint = "try again once Orchestrator Cloud can be reached, " + keepFilesInstead
		}
		return nil, deleteBlocked(session, fmt.Errorf("its published links can't be closed: %w", err), hint, links)
	}
	var live, foreign []linkToClose
	for _, link := range links {
		at := slices.IndexFunc(list.Shares, func(s cloudShareLink) bool { return s.ID == link.record.ShareID })
		switch {
		case at < 0 || link.baseURL != account.root:
			foreign = append(foreign, link)
		case list.Shares[at].RevokedAt == "":
			link.record.URL = cmp.Or(list.Shares[at].url(), link.record.URL)
			live = append(live, link)
		}
	}
	if len(foreign) > 0 {
		return nil, deleteBlocked(session, errors.New("these published links are not from the Orchestrator account you are signed in with, so they can't be closed"), signInToCloseLink, foreign)
	}
	return live, nil
}

func (c *commandContext) recordedLinks(ctx context.Context, session string) ([]linkToClose, error) {
	scope := shareScope{session: session, recordSession: session}
	var records shareRecords
	err := c.getJSON(ctx, "sessions/"+url.PathEscape(session)+"/share-links", &records)
	if cloudStatus(err) == http.StatusNotFound {
		records, err = c.shareRecords(ctx, scope)
	}
	if refusedByGrant(err) && c.dryRun {
		return nil, nil
	}
	if errors.Is(err, errDaemonUnavailable) || refusedByGrant(err) {
		return nil, err
	}
	if err != nil {
		return nil, deleteBlocked(session, fmt.Errorf("its published links can't be checked: %w", err), "update Orchestrator there and try again, "+keepFilesInstead, nil)
	}
	shares := records.ofSession(session)
	if len(shares) > 0 {
		paths, err := c.artifactPaths(ctx, scope)
		if err != nil {
			return nil, err
		}
		nameShares(shares, paths)
	}
	var links []linkToClose
	for _, share := range shares {
		links = append(links, linkToClose{share, scope})
	}
	if c.host == "" {
		return links, nil
	}
	local := shareScope{session: session, recordSession: "host:" + c.hostID + "/" + session, localRecords: true}
	records, err = c.shareRecords(ctx, local)
	if errors.Is(err, errDaemonUnavailable) && !linksRecordedHere() {
		return links, nil
	}
	if err != nil {
		return nil, deleteBlocked(session, fmt.Errorf("the links published from this computer can't be checked: %w", err), "start Orchestrator on this computer and try again, "+keepFilesInstead, nil)
	}
	for _, share := range records.ofSession(local.recordSession) {
		links = append(links, linkToClose{share, local})
	}
	return links, nil
}

func linksRecordedHere() bool {
	cfg, err := config.Load()
	if err != nil {
		return true
	}
	data, err := os.ReadFile(filepath.Join(cfg.DataDir, sessionartifacts.ShareLinksFile))
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	var records map[string]json.RawMessage
	return json.Unmarshal(data, &records) != nil || len(records) > 0
}

func (c *commandContext) retryLink(ctx context.Context, do func() error) error {
	err := do()
	for attempt := 1; err != nil && !refusedByGrant(err) && ctx.Err() == nil && attempt < closeLinkAttempts; attempt++ {
		c.deps.Sleep(time.Second)
		err = do()
	}
	return err
}

func (c *commandContext) closeLinks(ctx context.Context, session string, links []linkToClose) (closed, live []linkToClose, err error) {
	var commands strings.Builder
	var lastErr error
	for _, link := range links {
		err := c.retryLink(ctx, func() error { return c.closeShare(ctx, link.record.ShareID) })
		if err == nil {
			closed = append(closed, link)
			err = c.retryLink(ctx, func() error {
				return c.recordsJSON(ctx, link.scope, http.MethodDelete, "share-links/"+url.PathEscape(link.record.ShareID), nil, nil)
			})
			var refused apiResponseError
			if err != nil && (!errors.As(err, &refused) || refused.ErrorBody.Code != "GRANT_REFUSED") {
				_, _ = fmt.Fprintf(c.deps.Err, "warning: %s no longer opens, but the record of its closed link could not be removed: %v\n", link.path, err)
			}
			continue
		}
		lastErr = err
		live = append(live, link)
		flags := c.hostFlags()
		if link.scope.localRecords {
			flags = ""
		}
		fmt.Fprintf(&commands, "\n  ao artifact unshare %s %s%s", link.scope.recordSession, link.record.ShareID, flags)
	}
	if len(live) == 0 {
		return closed, nil, nil
	}
	where := ""
	if c.fromSession != "" {
		where = " outside this agent session"
	} else if os.Getenv(agentTokenEnv) != "" {
		where = " without " + agentTokenEnv
	}
	return closed, live, fmt.Errorf("session %s was deleted, but these published links still open: %w%s\nClose them%s with:%s", session, lastErr, listLinks(live), where, commands.String())
}
