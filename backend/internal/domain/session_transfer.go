package domain

import (
	"fmt"
	"net/url"
	"slices"
	"strings"
)

// SessionTransfer is what one machine hands another to continue a session
// there: its branch head, a file with the work and conversation origin may not
// have, and the session's settings.
type SessionTransfer struct {
	TransferID string                `json:"transferId"`
	Source     SessionTransferSource `json:"source"`
	// RepoKey identifies the repository; the destination project must match it.
	RepoKey        string `json:"repoKey"`
	CurrentRepoKey string `json:"currentRepoKey,omitempty"`
	Branch         string `json:"branch"`
	HeadSHA        string `json:"headSha"`
	// PreservedRef names the uncommitted work in the bundle; empty when there was none.
	PreservedRef string `json:"preservedRef,omitempty"`
	// Archive is the one file the move carries; nil when origin has all the
	// work and no conversation moves.
	Archive *SessionTransferArchive `json:"archive,omitempty"`
	// Bundle is true when Archive holds a git bundle.
	Bundle bool `json:"bundle,omitempty"`
	// Native describes the agent conversation in Archive; nil when none moves.
	Native *SessionTransferNative `json:"native,omitempty"`
	// Mode is the session's mode on the source. A session that resumes its own
	// conversation runs in its CLI's terminal instead.
	Mode SessionMode `json:"mode,omitempty"`
	// HandoffNote starts the agent on a new conversation when the moved one
	// cannot be resumed.
	HandoffNote string       `json:"handoffNote"`
	Harness     AgentHarness `json:"harness"`
	// Kind is the moved session's kind. An orchestrator arrives as the
	// project's orchestrator, on the destination's own orchestrator branch.
	Kind            SessionKind     `json:"kind,omitempty"`
	Model           string          `json:"model,omitempty"`
	Effort          string          `json:"effort,omitempty"`
	EffortPinned    bool            `json:"effortPinned,omitempty"`
	Permissions     PermissionMode  `json:"permissions,omitempty"`
	DisplayName     string          `json:"displayName,omitempty"`
	IssueID         IssueID         `json:"issueId,omitempty"`
	RequestedOutput RequestedOutput `json:"requestedOutput,omitempty"`
	PullRequests    []string        `json:"pullRequests,omitempty"`
	// Artifacts counts the artifact files the move leaves on the source.
	Artifacts *ArtifactTotals `json:"artifacts,omitempty"`
	// BrowserTemporary keeps the session's browser signed out where it moves.
	BrowserTemporary bool `json:"browserTemporary,omitempty"`
	// QueuedMessages are the messages still waiting for the agent when it
	// stopped, oldest first. The destination delivers them.
	QueuedMessages []SessionTransferMessage `json:"queuedMessages,omitempty"`
	// OtherAgentMessages are not Sendable, mostly because they were queued for an
	// agent other than Harness. The destination must not deliver them; the source tells the user.
	OtherAgentMessages []SessionTransferMessage `json:"otherAgentMessages,omitempty"`
}

// SessionTransferMessage is a message a moved agent had not taken yet.
type SessionTransferMessage struct {
	Text           string `json:"text"`
	AuthoredByUser bool   `json:"authoredByUser,omitempty"`
	SenderName     string `json:"senderName,omitempty"`
	// ForAgent is the agent the message waited to switch to.
	ForAgent AgentHarness `json:"forAgent,omitempty"`
	// Unsure is set while a terminal is typed the message, and stays when nothing confirms it arrived.
	Unsure bool `json:"unsure,omitempty"`
}

// Sendable is false for a message the user must send, or check, themselves.
func (m SessionTransferMessage) Sendable() bool { return m.ForAgent == "" && !m.Unsure }

// UnsentNote tells the user about a message that is not Sendable.
func (m SessionTransferMessage) UnsentNote() string {
	if m.Unsure {
		return "A queued message may not have reached the agent after a move. Check the terminal, and send it again if it is missing: " + m.Text
	}
	return fmt.Sprintf("Moving this session took a queued message for %s off the queue without sending it. Send it to %s again if you still need it: %s", m.ForAgent, m.ForAgent, m.Text)
}

// SessionTransferSource names the session a transfer came from.
type SessionTransferSource struct {
	Label     string    `json:"label"`
	SessionID SessionID `json:"sessionId"`
}

// SessionTransferArchive describes the one file a move carries.
type SessionTransferArchive struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// SessionTransferNative describes the agent's own conversation in a move.
type SessionTransferNative struct {
	NativeID   string `json:"nativeId"`
	SourceCwd  string `json:"sourceCwd"`
	CLIVersion string `json:"cliVersion,omitempty"`
}

// SessionTransferDestination records where a moved session continues.
type SessionTransferDestination struct {
	HostID    string    `json:"hostId"`
	Label     string    `json:"label"`
	ProjectID ProjectID `json:"projectId"`
	SessionID SessionID `json:"sessionId"`
	// Resumed says the destination resumed the moved conversation, so the
	// source's copy of it can go when the move is committed.
	Resumed bool `json:"resumed,omitempty"`
}

