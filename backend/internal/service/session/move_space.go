package session

import (
	"cmp"
	"context"
	"fmt"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/diskspace"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// moveRecordBytes is the room AO's own database needs to record a move.
const moveRecordBytes = 1 << 20

// moveCaptureError explains a capture that failed for lack of disk space with how much it needs.
func (s *Service) moveCaptureError(ctx context.Context, opts sessionmove.CaptureOptions, err error) error {
	if !sessionmove.NoSpace(err) {
		return s.moveAPIError(ctx, err)
	}
	s.moveLog().WarnContext(ctx, "move: no disk space to capture the worktree", "err", err)
	needs := s.moveSpaceNeeds(ctx, opts)
	if refusal := refuseSpace(needs); refusal != nil {
		return refusal
	}
	if len(needs) == 0 {
		return apierr.Conflict("MOVE_NO_SPACE", "This disk is too full to move the session. Free up space, then try again.", nil)
	}
	// The volume reports room it does not give out, as APFS does when it is nearly full.
	most := slices.MaxFunc(needs, func(a, b volumeNeed) int { return cmp.Compare(a.need, b.need) })
	return apierr.Conflict("MOVE_NO_SPACE",
		fmt.Sprintf("This disk is too full to move the session. Free up at least %s, then try again.", megabytes(most.need, true)),
		map[string]any{"neededBytes": most.need, "freeBytes": most.free})
}

// movePushError explains a push that failed the same way. Only this computer's disk counts: origin can be full too.
func (s *Service) movePushError(ctx context.Context, opts sessionmove.CaptureOptions, err error) error {
	if sessionmove.NoSpace(err) {
		if refusal := s.moveSpaceRefusal(ctx, opts); refusal != nil {
			return refusal
		}
	}
	return s.moveAPIError(ctx, err)
}

// moveSpaceRefusal names the first volume without room for the move, or nil when each has it.
func (s *Service) moveSpaceRefusal(ctx context.Context, opts sessionmove.CaptureOptions) error {
	return refuseSpace(s.moveSpaceNeeds(ctx, opts))
}

type volumeNeed struct{ free, need uint64 }

// moveSpaceNeeds lists what the move needs on each volume it writes to. Files git already has, from a move that failed
// after storing them, are looked for only when there would be no room for them.
func (s *Service) moveSpaceNeeds(ctx context.Context, opts sessionmove.CaptureOptions) []volumeNeed {
	needs := s.volumeNeeds(ctx, opts)
	if refuseSpace(needs) == nil {
		return needs
	}
	stored, err := sessionmove.StoredPaths(ctx, opts)
	if err != nil || len(stored) == 0 {
		return needs
	}
	opts.Exclude = slices.Concat(opts.Exclude, stored)
	return s.volumeNeeds(ctx, opts)
}

func (s *Service) volumeNeeds(ctx context.Context, opts sessionmove.CaptureOptions) []volumeNeed {
	need, err := sessionmove.CaptureSpace(ctx, opts)
	if err != nil {
		return nil
	}
	read, reclaimable := s.readVolume, s.reclaimable
	if read == nil {
		read = diskspace.Read
	}
	if reclaimable == nil {
		reclaimable = diskspace.Reclaimable
	}
	var out []volumeNeed
	var volumes []diskspace.Volume
	var paths []string
	at := map[string]int{}
	for _, use := range []struct {
		path  string
		bytes uint64
	}{{need.Repo, need.RepoBytes}, {need.Temp, need.TempBytes}, {s.dataDir, moveRecordBytes}} {
		v, err := read(use.path)
		if err != nil {
			continue
		}
		i, seen := at[v.ID]
		if !seen {
			i = len(out)
			at[v.ID], out = i, append(out, volumeNeed{free: v.Free})
			volumes, paths = append(volumes, v), append(paths, use.path)
		}
		out[i].need += use.bytes
	}
	for i, v := range volumes {
		if v.Free < out[i].need {
			out[i].free = reclaimable(paths[i], v).Free
		}
	}
	return out
}

func refuseSpace(needs []volumeNeed) error {
	for _, v := range needs {
		if v.free < v.need {
			return apierr.Conflict("MOVE_NO_SPACE",
				fmt.Sprintf("Moving this session needs %s of free disk space and %s is left. Free up space, then try again.", megabytes(v.need, true), megabytes(v.free, false)),
				map[string]any{"neededBytes": v.need, "freeBytes": v.free})
		}
	}
	return nil
}

// megabytes rounds a need up and what is left down, so the two never read as equal.
func megabytes(n uint64, up bool) string {
	const mb = 1_000_000
	if up {
		n += mb - 1
	}
	return fmt.Sprintf("%d MB", n/mb)
}
