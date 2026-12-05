package cloudapi

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"time"
)

// ProjectDetail is a cloud project with the settings the orchestrator file
// manages; Raw keeps the rest.
type ProjectDetail struct {
	ID              string         `json:"id"`
	DisplayName     string         `json:"displayName"`
	RepositoryURL   string         `json:"repositoryUrl"`
	DefaultBranch   string         `json:"defaultBranch"`
	Standalone      bool           `json:"standalone,omitempty"`
	StandaloneAgent bool           `json:"standaloneAgent,omitempty"`
	Config          map[string]any `json:"config,omitempty"`
	ManagedBy       *string        `json:"managedBy,omitempty"`
}

// ProjectDetailPage is one page of listProjects.
type ProjectDetailPage struct {
	Items []ProjectDetail `json:"items"`
	Page  PageInfo        `json:"page"`
}

// EnvironmentVariable is one project variable; Value is empty for members
// who may not read values (the orchestrator file never reads them).
type EnvironmentVariable struct {
	Name string `json:"name"`
}

// ProjectEnvironmentNames is getProjectEnvironment's answer, names only.
type ProjectEnvironmentNames struct {
	Variables []EnvironmentVariable `json:"variables"`
	Editable  bool                  `json:"editable"`
}

// GitHubRepository is one repository granted to the organization.
type GitHubRepository struct {
	GitHubRepositoryID string `json:"githubRepositoryId"`
	FullName           string `json:"fullName"`
	DefaultBranch      string `json:"defaultBranch"`
	Access             string `json:"access,omitempty"`
}

// GitHubRepositoryPage is one page of listGitHubRepositories.
type GitHubRepositoryPage struct {
	Items []GitHubRepository `json:"items"`
	Page  PageInfo           `json:"page"`
}

// AutomationDetail is a cloud automation.
type AutomationDetail struct {
	ID                string  `json:"id"`
	ProjectID         string  `json:"projectId"`
	DisplayName       string  `json:"displayName"`
	Prompt            string  `json:"prompt"`
	Harness           string  `json:"harness"`
	Model             string  `json:"model,omitempty"`
	ReasoningEffort   string  `json:"reasoningEffort,omitempty"`
	RRule             string  `json:"rrule"`
	Timezone          string  `json:"timezone"`
	Enabled           bool    `json:"enabled"`
	MaxRuntimeMinutes int     `json:"maxRuntimeMinutes"`
	DisabledReason    string  `json:"disabledReason,omitempty"`
	CanEdit           bool    `json:"canEdit"`
	ManagedBy         *string `json:"managedBy,omitempty"`
}

// AutomationPage is one page of listAutomations.
type AutomationPage struct {
	Items []AutomationDetail `json:"items"`
	Page  PageInfo           `json:"page"`
}

// ChatModel is one model of a harness's catalog.
type ChatModel struct {
	ID      string   `json:"id"`
	Default bool     `json:"default"`
	Efforts []string `json:"efforts,omitempty"`
}

// RunItemInput is one item of createRun.
type RunItemInput struct {
	Key    string `json:"key"`
	Prompt string `json:"prompt"`
}

// RunSource names the orchestrator file a run came from.
type RunSource struct {
	ManagedBy string `json:"managedBy"`
	FileHash  string `json:"fileHash"`
}

// CreateRunInput is createRun's body.
type CreateRunInput struct {
	Recipe        string         `json:"recipe"`
	ProjectID     string         `json:"projectId"`
	Kind          string         `json:"kind"`
	Harness       string         `json:"harness"`
	Model         string         `json:"model,omitempty"`
	Effort        string         `json:"effort,omitempty"`
	MaxParallel   int            `json:"maxParallel"`
	BudgetMinutes int            `json:"budgetMinutes,omitempty"`
	OpenPR        bool           `json:"openPr"`
	Checks        []string       `json:"checks,omitempty"`
	Items         []RunItemInput `json:"items"`
	Source        *RunSource     `json:"source,omitempty"`
}

