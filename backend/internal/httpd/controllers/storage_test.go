package controllers_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/devices"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

type fakeStorage struct {
	deleted []string
	live    bool
}

func (f *fakeStorage) Storage(context.Context) devices.Storage {
	at := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC)
	return devices.Storage{
		FreeBytes: 48, TotalBytes: 460, Measuring: true,
		Items: []devices.StorageItem{
			{Kind: devices.StorageSimulator, ID: "U-1", Name: "iPhone 17 Pro", Detail: "iOS 27.1", Bytes: 0, State: devices.StorageFree, Session: "s-1", SessionTitle: "Fix login", DeletesAt: &at},
			{Kind: devices.StorageSession, ID: "s-2", Name: "Add search", Bytes: -1, State: devices.StorageInUse},
		},
		Errors: map[devices.StorageKind]string{devices.StorageEmulator: "no process list"},
	}
}

func (f *fakeStorage) DeleteStorage(ctx context.Context, kind devices.StorageKind, id string) error {
	if id == "busy" {
		return apierr.Conflict("STORAGE_ITEM_IN_USE", "In use by session s-1.", nil)
	}
	time.Sleep(20 * time.Millisecond)
	f.live = ctx.Err() == nil
	f.deleted = append(f.deleted, string(kind)+":"+id)
	return nil
}

func TestStorageRoutes(t *testing.T) {
	svc := &fakeStorage{}
	router := httpd.NewRouterWithControl(config.Config{RequestTimeout: 5 * time.Millisecond}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, httpd.APIDeps{Storage: svc}, httpd.ControlDeps{})
	do := func(ctx context.Context, method, path, body string) (int, string) {
		req := httptest.NewRequest(method, path, strings.NewReader(body)).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		return res.Code, res.Body.String()
	}
	code, body := do(context.Background(), http.MethodGet, "/api/v1/storage", "")
	var got struct {
		FreeBytes int64             `json:"freeBytes"`
		Measuring bool              `json:"measuring"`
		Items     []map[string]any  `json:"items"`
		Errors    map[string]string `json:"errors"`
	}
	if code != http.StatusOK || json.Unmarshal([]byte(body), &got) != nil || got.FreeBytes != 48 || !got.Measuring || len(got.Items) != 2 || got.Errors["emulator"] == "" {
		t.Fatalf("list = %d %s", code, body)
	}
	if got.Items[0]["bytes"] != float64(0) || got.Items[0]["deletesAt"] != "2026-12-26T09:00:00Z" || got.Items[0]["usedAt"] != nil {
		t.Errorf("device = %v", got.Items[0])
	}
	if _, has := got.Items[1]["bytes"]; has || got.Items[1]["state"] != "in_use" {
		t.Errorf("a session not measured yet = %v", got.Items[1])
	}
	for body, want := range map[string]int{
		`{"kind":"phone","id":"x"}`:       http.StatusBadRequest,
		`{"kind":"simulator","id":" "}`:   http.StatusBadRequest,
		`{"kind":"session","id":"busy"}`:  http.StatusConflict,
		`{"kind":"emulator","id":"Px_9"}`: http.StatusNoContent,
		`{"kind":"build","id":"b-1"}`:     http.StatusNoContent,
	} {
		if code, answer := do(context.Background(), http.MethodPost, "/api/v1/storage/delete", body); code != want {
			t.Errorf("delete %s = %d %s, want %d", body, code, answer, want)
		}
	}
	slices.Sort(svc.deleted)
	if !slices.Equal(svc.deleted, []string{"build:b-1", "emulator:Px_9"}) || !svc.live {
		t.Errorf("deleted %v, within its time: %v", svc.deleted, svc.live)
	}
	// The window closed: what was started still finishes.
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	do(gone, http.MethodPost, "/api/v1/storage/delete", `{"kind":"simulator","id":"U-1"}`)
	if len(svc.deleted) != 3 || !svc.live {
		t.Errorf("deleted %v, still going: %v", svc.deleted, svc.live)
	}
}
