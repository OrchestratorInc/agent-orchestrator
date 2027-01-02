package controllers

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/devices"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// StorageDeleteBudget is how long deleting one item may take: a session's
// packages can be hundreds of thousands of files.
const StorageDeleteBudget = 10 * time.Minute

// StorageService says what devices and sessions take on disk.
type StorageService interface {
	Storage(ctx context.Context) devices.Storage
	DeleteStorage(ctx context.Context, kind devices.StorageKind, id string) error
}

// StorageController serves Settings › Storage, to this computer only.
type StorageController struct {
	Svc StorageService
}

// Register adds the storage routes.
func (c *StorageController) Register(r chi.Router) {
	r.Get("/storage", c.get)
	r.Post("/storage/delete", c.deleteItem)
}

func (c *StorageController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/storage")
		return
	}
	storage := c.Svc.Storage(r.Context())
	out := StorageResponse{FreeBytes: storage.FreeBytes, TotalBytes: storage.TotalBytes, Measuring: storage.Measuring, Items: []StorageItem{}, Errors: map[string]string{}}
	for kind, why := range storage.Errors {
		out.Errors[string(kind)] = why
	}
	for _, item := range storage.Items {
		view := StorageItem{
			Kind: string(item.Kind), ID: item.ID, Name: item.Name, Detail: item.Detail, State: string(item.State),
			SessionID: string(item.Session), SessionTitle: item.SessionTitle, Ended: item.Ended, DeletesAt: item.DeletesAt,
		}
		if item.Bytes >= 0 {
			view.Bytes = &item.Bytes
		}
		if !item.UsedAt.IsZero() {
			view.UsedAt = &item.UsedAt
		}
		out.Items = append(out.Items, view)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *StorageController) deleteItem(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/storage/delete")
		return
	}
	var req StorageDeleteRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	kinds := []devices.StorageKind{devices.StorageSimulator, devices.StorageEmulator, devices.StorageSession, devices.StorageBuild}
	if !slices.Contains(kinds, devices.StorageKind(req.Kind)) || strings.TrimSpace(req.ID) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "STORAGE_ITEM_INVALID", "kind must be simulator, emulator, session or build, and id must be set", nil)
		return
	}
	// Once started it finishes, even if the window that asked is closed.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), StorageDeleteBudget)
	defer cancel()
	if err := c.Svc.DeleteStorage(ctx, devices.StorageKind(req.Kind), req.ID); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
