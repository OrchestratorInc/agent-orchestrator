package httpd

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/go-chi/chi/v5/middleware"
)

// routineRequestMaxDuration bounds what counts as a routine read: a slow one is
// worth a line at info even when it succeeded.
const routineRequestMaxDuration = 500 * time.Millisecond

// LevelTrace is below debug: the daemon logs it only with AO_LOG_LEVEL=trace.
const LevelTrace = slog.LevelDebug - 4

// routineRequest reports a fast, successful read: logged at trace. Writes,
// errors and slow requests stay at info.
func routineRequest(method string, status int, took time.Duration) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
	default:
		return false
	}
	return status < http.StatusBadRequest && took < routineRequestMaxDuration
}

func requestLogger(log *slog.Logger, _ ports.EventSink) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
			next.ServeHTTP(ww, r)
			if ww.Status() >= 500 {
				log.Error("local HTTP request failed", "status", ww.Status())
			}
		})
	}
}
