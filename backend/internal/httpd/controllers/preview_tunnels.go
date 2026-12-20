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
	endpoint  previewEndpoint
	revision  int64
	createdAt time.Time
	managed   previewserver.TargetKind
	startedAt time.Time
}

type previewEndpoint struct {
	host string
	port int
}

func loopbackPreview(raw string) previewEndpoint {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return previewEndpoint{}
	}
	host := strings.ToLower(u.Hostname())
	switch host {
	case "localhost", "127.0.0.1", "::1":
	default:
		return previewEndpoint{}
	}
	port := 80
	if u.Scheme == "https" {
		port = 443
	}
	if u.Port() != "" {
		port, err = strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return previewEndpoint{}
		}
	}
	return previewEndpoint{host: host, port: port}
}

func (p *PreviewTunnels) register(ctx context.Context, sess domain.Session, requested string, run previewserver.Status) {
	if p == nil || sess.IsTerminated || requestscope.IsLAN(ctx) {
		return
	}
	caller := access.CallerFrom(ctx)
	if caller.Kind != access.CallerUser && !(caller.Kind == access.CallerSession && caller.ID == string(sess.ID)) {
		return
	}
	slot := previewSlot{id: sess.ID, api: run.TargetKind == previewserver.TargetAPI}
	target := loopbackPreview(requested)
	if target.port == 0 || (!slot.api && requested != sess.Metadata.PreviewURL) {
		return
	}
	reg := previewRegistration{
		endpoint: target, revision: sess.Metadata.PreviewRevision, createdAt: sess.CreatedAt,
		managed: run.TargetKind, startedAt: run.StartedAt,
	}
	for {
		value, loaded := p.registrations.LoadOrStore(slot, reg)
		if !loaded {
			return
		}
		old, ok := value.(previewRegistration)
		if !ok || old.createdAt.After(reg.createdAt) {
			return
		}
		if old.createdAt.Equal(reg.createdAt) {
			if (slot.api && old.startedAt.After(reg.startedAt)) || (!slot.api && old.revision > reg.revision) {
				return
			}
		}
		if p.registrations.CompareAndSwap(slot, old, reg) {
			return
		}
	}
}

func (p *PreviewTunnels) selectedPort(rec domain.SessionRecord) int {
	value, _ := p.registrations.Load(previewSlot{id: rec.ID})
	reg, ok := value.(previewRegistration)
	if !ok || reg.managed != "" || !reg.current(rec, p.Managed) {
		return 0
	}
	return reg.endpoint.port
}

// Host checks the session and preview state before returning an eligible loopback host.
func (p *PreviewTunnels) Host(ctx context.Context, port int) string {
	if p == nil || p.Sessions == nil {
		return ""
	}
	var host string
	p.registrations.Range(func(key, value any) bool {
		reg, ok := value.(previewRegistration)
		if !ok || reg.endpoint.port != port {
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
		if !reg.current(rec, p.Managed) {
			p.registrations.CompareAndDelete(key, reg)
			return true
		}
		host = reg.endpoint.host
		return false
	})
	return host
}

func (reg previewRegistration) current(rec domain.SessionRecord, managed ManagedPreviewServer) bool {
	if rec.IsTerminated || !rec.CreatedAt.Equal(reg.createdAt) {
		return false
	}
	if reg.managed != previewserver.TargetAPI &&
		(rec.Metadata.PreviewRevision != reg.revision || loopbackPreview(rec.Metadata.PreviewURL) != reg.endpoint) {
		return false
	}
	if reg.managed == "" {
		return true
	}
	if managed == nil {
		return false
	}
	status := managed.Status(rec.ID)
	return status.State == previewserver.StateReady && status.TargetKind == reg.managed && status.StartedAt.Equal(reg.startedAt) &&
		status.Port == reg.endpoint.port && loopbackPreview(status.URL) == reg.endpoint &&
		(reg.managed == previewserver.TargetAPI || status.URL == rec.Metadata.PreviewURL)
}