// RunEstimateInput is estimateRun's body.
type RunEstimateInput struct {
	ProjectID string `json:"projectId"`
	Kind      string `json:"kind"`
	Harness   string `json:"harness"`
	Model     string `json:"model,omitempty"`
	Items     int    `json:"items"`
}

// RunEstimate is estimateRun's answer.
type RunEstimate struct {
	EstimateMinutes int      `json:"estimateMinutes"`
	PerItemMinutes  int      `json:"perItemMinutes"`
	Basis           string   `json:"basis"`
	Credits         *float64 `json:"credits,omitempty"`
}

// RunCounts tallies a run's items by status.
type RunCounts struct {
	Pending   int `json:"pending"`
	Running   int `json:"running"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
	Canceled  int `json:"canceled"`
	Skipped   int `json:"skipped"`
}

// RunItem is one item of a run.
type RunItem struct {
	Key         string `json:"key"`
	Status      string `json:"status"`
	SessionID   string `json:"sessionId,omitempty"`
	MinutesUsed int    `json:"minutesUsed"`
	PRURL       string `json:"prUrl,omitempty"`
	ErrorCode   string `json:"errorCode,omitempty"`
	StartedAt   string `json:"startedAt,omitempty"`
	FinishedAt  string `json:"finishedAt,omitempty"`
}

// Run is a cloud run. Raw keeps the whole object for --json.
type Run struct {
	ID              string    `json:"id"`
	Recipe          string    `json:"recipe"`
	ProjectID       string    `json:"projectId"`
	Status          string    `json:"status"`
	Kind            string    `json:"kind"`
	Harness         string    `json:"harness"`
	Model           string    `json:"model,omitempty"`
	MaxParallel     int       `json:"maxParallel"`
	BudgetMinutes   *int      `json:"budgetMinutes"`
	MinutesUsed     int       `json:"minutesUsed"`
	EstimateMinutes *int      `json:"estimateMinutes"`
	Counts          RunCounts `json:"counts"`
	Items           []RunItem `json:"items"`
	CreatedAt       string    `json:"createdAt"`
	UpdatedAt       string    `json:"updatedAt"`

	Raw json.RawMessage `json:"-"`
}

// UnmarshalJSON keeps the whole object in Raw.
func (r *Run) UnmarshalJSON(data []byte) error {
	type plain Run
	if err := json.Unmarshal(data, (*plain)(r)); err != nil {
		return err
	}
	r.Raw = append(json.RawMessage(nil), data...)
	return nil
}

// MarshalJSON writes Raw when the run came from AO Cloud.
func (r Run) MarshalJSON() ([]byte, error) {
	if len(r.Raw) > 0 {
		return r.Raw, nil
	}
	type plain Run
	return json.Marshal(plain(r))
}

// RunPage is one page of listRuns.
type RunPage struct {
	Items []Run    `json:"items"`
	Page  PageInfo `json:"page"`
}

func pageQuery(cursor string, limit int) url.Values {
	q := url.Values{}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	return q
}

// ListProjectDetails calls listProjects for one page.
func (c *Client) ListProjectDetails(ctx context.Context, orgID, cursor string, limit int) (ProjectDetailPage, error) {
	var out ProjectDetailPage
	err := c.Call(ctx, "listProjects", []string{orgID}, pageQuery(cursor, limit), "", nil, &out)
	return out, err
}

// ProjectEnvironmentNames calls getProjectEnvironment and keeps the names.
func (c *Client) ProjectEnvironmentNames(ctx context.Context, orgID, projectID string) (ProjectEnvironmentNames, error) {
	var out ProjectEnvironmentNames
	err := c.Call(ctx, "getProjectEnvironment", []string{orgID, projectID}, nil, "", nil, &out)
	return out, err
}

// ListGitHubRepositories calls listGitHubRepositories for one page.
func (c *Client) ListGitHubRepositories(ctx context.Context, orgID, cursor string, limit int) (GitHubRepositoryPage, error) {
	var out GitHubRepositoryPage
	err := c.Call(ctx, "listGitHubRepositories", []string{orgID}, pageQuery(cursor, limit), "", nil, &out)
	return out, err
}

type projectEnvelope struct {
	Project ProjectDetail `json:"project"`
}

// CreateProjectFromGitHub calls createProjectFromGitHub.
func (c *Client) CreateProjectFromGitHub(ctx context.Context, orgID, idempotencyKey string, body map[string]any) (ProjectDetail, error) {
	var out projectEnvelope
	err := c.Call(ctx, "createProjectFromGitHub", []string{orgID}, nil, idempotencyKey, body, &out)
	return out.Project, err
}

// CreateStandaloneProject calls createStandaloneProject.
func (c *Client) CreateStandaloneProject(ctx context.Context, orgID, idempotencyKey string, body map[string]any) (ProjectDetail, error) {
	var out projectEnvelope
	err := c.Call(ctx, "createStandaloneProject", []string{orgID}, nil, idempotencyKey, body, &out)
	return out.Project, err
}

// UpdateProjectSettings calls updateProjectSettings.
func (c *Client) UpdateProjectSettings(ctx context.Context, orgID, projectID string, body map[string]any) (ProjectDetail, error) {
	var out projectEnvelope
	err := c.Call(ctx, "updateProjectSettings", []string{orgID, projectID}, nil, "", body, &out)
	return out.Project, err
}

// DeleteProject calls deleteProject.
func (c *Client) DeleteProject(ctx context.Context, orgID, projectID string) error {
	return c.Call(ctx, "deleteProject", []string{orgID, projectID}, nil, "", nil, nil)
}

// ListAutomationDetails calls listAutomations for one page.
func (c *Client) ListAutomationDetails(ctx context.Context, orgID, cursor string, limit int) (AutomationPage, error) {
	var out AutomationPage
	err := c.Call(ctx, "listAutomations", []string{orgID}, pageQuery(cursor, limit), "", nil, &out)
	return out, err
}

type automationEnvelope struct {
	Automation AutomationDetail `json:"automation"`
}

// CreateAutomationDetail calls createAutomation.
func (c *Client) CreateAutomationDetail(ctx context.Context, orgID string, body map[string]any) (AutomationDetail, error) {
	var out automationEnvelope
	err := c.Call(ctx, "createAutomation", []string{orgID}, nil, "", body, &out)
	return out.Automation, err
}

// UpdateAutomationDetail calls updateAutomation.
func (c *Client) UpdateAutomationDetail(ctx context.Context, orgID, automationID string, body map[string]any) (AutomationDetail, error) {
	var out automationEnvelope
	err := c.Call(ctx, "updateAutomation", []string{orgID, automationID}, nil, "", body, &out)
	return out.Automation, err
}

// DeleteAutomationDetail calls deleteAutomation.
func (c *Client) DeleteAutomationDetail(ctx context.Context, orgID, automationID string) error {
	return c.Call(ctx, "deleteAutomation", []string{orgID, automationID}, nil, "", nil, nil)
}

// UserAgentModels calls listUserAgentModels.
func (c *Client) UserAgentModels(ctx context.Context, orgID, harness string) ([]ChatModel, error) {
	var out struct {
		Models []ChatModel `json:"models"`
	}
	err := c.Call(ctx, "listUserAgentModels", []string{orgID, harness}, nil, "", nil, &out)
	return out.Models, err
}

// EstimateRun calls estimateRun.
func (c *Client) EstimateRun(ctx context.Context, orgID string, in RunEstimateInput) (RunEstimate, error) {
	var out RunEstimate
	err := c.Call(ctx, "estimateRun", []string{orgID}, nil, "", in, &out)
	return out, err
}

type runEnvelope struct {
	Run Run `json:"run"`
}

// CreateRun calls createRun.
func (c *Client) CreateRun(ctx context.Context, orgID, idempotencyKey string, in CreateRunInput) (Run, error) {
	var out runEnvelope
	err := c.Call(ctx, "createRun", []string{orgID}, nil, idempotencyKey, in, &out)
	return out.Run, err
}

// ListRuns calls listRuns for one page.
func (c *Client) ListRuns(ctx context.Context, orgID, projectID, cursor string, limit int) (RunPage, error) {
	q := pageQuery(cursor, limit)
	if projectID != "" {
		q.Set("projectId", projectID)
	}
	var out RunPage
	err := c.Call(ctx, "listRuns", []string{orgID}, q, "", nil, &out)
	return out, err
}

// GetRun calls getRun.
func (c *Client) GetRun(ctx context.Context, orgID, runID string) (Run, error) {
	var out runEnvelope
	err := c.Call(ctx, "getRun", []string{orgID, runID}, nil, "", nil, &out)
	return out.Run, err
}

// ResumeRun calls resumeRun; budgetMinutes 0 keeps the run's budget.
func (c *Client) ResumeRun(ctx context.Context, orgID, runID, idempotencyKey string, budgetMinutes int) (Run, error) {
	var body any
	if budgetMinutes > 0 {
		body = map[string]int{"budgetMinutes": budgetMinutes}
	}
	var out runEnvelope
	err := c.Call(ctx, "resumeRun", []string{orgID, runID}, nil, idempotencyKey, body, &out)
	return out.Run, err
}

// CancelRun calls cancelRun.
func (c *Client) CancelRun(ctx context.Context, orgID, runID, idempotencyKey string) (Run, error) {
	var out runEnvelope
	err := c.Call(ctx, "cancelRun", []string{orgID, runID}, nil, idempotencyKey, nil, &out)
	return out.Run, err
}

// OrgAccess is what the caller may do in an organization, from
// getCurrentAccount: the offering's features, the caller's role there and how
// the request authenticated (workos, cli_token or service_key; "" from an
// older control plane).
type OrgAccess struct {
	Features []string
	Role     string
	AuthKind string
}

// OrgAccess reads the caller's access to one organization.
func (c *Client) OrgAccess(ctx context.Context, orgID string) (OrgAccess, error) {
	var out struct {
		AuthKind      string `json:"authKind"`
		Organizations []struct {
			ID       string `json:"id"`
			Role     string `json:"role"`
			Offering *struct {
				Features []string `json:"features"`
			} `json:"offering"`
		} `json:"organizations"`
	}
	if err := c.Call(ctx, "getCurrentAccount", nil, nil, "", nil, &out); err != nil {
		return OrgAccess{}, err
	}
	access := OrgAccess{AuthKind: out.AuthKind}
	for _, org := range out.Organizations {
		if org.ID == orgID {
			access.Role = org.Role
			if org.Offering != nil {
				access.Features = org.Offering.Features
			}
		}
	}
	return access, nil
}

// RunUsageRow is one run's metered minutes (listRunUsage).
type RunUsageRow struct {
	RunID     string `json:"runId"`
	Recipe    string `json:"recipe"`
	ProjectID string `json:"projectId"`
	Minutes   int    `json:"minutes"`
	Sessions  int    `json:"sessions"`
	CreatedBy string `json:"createdBy"`
}

// ListRunUsage calls listRunUsage for runs created in [from, to).
func (c *Client) ListRunUsage(ctx context.Context, orgID string, from, to time.Time) ([]RunUsageRow, error) {
	q := url.Values{}
	q.Set("from", from.UTC().Format(time.RFC3339))
	q.Set("to", to.UTC().Format(time.RFC3339))
	var out struct {
		Items []RunUsageRow `json:"items"`
	}
	err := c.Call(ctx, "listRunUsage", []string{orgID}, q, "", nil, &out)
	return out.Items, err
}
