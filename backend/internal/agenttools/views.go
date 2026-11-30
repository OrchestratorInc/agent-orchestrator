package agenttools

import (
	"net/url"
	"time"
	"unicode/utf8"
)

// The DTOs below mirror only the daemon response fields the tools return,
// like the CLI's hand-mirrored DTOs. Anything not named here (project
// environment, agent configuration, metadata) never reaches an MCP client.

// host names the machine a result came from. Every tool answers for this
// machine today; the field lets other machines join later without changing
// any result's shape.
const host = "local"

type sessionDTO struct {
	ID            string `json:"id"`
	ProjectID     string `json:"projectId"`
	Kind          string `json:"kind"`
	Harness       string `json:"harness"`
	DisplayName   string `json:"displayName"`
	Mode          string `json:"mode"`
	Status        string `json:"status"`
	DisplayStatus string `json:"displayStatus"`
	Activity      struct {
		State          string    `json:"state"`
		LastActivityAt time.Time `json:"lastActivityAt"`
	} `json:"activity"`
	IsTerminated bool      `json:"isTerminated"`
	Branch       string    `json:"branch"`
	Model        string    `json:"model"`
	CreatedAt    time.Time `json:"createdAt"`
	LastEventAt  time.Time `json:"lastEventAt"`
	PRs          []prDTO   `json:"prs"`
}

type prDTO struct {
	URL          string `json:"url"`
	Number       int    `json:"number"`
	State        string `json:"state"`
	CI           string `json:"ci"`
	Review       string `json:"review"`
	Mergeability string `json:"mergeability"`
}

// sessionView is what a tool returns for a session.
type sessionView struct {
	ID            string    `json:"id"`
	Project       string    `json:"project,omitempty"`
	Link          string    `json:"link,omitempty"`
	Kind          string    `json:"kind"`
	Name          string    `json:"name,omitempty"`
	Agent         string    `json:"agent,omitempty"`
	Model         string    `json:"model,omitempty"`
	Mode          string    `json:"mode,omitempty"`
	Status        string    `json:"status"`
	DisplayStatus string    `json:"displayStatus,omitempty"`
	Activity      string    `json:"activity,omitempty"`
	Terminated    bool      `json:"terminated"`
	Branch        string    `json:"branch,omitempty"`
	PRs           []prDTO   `json:"prs,omitempty"`
	CreatedAt     time.Time `json:"createdAt"`
	LastEventAt   time.Time `json:"lastEventAt"`
}

// sessionLink is the ao-app:// deep link that opens a session in the
// Orchestrator desktop app (frontend/src/shared/deep-links.ts). It is empty
// when the project is unknown, since the app needs both ids.
func sessionLink(project, id string) string {
	if project == "" || id == "" {
		return ""
	}
	return "ao-app://sessions/" + url.PathEscape(project) + "/" + url.PathEscape(id)
}

func viewSession(s sessionDTO) sessionView {
	return sessionView{
		ID: s.ID, Project: s.ProjectID, Link: sessionLink(s.ProjectID, s.ID), Kind: s.Kind, Name: s.DisplayName, Agent: s.Harness, Model: s.Model,
		Mode: s.Mode, Status: s.Status, DisplayStatus: s.DisplayStatus, Activity: s.Activity.State,
		Terminated: s.IsTerminated, Branch: s.Branch, PRs: s.PRs, CreatedAt: s.CreatedAt, LastEventAt: s.LastEventAt,
	}
}

func viewSessions(in []sessionDTO) []sessionView {
	out := make([]sessionView, 0, len(in))
	for _, s := range in {
		out = append(out, viewSession(s))
	}
	return out
}

type sessionListDTO struct {
	Sessions   []sessionDTO `json:"sessions"`
	NextCursor string       `json:"nextCursor"`
}

type sessionResponseDTO struct {
	Session sessionDTO `json:"session"`
}

type projectSummaryDTO struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	Kind              string `json:"kind"`
	Path              string `json:"path"`
	OrchestratorAgent string `json:"orchestratorAgent"`
	ResolveError      string `json:"resolveError"`
	FolderMissing     bool   `json:"folderMissing"`
}

type roleDTO struct {
	Agent string `json:"agent"`
}

// projectDTO is GET /projects/{id}'s project, or its degraded form. Its
// config is read for the role agents only: the rest may hold environment
// values and is never decoded.
type projectDTO struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Path          string `json:"path"`
	Repo          string `json:"repo"`
	DefaultBranch string `json:"defaultBranch"`
	Agent         string `json:"agent"`
	FolderMissing bool   `json:"folderMissing"`
	Config        *struct {
		Worker       roleDTO `json:"worker"`
		Orchestrator roleDTO `json:"orchestrator"`
	} `json:"config"`
}

type historyDTO struct {
	Turns []struct {
		UserRequest   string    `json:"userRequest"`
		AgentResponse string    `json:"agentResponse"`
		At            time.Time `json:"at"`
		Harness       string    `json:"harness"`
	} `json:"turns"`
	Total  int `json:"total"`
	Offset int `json:"offset"`
}

// clip shortens text for a result, marking the cut.
func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return cutAtRune(text, limit) + "…"
}

// cutAtRune returns text's first limit bytes, backed up to a character
// boundary so the cut never splits a multi-byte UTF-8 character.
func cutAtRune(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}
