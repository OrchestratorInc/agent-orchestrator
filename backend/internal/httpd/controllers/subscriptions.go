package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

// SubscriptionService is the controller-facing subscription contract.
type SubscriptionService interface {
	Create(ctx context.Context, in external.CreateSubscriptionInput) (external.CreateResult, error)
	List(ctx context.Context, sessionID domain.SessionID, all bool) ([]domain.OrchestratorSubscription, error)
	ListProject(ctx context.Context, projectID domain.ProjectID, all bool) ([]domain.OrchestratorSubscription, error)
	Cancel(ctx context.Context, sessionID domain.SessionID, id string) (domain.OrchestratorSubscription, error)
	Connectors(ctx context.Context) []external.ConnectorInfo
}

// SubscriptionsController owns the /subscriptions routes of orchestrator sessions and projects.
type SubscriptionsController struct{ Svc SubscriptionService }

// Register mounts subscription routes on r.
func (c *SubscriptionsController) Register(r chi.Router) {
	r.Get("/sessions/{sessionId}/subscriptions", c.list)
	r.Post("/sessions/{sessionId}/subscriptions", c.create)
	r.Post("/sessions/{sessionId}/subscriptions/{subscriptionId}/cancel", c.cancel)
	r.Get("/projects/{id}/subscriptions", c.listProject)
	r.Get("/subscriptions/connectors", c.connectors)
}

func (c *SubscriptionsController) connectors(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/subscriptions/connectors")
		return
	}
	infos := c.Svc.Connectors(r.Context())
	out := ListSubscriptionConnectorsResponse{Connectors: make([]SubscriptionConnectorResponse, len(infos))}
	for i, info := range infos {
		conn := SubscriptionConnectorResponse{
			Name: info.Name, DisplayName: info.DisplayName, SubjectFormat: info.SubjectFormat, QueryHelp: info.QueryHelp,
			Available: info.Available, Problem: info.Problem,
			Kinds: make([]SubscriptionConnectorKindResponse, len(info.Kinds)), Actions: make([]SubscriptionConnectorActionResponse, len(info.Actions)),
		}
		for j, k := range info.Kinds {
			conn.Kinds[j] = SubscriptionConnectorKindResponse{Name: k.Name, Description: k.Description, AboutUser: k.AboutUser, Wake: k.Wake}
		}
		for j, a := range info.Actions {
			conn.Actions[j] = SubscriptionConnectorActionResponse{Name: a.Name, Description: a.Description, Risk: string(a.Risk)}
		}
		out.Connectors[i] = conn
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SubscriptionsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/subscriptions")
		return
	}
	subs, err := c.Svc.List(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), r.URL.Query().Get("all") == "true")
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SUBSCRIPTION_LIST_FAILED", "Unable to list subscriptions")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, listSubscriptionsResponse(subs))
}

func (c *SubscriptionsController) listProject(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/projects/{id}/subscriptions")
		return
	}
	subs, err := c.Svc.ListProject(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), r.URL.Query().Get("all") == "true")
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SUBSCRIPTION_LIST_FAILED", "Unable to list subscriptions")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, listSubscriptionsResponse(subs))
}

func (c *SubscriptionsController) create(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/subscriptions")
		return
	}
	var req CreateSubscriptionRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if req.IntervalSeconds < 0 || req.IntervalSeconds > int64(24*time.Hour/time.Second) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_SUBSCRIPTION", "The interval must be from 1 second to 24 hours", nil)
		return
	}
	res, err := c.Svc.Create(r.Context(), external.CreateSubscriptionInput{
		SessionID: domain.SessionID(chi.URLParam(r, "sessionId")), Connector: strings.TrimSpace(req.Connector),
		Query: req.Query, Changes: req.Changes, Interval: time.Duration(req.IntervalSeconds) * time.Second,
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SUBSCRIPTION_CREATE_FAILED", "Unable to subscribe")
		return
	}
	out := CreateSubscriptionResponse{SubscriptionResponse: subscriptionResponse(res.Subscription), Existing: res.Existing, Items: make([]SubscriptionItemResponse, len(res.Items))}
	out.ItemCount = len(res.Items)
	for i, item := range res.Items {
		_, ref, _ := domain.SplitExternalSubject(item.Subject)
		out.Items[i] = SubscriptionItemResponse{Subject: item.Subject, Ref: ref, Title: item.Title, URL: item.URL}
	}
	status := http.StatusCreated
	if res.Existing {
		status = http.StatusOK
	}
	envelope.WriteJSON(w, status, out)
}

func (c *SubscriptionsController) cancel(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/subscriptions/{subscriptionId}/cancel")
		return
	}
	sub, err := c.Svc.Cancel(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "subscriptionId"))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SUBSCRIPTION_CANCEL_FAILED", "Unable to cancel the subscription")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, subscriptionResponse(sub))
}

func listSubscriptionsResponse(subs []domain.OrchestratorSubscription) ListSubscriptionsResponse {
	out := ListSubscriptionsResponse{Subscriptions: make([]SubscriptionResponse, len(subs))}
	for i, s := range subs {
		out.Subscriptions[i] = subscriptionResponse(s)
	}
	return out
}

func subscriptionResponse(s domain.OrchestratorSubscription) SubscriptionResponse {
	changes := s.Changes
	if changes == nil {
		changes = []string{}
	}
	return SubscriptionResponse{
		ID: s.ID, Connector: s.Connector, TargetKind: string(s.TargetKind), Target: s.Target,
		Changes: changes, PollIntervalSeconds: int64(s.PollInterval / time.Second), Status: string(s.Status), ItemCount: s.ItemCount,
		LastPolledAt: timePtr(s.LastPolledAt), LastError: s.LastError, CreatedBy: string(s.CreatedBy),
		CreatedBySessionID: string(s.CreatedBySessionID), ObjectiveID: s.ObjectiveID, CreatedAt: s.CreatedAt, ClosedAt: timePtr(s.ClosedAt),
	}
}