// SessionMovedTo marks a session that continues on another machine.
type SessionMovedTo struct {
	TransferID string    `json:"transferId"`
	HostID     string    `json:"hostId"`
	Label      string    `json:"label"`
	ProjectID  ProjectID `json:"projectId"`
	SessionID  SessionID `json:"sessionId"`
}

// Pending reports a move that was prepared but not yet finished.
func (m SessionMovedTo) Pending() bool { return m.SessionID == "" }

// CurrentRepoKey returns key under its repository's current name when renames records a rename, or "".
func CurrentRepoKey(key string, renames []RepositoryRename) string {
	for _, r := range renames {
		if key == r.Host+"/"+r.OldName {
			return r.Host + "/" + r.Name
		}
	}
	return ""
}

// WorkspaceRepoKey names a repository of a workspace project across machines.
type WorkspaceRepoKey struct {
	// Name is the repository's name in the workspace, RootWorkspaceRepoName for the workspace folder itself.
	Name           string `json:"name"`
	RepoKey        string `json:"repoKey"`
	CurrentRepoKey string `json:"currentRepoKey,omitempty"`
}

// WorkspaceRepoKeys lists the repositories of a workspace project a session can move into. It is never nil.
func WorkspaceRepoKeys(project ProjectRecord, repos []WorkspaceRepoRecord, renames []RepositoryRename) []WorkspaceRepoKey {
	out := []WorkspaceRepoKey{}
	add := func(name, origin string) {
		if key := TransferRepoKey(origin); key != "" {
			out = append(out, WorkspaceRepoKey{Name: name, RepoKey: key, CurrentRepoKey: CurrentRepoKey(key, renames)})
		}
	}
	// An owned root holds no repository, yet carries the origin of one of its children.
	if !project.RootManaged {
		add(RootWorkspaceRepoName, project.RepoOriginURL)
	}
	for _, repo := range repos {
		if repo.GitStatus.WithDefault() != GitStatusNeedsInit {
			add(repo.Name, repo.RepoOriginURL)
		}
	}
	return out
}

// MatchWorkspaceRepos returns the names of the repositories in repos that keys name.
func MatchWorkspaceRepos(repos []WorkspaceRepoKey, keys []string) []string {
	var names []string
	for _, repo := range repos {
		if RepoKeysMatch(keys, []string{repo.RepoKey, repo.CurrentRepoKey}) {
			names = append(names, repo.Name)
		}
	}
	return names
}

// RepoKeysMatch reports whether a and b share a non-empty repository key.
func RepoKeysMatch(a, b []string) bool {
	return slices.ContainsFunc(a, func(key string) bool { return key != "" && slices.Contains(b, key) })
}

// TransferRepoKey names the repository a move must find on the other
// computer: RepositoryKey, or the remote without credentials when it names no
// provider repository, such as a local path or a git:// path on the network.
func TransferRepoKey(origin string) string {
	clone := CloneURL(origin)
	if u, err := url.Parse(clone); err == nil && u.Scheme == "https" && u.Port() == "443" {
		u.Host = strings.TrimSuffix(u.Host, ":443")
		clone = u.String()
	}
	if id, err := ParseRepositoryIdentity(clone); err == nil {
		// Only GitHub's public endpoints are known aliases across hosts and ports.
		u, _ := url.Parse(clone)
		if id.Host == "github.com" || id.Host == "www.github.com" ||
			(u != nil && u.Scheme == "ssh" && (id.Host == "ssh.github.com:443" || id.Host == "github.com:22")) ||
			(u != nil && u.Scheme == "https" && id.Host == "github.com:443") {
			return RepositoryKey(clone)
		}
		if u != nil && u.Port() != "" {
			return strings.TrimSuffix(clone, "/")
		}
		return id.Host + "/" + id.Namespace + "/" + id.Name
	}
	return strings.TrimSuffix(clone, "/")
}

// CloneURL is a Git remote without the credentials, query or fragment its URL
// may carry. An SSH user name stays: it selects the server's Git account.
func CloneURL(origin string) string {
	origin = strings.TrimSpace(origin)
	scheme, rest, ok := strings.Cut(origin, "://")
	if !ok {
		return origin
	}
	if i := strings.IndexAny(rest, "?#"); i >= 0 {
		rest = rest[:i]
	}
	authority, path, hasPath := strings.Cut(rest, "/")
	if strings.Contains(path, "@") && !strings.EqualFold(scheme, "file") && (strings.Contains(authority, ":") || strings.Contains(authority, "@") || !strings.Contains(path, "/") && !strings.HasPrefix(path, "@")) {
		return ""
	}
	if i := strings.LastIndex(authority, "@"); i >= 0 {
		user, _, _ := strings.Cut(authority[:i], ":")
		authority = authority[i+1:]
		if strings.Contains(scheme, "ssh") {
			authority = user + "@" + authority
		}
	}
	if hasPath {
		authority += "/" + path
	}
	return scheme + "://" + authority
}
