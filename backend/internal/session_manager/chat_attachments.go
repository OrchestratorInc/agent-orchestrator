package sessionmanager

import (
	"context"
	"crypto/rand"
	"encoding/hex"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// StageAttachments durably stores files, projects them into a live session's
// worktree, and returns their worktree-relative paths.
//
// This is the spawn attachment path applied to a conversation that is already
// running: files land in the worktree and the caller names the paths in the
// message it sends, so the agent reads them off disk. It exists as its own step
// because a chat session attaches files repeatedly over its life, while spawn
// does it once for the opening brief.
//
// Names are randomized rather than sequential. Spawn can use attachment-1 /
// attachment-2 because it writes exactly once; a chat session writing the same
// name on its tenth message would overwrite the file it sent on its first,
// silently changing what an earlier message in the visible timeline points at.
func (m *Manager) StageAttachments(
	ctx context.Context,
	id domain.SessionID,
	attachments []ports.SpawnAttachment,
) ([]string, error) {
	return m.stageAttachments(ctx, id, attachments, false)
}

// stageAttachments writes attachments and, for a draft, leases each file to
// it right after the file is written: the caller cannot name a path before
// this returns, so no message can reference a draft file before its lease
// exists. A file staged without a lease is never reclaimed before its session.
func (m *Manager) stageAttachments(
	ctx context.Context,
	id domain.SessionID,
	attachments []ports.SpawnAttachment,
	draft bool,
) (_ []string, resultErr error) {
	if len(attachments) == 0 {
		return nil, nil
	}

	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return nil, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return nil, ports.ErrSessionNotFound
	}
	// A session that is still starting has no worktree yet, but it is on screen
	// and typeable, so a file attached to the next message has to go somewhere.
	// The canonical copy is already the durable half of every attachment;
	// completeAsyncChatSpawn materializes it as soon as the worktree exists.
	provisioning := rec.ProvisionState.IsProvisioning()
	if rec.BorrowsWorkspace() {
		ws, err := m.sessionWorkspace(ctx, rec)
		if err != nil {
			return nil, err
		}
		rec.Metadata.WorkspacePath, rec.Metadata.WorkspaceRepoPath, rec.Metadata.Branch = ws.Path, ws.RepoPath, ws.Branch
	}
	if rec.Metadata.WorkspacePath == "" && !provisioning {
		return nil, errors.Errorf("session %s has no workspace", id)
	}
	if rec.Metadata.WorkspacePath != "" {
		filesnapshot.InvalidatePreparedClean(rec.Metadata.WorkspacePath)
		// Establish the git guard before any attachment becomes visible to git.
		ws, err := m.workspaceFor(ctx, rec)
		if err != nil {
			return nil, err
		}
		if err := m.workspace.AddExclude(ctx, ws, "/"+attachmentsDir+"/"); err != nil {
			return nil, errors.Errorf("exclude attachments: %w", err)
		}
	}

	refs := make([]string, 0, len(attachments))
	if attachments[0].Fingerprint != "" {
		defer func() {
			if resultErr != nil && len(refs) > 0 {
				_, _ = m.UpdateAttachmentLeases(context.WithoutCancel(ctx), id, refs, nil)
			}
		}()
	}
	for i, a := range attachments {
		ext := a.Ext
		if ext == "" {
			ext = ".bin"
		}
		var name string
		var reused bool
		for attempt := 0; attempt < 8; attempt++ {
			suffix, err := m.attachmentSuffix()
			if err != nil {
				return nil, errors.Errorf("name attachment %d: %w", i+1, err)
			}
			if a.Fingerprint != "" {
				suffix = a.Fingerprint
			}
			name = "attachment-" + suffix + ext
			if rec.Metadata.WorkspacePath == "" {
				err = m.attachments.PutCanonicalSource(ctx, id, name, attachmentSource(a))
			} else {
				err = m.attachments.PutSource(ctx, id, rec.Metadata.WorkspacePath, name, attachmentSource(a))
			}
			if err == nil {
				break
			}
			if a.Fingerprint != "" && errors.Is(err, attachmentstore.ErrExists) {
				// A crash can leave a released lease awaiting cleanup. Never
				// reuse its file: finish the deletion and stage the upload again.
				// Renewing a live lease leaves accepted files (no lease) alone.
				if leases, ok := m.chatAttachmentLeases(); ok {
					released, err := leases.RenewChatAttachmentLeases(ctx, id, []string{name}, m.clock())
					if err != nil {
						return nil, errors.Errorf("renew attachment %d: %w", i+1, err)
					}
					if len(released) > 0 {
						if attempt > 0 {
							// A completed tombstone can outlast a crash between
							// recreating the file and recording its new lease.
							if err := m.reviveDeliveryFile(ctx, leases, rec, name); err != nil {
								return nil, errors.Errorf("restore attachment %d: %w", i+1, err)
							}
							reused = true
							break
						}
						if err := m.reclaimChatAttachments(ctx, id); err != nil {
							return nil, errors.Errorf("reclaim attachment %d: %w", i+1, err)
						}
						continue
					}
				}
				if err := m.attachments.RestoreFile(ctx, id, rec.Metadata.WorkspacePath, name); err != nil {
					return nil, errors.Errorf("restore attachment %d: %w", i+1, err)
				}
				reused = true
				break
			}
			if !errors.Is(err, attachmentstore.ErrExists) {
				return nil, errors.Errorf("write attachment %d: %w", i+1, err)
			}
			name = ""
		}
		if name == "" {
			return nil, errors.Errorf("write attachment %d: could not allocate a unique name", i+1)
		}
		if !reused && (draft || a.Fingerprint != "") {
			if leases, ok := m.chatAttachmentLeases(); ok {
				lease := leases.LeaseChatAttachment
				if a.Fingerprint != "" {
					lease = leases.LeaseDeliveryAttachment
				}
				if err := lease(ctx, id, name, m.clock()); err != nil {
					// Unleased, the file would outlive the draft that dropped it.
					m.rollbackUnleasedAttachment(ctx, leases, id, rec.Metadata.WorkspacePath, name)
					return nil, errors.Errorf("lease attachment %d: %w", i+1, err)
				}
			}
		}
		refs = append(refs, attachmentsDir+"/"+name)
	}

	if rec.Metadata.WorkspacePath == "" {
		// Publication may have raced the canonical writes. If it did, project
		// these files now; otherwise the spawn's post-publication replay will.
		latest, ok, err := m.store.GetSession(ctx, id)
		if err != nil {
			return nil, errors.Errorf("get %s after staging: %w", id, err)
		}
		if !ok || latest.Metadata.WorkspacePath == "" {
			return refs, nil
		}
		rec = latest
		filesnapshot.InvalidatePreparedClean(rec.Metadata.WorkspacePath)
		ws, err := m.workspaceFor(ctx, rec)
		if err != nil {
			return nil, err
		}
		if err := m.workspace.AddExclude(ctx, ws, "/"+attachmentsDir+"/"); err != nil {
			return nil, errors.Errorf("exclude attachments: %w", err)
		}
		if _, err := m.attachments.MaterializeWorkspace(ctx, id, rec.Metadata.WorkspacePath, nil); err != nil {
			return nil, errors.Errorf("materialize staged attachments: %w", err)
		}
	}
	return refs, nil
}

// Keep cleanup from removing the canonical copy between checking it
// and resetting the tombstone. An active claim cannot be reset.
func (m *Manager) reviveDeliveryFile(ctx context.Context, leases chatAttachmentLeaseStore, rec domain.SessionRecord, name string) error {
	m.attachmentReclaimMu.Lock()
	defer m.attachmentReclaimMu.Unlock()
	if err := m.attachments.RestoreFile(ctx, rec.ID, rec.Metadata.WorkspacePath, name); err != nil {
		return err
	}
	return leases.ReviveDeliveryAttachment(ctx, rec.ID, name, m.clock())
}

// attachmentSource is where an attachment's bytes come from: inline data, or
// a file streamed in earlier.
func attachmentSource(a ports.SpawnAttachment) attachmentstore.Source {
	return attachmentstore.Source{Data: a.Data, Upload: a.Upload}
}

// randomSuffix is a collision-resistant name part used in user-visible paths.
func randomSuffix() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}
