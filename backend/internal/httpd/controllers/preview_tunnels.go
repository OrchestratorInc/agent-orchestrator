package controllers

import (
	"context"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
)

// PreviewTunnels tracks explicit host selections for this daemon's lifetime.
type PreviewTunnels struct {
	Sessions      SessionService
	Managed       ManagedPreviewServer
	registrations sync.Map
}

type previewSlot struct {
	id  domain.SessionID
	api bool
}

type previewRegistration struct {
	port      int
	revision  int64
	createdAt time.Time
	managed   previewserver.TargetKind
}

func previewPort(raw string) int {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return 0
	}
	switch strings.ToLower(u.Hostname()) {
	case "localhost", "127.0.0.1", "::1":
	default:
		return 0
	}
	if u.Port() == "" {
		if u.Scheme == "https" {
			return 443
		}
		return 80
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port < 1 || port > 65535 {
		return 0
	}
	return port
}

func (p *PreviewTunnels) register(ctx context.Context, sess domain.Session, requested string, managed previewserver.TargetKind) {
	if p == nil || sess.IsTerminated || requestscope.IsLAN(ctx) || access.CallerFrom(ctx).Kind == access.CallerToken {
		return
	}
	slot := previewSlot{id: sess.ID, api: managed == previewserver.TargetAPI}
	port := previewPort(requested)
	if port == 0 || (!slot.api && requested != sess.Metadata.PreviewURL) {
		return
	}
	p.registrations.Store(slot, previewRegistration{
		port: port, revision: sess.Metadata.PreviewRevision, createdAt: sess.CreatedAt, managed: managed,
	})
}

// Allows checks the current session and preview state before each new tunnel.
func (p *PreviewTunnels) Allows(ctx context.Context, port int) bool {
	if p == nil || p.Sessions == nil {
		return false
	}
	allowed := false
	p.registrations.Range(func(key, value any) bool {
		reg, ok := value.(previewRegistration)
		if !ok || reg.port != port {
			return true
		}
		slot, ok := key.(previewSlot)
		if !ok {
			return true
		}
		rec, err := p.Sessions.GetRecord(ctx, slot.id)
		if err != nil {
			return true
		}
		allowed = reg.current(rec, p.Managed)
		if !allowed {
			p.registrations.CompareAndDelete(key, reg)
		}
		return !allowed
	})
	return allowed
}

func (reg previewRegistration) current(rec domain.SessionRecord, managed ManagedPreviewServer) bool {
	if rec.IsTerminated || !rec.CreatedAt.Equal(reg.createdAt) {
		return false
	}
	if reg.managed != previewserver.TargetAPI &&
		(rec.Metadata.PreviewRevision != reg.revision || previewPort(rec.Metadata.PreviewURL) != reg.port) {
		return false
	}
	if reg.managed == "" {
		return true
	}
	if managed == nil {
		return false
	}
	status := managed.Status(rec.ID)
	return status.State == previewserver.StateReady && status.TargetKind == reg.managed &&
		status.Port == reg.port && previewPort(status.URL) == reg.port &&
		(reg.managed == previewserver.TargetAPI || status.URL == rec.Metadata.PreviewURL)
}
