package controllers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/dictation"
)

func TestDictationStatusHidesInstallFailureFromLAN(t *testing.T) {
	status := dictation.Status{Selected: "phonon-2.5", Error: `open C:\Users\someone\.ao\dictation: access denied`}
	for _, tc := range []struct {
		name string
		lan  bool
		want string
	}{
		{name: "loopback keeps the diagnostic", want: status.Error},
		{name: "lan drops the diagnostic", lan: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/dictation", nil)
			if tc.lan {
				req = req.WithContext(requestscope.WithLAN(req.Context()))
			}
			rec := httptest.NewRecorder()
			writeDictation(rec, req)(status, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", rec.Code)
			}
			var got dictation.Status
			if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
				t.Fatal(err)
			}
			if got.Error != tc.want {
				t.Fatalf("error = %q, want %q", got.Error, tc.want)
			}
			if got.Selected != status.Selected {
				t.Fatalf("selected = %q, want %q", got.Selected, status.Selected)
			}
		})
	}
}
