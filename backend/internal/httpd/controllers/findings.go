package controllers

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

// FindingService is the controller-facing findings inbox with its scans.
type FindingService interface {
	Add(ctx context.Context, projectID domain.ProjectID, req orchestratorfindings.AddRequest) (orchestratorfindings.Finding, error)
	List(ctx context.Context, projectID domain.ProjectID, status string) (orchestratorfindings.List, error)
	Get(ctx context.Context, projectID domain.ProjectID, id string) (orchestratorfindings.Finding, error)
	Accept(ctx context.Context, projectID domain.ProjectID, id string, req orchestratorfindings.AcceptRequest) (orchestratorfindings.Finding, error)
	Dismiss(ctx context.Context, projectID domain.ProjectID, id, reason string) (orchestratorfindings.Dismissal, error)
	Done(ctx context.Context, projectID domain.ProjectID, id, reason string) (orchestratorfindings.Finding, error)
	Kinds(ctx context.Context, projectID domain.ProjectID) (orchestratorfindings.KindList, error)
	SetKind(ctx context.Context, projectID domain.ProjectID, kind string, mode orchestratorfindings.Mode) (orchestratorfindings.KindStatus, error)
	Scan(ctx context.Context, projectID domain.ProjectID, name string, record bool) (orchestratorfindings.ScanReport, error)
}

// FindingsController owns a project's /findings, /finding-kinds and /scans routes.
type FindingsController struct{ Svc FindingService }

// FindingIDParam is the {findingId} path parameter.
type FindingIDParam struct {
	FindingID string `path:"findingId" description:"Finding identifier."`
}

// FindingKindParam is the {kind} path parameter.
type FindingKindParam struct {
	Kind string `path:"kind" description:"Kind of finding, such as pr.conflict."`
}

// ScanNameParam is the {scan} path parameter.
type ScanNameParam struct {
	Scan string `path:"scan" description:"Name of the scan, such as prs."`
}

// ListFindingsQuery chooses which findings are listed.
type ListFindingsQuery struct {
	Status string `query:"status,omitempty" description:"open (default), held, accepted, dismissed, done or all."`
}

// Register mounts the findings routes on r.
func (c *FindingsController) Register(r chi.Router) {
	r.Get("/projects/{id}/findings", handleFindings(c, func(r *http.Request, _ struct{}) (orchestratorfindings.List, error) {
		return c.Svc.List(r.Context(), projectID(r), r.URL.Query().Get("status"))
	}))
	r.Post("/projects/{id}/findings", handleFindings(c, func(r *http.Request, req orchestratorfindings.AddRequest) (orchestratorfindings.Finding, error) {
		return c.Svc.Add(r.Context(), projectID(r), req)
	}))
	r.Get("/projects/{id}/findings/{findingId}", handleFindings(c, func(r *http.Request, _ struct{}) (orchestratorfindings.Finding, error) {
		return c.Svc.Get(r.Context(), projectID(r), chi.URLParam(r, "findingId"))
	}))
	r.Post("/projects/{id}/findings/{findingId}/accept", handleFindings(c, func(r *http.Request, req orchestratorfindings.AcceptRequest) (orchestratorfindings.Finding, error) {
		return c.Svc.Accept(r.Context(), projectID(r), chi.URLParam(r, "findingId"), req)
	}))
	r.Post("/projects/{id}/findings/{findingId}/dismiss", handleFindings(c, func(r *http.Request, req orchestratorfindings.CloseRequest) (orchestratorfindings.Dismissal, error) {
		return c.Svc.Dismiss(r.Context(), projectID(r), chi.URLParam(r, "findingId"), req.Reason)
	}))
	r.Post("/projects/{id}/findings/{findingId}/done", handleFindings(c, func(r *http.Request, req orchestratorfindings.CloseRequest) (orchestratorfindings.Finding, error) {
		return c.Svc.Done(r.Context(), projectID(r), chi.URLParam(r, "findingId"), req.Reason)
	}))
	r.Get("/projects/{id}/finding-kinds", handleFindings(c, func(r *http.Request, _ struct{}) (orchestratorfindings.KindList, error) {
		return c.Svc.Kinds(r.Context(), projectID(r))
	}))
	r.Post("/projects/{id}/finding-kinds/{kind}", handleFindings(c, func(r *http.Request, req orchestratorfindings.KindRequest) (orchestratorfindings.KindStatus, error) {
		return c.Svc.SetKind(r.Context(), projectID(r), chi.URLParam(r, "kind"), req.Mode)
	}))
	r.Post("/projects/{id}/scans/{scan}", handleFindings(c, func(r *http.Request, req orchestratorfindings.ScanRequest) (orchestratorfindings.ScanReport, error) {
		return c.Svc.Scan(r.Context(), projectID(r), chi.URLParam(r, "scan"), req.Record)
	}))
}

// handleFindings reads the JSON body of a POST into Req, runs do and writes what it returns.
func handleFindings[Req, Resp any](c *FindingsController, do func(*http.Request, Req) (Resp, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.Svc == nil {
			apispec.NotImplemented(w, r, r.Method, chi.RouteContext(r.Context()).RoutePattern())
			return
		}
		var req Req
		if r.Method == http.MethodPost {
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			if err := dec.Decode(&req); err != nil {
				envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
				return
			}
		}
		resp, err := do(r, req)
		if err != nil {
			envelope.WriteErrorWithCode(w, r, err, "FINDINGS_FAILED", "Unable to read or change the findings")
			return
		}
		envelope.WriteJSON(w, http.StatusOK, resp)
	}
}
