package usage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
)

const (
	defaultChunkBytes       = 8 << 20
	defaultRecordBytes      = 1 << 20
	defaultFinalizationWait = 2 * time.Second
)

type ingestorStore interface {
	GetUsageSourceForIngestion(context.Context, int64) (domain.UsageSourceContext, bool, error)
	ApplyUsageChunk(context.Context, int64, int64, time.Time, domain.SourceCursorState, []domain.ModelUsageEvent) error
	HasOpenUsageAttribution(context.Context, int64) (bool, error)
	MarkUsageSourceState(context.Context, int64, domain.UsageSourceState, string, *time.Time, time.Time) (bool, error)
	MarkUsageSourceFailure(context.Context, int64, int64, string, time.Time, time.Time) (bool, error)
	ReplaceUsageSource(context.Context, int64, string, domain.UsageSourceRecord, time.Time) (domain.UsageSourceRecord, error)
	CompleteUsageBindingIfSettled(context.Context, int64, time.Time) (bool, error)
	UpdateUsageBindingState(context.Context, int64, domain.UsageBindingState, string, time.Time) (bool, error)
}

// IngestorConfig controls bounded processing of one transcript source.
type IngestorConfig struct {
	ChunkBytes       int64
	RecordBytes      int
	FinalizationWait time.Duration
	Clock            func() time.Time
	Pricing          *pricing.Manager
	OnPricingError   func(error)
	SQLiteChunkRows  int
	ClaudeProjects   string
	// RequestAttributionRepair asks for a legacy repair pass. See
	// notifyLateRouteEvidence for the one window it closes.
	RequestAttributionRepair func()
}

// IngestResult tells the coordinator whether another immediate chunk, source
// inventory refresh, or delayed retry is required.
type IngestResult struct {
	More                bool
	Refresh             bool
	SyncWatch           bool
	Reconcile           bool
	ReconcilePath       string
	RetryAt             *time.Time
	ReplacementSourceID int64
}

type disposableIngestorStore interface {
	GetUsageDisposableSource(context.Context, int64) (domain.UsageDisposableSource, bool, error)
	ListUsageSourcesForBinding(context.Context, int64) ([]domain.UsageSourceRecord, error)
	MarkUsageDisposableSourceConflict(context.Context, int64, time.Time) error
	UpdateUsageDisposableSourceState(context.Context, int64, domain.UsageDisposableCleanupState, time.Time) error
	RestoreUsageSourceComplete(context.Context, int64, time.Time) error
}

// Ingestor incrementally processes registered transcript files when a usage
// read, a finalizing session, or a retry timer requests work.
type Ingestor struct {
	store            ingestorStore
	chunkBytes       int64
	recordBytes      int
	finalizationWait time.Duration
	sqliteChunkRows  int
	claudeProjects   string
	now              func() time.Time
	pricing          *pricing.Manager
	onPricingError   func(error)
	requestRepair       func()
	openTranscript      func(string) (*os.File, error)
	openClaim           func(string, string) (*claimedFile, error)
	afterRead           func()
	beforeCleanupRename func()
}

// NewIngestor constructs a bounded transcript ingestor.
func NewIngestor(store ingestorStore, cfg IngestorConfig) *Ingestor {
	if cfg.ChunkBytes <= 0 {
		cfg.ChunkBytes = defaultChunkBytes
	}
	if cfg.RecordBytes <= 0 {
		cfg.RecordBytes = defaultRecordBytes
	}
	if cfg.FinalizationWait <= 0 {
		cfg.FinalizationWait = defaultFinalizationWait
	}
	if cfg.SQLiteChunkRows <= 0 {
		cfg.SQLiteChunkRows = defaultSQLiteChunkRows
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.OnPricingError == nil {
		cfg.OnPricingError = func(error) {}
	}
	return &Ingestor{
		store:            store,
		chunkBytes:       cfg.ChunkBytes,
		recordBytes:      cfg.RecordBytes,
		finalizationWait: cfg.FinalizationWait,
		sqliteChunkRows:  cfg.SQLiteChunkRows,
		claudeProjects:   strings.TrimSpace(cfg.ClaudeProjects),
		now:              cfg.Clock,
		pricing:          cfg.Pricing,
		onPricingError:   cfg.OnPricingError,
		requestRepair:    cfg.RequestAttributionRepair,
		openTranscript:   os.Open,
		openClaim:        openClaimedFile,
	}
}

// Ingest processes one source from its durable cursor. It never loops on an
// incomplete trailing record; the next read after the provider finishes the
// record picks it up.
func (i *Ingestor) Ingest(ctx context.Context, sourceID int64) (IngestResult, error) {
	if err := ctx.Err(); err != nil {
		return IngestResult{}, err
	}
	now := i.now().UTC()
	source, ok, err := i.store.GetUsageSourceForIngestion(ctx, sourceID)
	if err != nil || !ok {
		return IngestResult{}, err
	}
	result := IngestResult{
		SyncWatch: source.Source.State == domain.UsageSourceError &&
			source.Source.LastErrorCode == domain.UsageErrorArtifactMissing,
	}
	parserState, err := decodeParserState(source.Source)
	if err != nil {
		return i.retrySource(
			ctx,
			source.Source,
			domain.UsageErrorInvalidParserState,
			now,
			errors.Errorf("decode parser state: %w", err),
		)
	}
	if sqliteUsageSource(source.Source.Kind) {
		return i.ingestSQLite(ctx, source, parserState, now)
	}
	disp, isDisposable, dispErr := i.disposableState(ctx, source.Source.ID)
	if dispErr != nil {
		if source.Source.State == domain.UsageSourceComplete {
			retryAt := now.Add(retryDelay(1))
			result.RetryAt = &retryAt
			return result, dispErr
		}
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, dispErr)
	}
	file, err := i.openTranscript(source.Source.ArtifactPath) //nolint:gosec // path was validated at registration.
	if err != nil {
		if errors.Is(err, os.ErrNotExist) &&
			isDisposable && !disp.HadConflict && disp.CleanupState != domain.UsageDisposableRetained &&
			source.Source.LastErrorCode != domain.UsageErrorSourceEventConflict &&
			source.Source.LastErrorCode != domain.UsageErrorArtifactReplaced &&
			(source.Source.State == domain.UsageSourceComplete ||
				disp.CleanupState == domain.UsageDisposableDeleted) {
			if source.Source.State != domain.UsageSourceComplete || source.Source.LastErrorCode != "" || source.Source.FailureCount != 0 || source.Source.NextRetryAt != nil {
				if restoreErr := i.restoreDisposableComplete(ctx, source.Source.ID, now); restoreErr != nil {
					return result, restoreErr
				}
			}
			settled := false
			if source.BindingState == domain.UsageBindingFinalizing {
				completed, completeErr := i.completeBinding(ctx, source.Source.BindingID, now)
				if completeErr != nil {
					return result, completeErr
				}
				settled = completed
			} else {
				var settleErr error
				settled, settleErr = i.disposableBindingSettled(ctx, source)
				if settleErr != nil {
					return result, settleErr
				}
			}
			if disp.CleanupState == domain.UsageDisposablePending && settled {
				claimDir, claimPath := cleanupClaimLocation(source.Source.ArtifactPath, source.Source.ID)
				if dirInfo, lstatErr := os.Lstat(claimDir); lstatErr == nil {
					if !dirInfo.Mode().IsDir() {
						_ = i.updateDisposableState(ctx, source.Source.ID, domain.UsageDisposableRetained, now)
						return result, nil
					}
					committed := transcriptSnapshot{
						identity:     source.Source.FileIdentity,
						size:         source.Source.ByteOffset,
						cursorSample: parserCheckpointSample{checkpoint: parserState.Integrity.Checkpoint},
					}
					handled, more, retryAt := i.processClaimedTranscript(ctx, now, source.Source, claimDir, claimPath, source.Source.ByteOffset, committed, false, false)
					if handled {
						result.More = more
						result.RetryAt = retryAt
						return result, nil
					}
					if _, origErr := os.Lstat(source.Source.ArtifactPath); origErr == nil {
						result.More = true
						return result, nil
					} else if !errors.Is(origErr, os.ErrNotExist) {
						retryAt := now.Add(retryDelay(1))
						result.RetryAt = &retryAt
						return result, nil
					}
				} else if !errors.Is(lstatErr, os.ErrNotExist) {
					retryAt := now.Add(retryDelay(1))
					result.RetryAt = &retryAt
					return result, nil
				}
				if i.removeEmptyClaudeProjectDir(source.Source.ArtifactPath) {
					retryAt := now.Add(retryDelay(1))
					result.RetryAt = &retryAt
					return result, nil
				}
				if updateErr := i.updateDisposableState(ctx, source.Source.ID, domain.UsageDisposableDeleted, now); updateErr != nil {
					return result, updateErr
				}
			}
			return result, nil
		}
		return i.retrySource(ctx, source.Source, domain.UsageErrorArtifactMissing, now, nil)
	}
	fileClosed := false
	closeFile := func() {
		if !fileClosed {
			fileClosed = true
			_ = file.Close()
		}
	}
	defer closeFile()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return i.retrySource(ctx, source.Source, domain.UsageErrorArtifactMissing, now, nil)
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	identity, err := usagesvc.SourceIdentityFromFile(file)
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, nil)
	}
	if source.Source.FileIdentity != identity || info.Size() < source.Source.ByteOffset {
		return i.resetSourceGeneration(ctx, source, identity, now)
	}
	if source.Source.ByteOffset > 0 && parserState.Integrity.Checkpoint == nil {
		return i.resetSourceGeneration(ctx, source, identity, now)
	}
	cursorSample, err := parserCheckpointSampleAt(file, source.Source.ByteOffset)
	if err != nil {
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, nil)
	}
	snapshot := transcriptSnapshot{
		identity:     identity,
		size:         info.Size(),
		modTime:      info.ModTime(),
		cursorSample: cursorSample,
	}
	if !parserCheckpointsEqual(cursorSample.checkpoint, parserState.Integrity.Checkpoint) {
		return i.resetSourceGeneration(ctx, source, identity, now)
	}
	// A conflict leaves unread bytes. Suppress repeated ingestion only while
	// that file snapshot is unchanged, so in-place corrections can recover.
	conflict := parserState.Integrity.ConflictSnapshot
	if source.Source.State == domain.UsageSourceComplete &&
		source.BindingState != domain.UsageBindingFinalizing &&
		(info.Size() == source.Source.ByteOffset ||
			(source.Source.LastErrorCode == domain.UsageErrorSourceEventConflict &&
				conflict != nil && conflict.Size == info.Size() && conflict.ModTime.Equal(info.ModTime()))) {
		if isDisposable && disp.CleanupState == domain.UsageDisposablePending {
			if source.Source.LastErrorCode == domain.UsageErrorSourceEventConflict {
				_ = i.markDisposableConflict(ctx, source.Source.ID, now)
			} else if source.Source.LastErrorCode == domain.UsageErrorArtifactReplaced {
				_ = i.updateDisposableState(ctx, source.Source.ID, domain.UsageDisposableRetained, now)
			} else if !disp.HadConflict {
				settled, settleErr := i.disposableBindingSettled(ctx, source)
				if settleErr != nil {
					retryAt := now.Add(retryDelay(1))
					result.RetryAt = &retryAt
					return result, nil
				}
				if settled {
					closeFile()
					result.More, result.RetryAt = i.removeDisposableTranscript(ctx, now, source.Source, source.Source.ByteOffset, snapshot)
				}
			}
		}
		return result, nil
	}
	parserState.Integrity.ConflictSnapshot = nil
	if (source.BindingState == domain.UsageBindingComplete || source.BindingState == domain.UsageBindingPartial) &&
		info.Size() > source.Source.ByteOffset {
		if _, err := i.store.UpdateUsageBindingState(
			ctx,
			source.Source.BindingID,
			domain.UsageBindingFinalizing,
			"",
			now,
		); err != nil {
			return result, err
		}
		source.BindingState = domain.UsageBindingFinalizing
	}
	chunk, err := readJSONLChunkFromSnapshot(
		ctx,
		file,
		snapshot.size,
		source.Source.ByteOffset,
		i.chunkBytes,
		i.recordBytes,
		parserState.Integrity.DiscardingOversizedRecord,
	)
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, nil)
	}
	if i.afterRead != nil {
		i.afterRead()
	}
	finalizationSettled := source.Source.NextRetryAt != nil && !source.Source.NextRetryAt.After(now)
	finalTailSettled := false
	tailPending := false
	restartQuietPeriod := false
	if source.BindingState == domain.UsageBindingFinalizing && chunk.readToEOF && len(chunk.trailing) > 0 {
		observedTail := stableTailObservation(chunk.trailingOffset, chunk.trailing)
		previousTail := parserState.Integrity.StableTail
		switch {
		case !sameStableTail(previousTail, observedTail):
			parserState.Integrity.StableTail = observedTail
			tailPending = true
			restartQuietPeriod = true
		case !finalizationSettled:
			tailPending = true
		case json.Valid(bytes.TrimSpace(chunk.trailing)) || len(bytes.TrimSpace(chunk.trailing)) == 0:
			if tail := bytes.TrimSpace(chunk.trailing); len(tail) > 0 {
				chunk.records = append(chunk.records, jsonlRecord{
					Data:   append([]byte(nil), tail...),
					Offset: chunk.trailingOffset,
				})
			}
			chunk.nextOffset = chunk.fileSize
			chunk.atEOF = true
			parserState.Integrity.StableTail = nil
			finalTailSettled = true
		case previousTail.QuietObservations == 0:
			previousTail.QuietObservations = 1
			tailPending = true
			restartQuietPeriod = true
		default:
			chunk.nextOffset = chunk.fileSize
			chunk.atEOF = true
			chunk.anomalies++
			chunk.errorCode = domain.UsageErrorMalformedJSONL
			parserState.Integrity.StableTail = nil
			finalTailSettled = true
		}
	} else {
		parserState.Integrity.StableTail = nil
	}
	if !codexChunkAttributionMatches(source.Source, parserState.Codex, chunk.records) {
		return i.resetSourceGeneration(ctx, source, identity, now)
	}
	checkpoint, err := parserCheckpointAfterRead(
		snapshot.cursorSample,
		source.Source.ByteOffset,
		chunk.nextOffset,
		chunk.data,
	)
	if err != nil {
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, nil)
	}
	parserState.Integrity.Checkpoint = checkpoint
	parserState.Integrity.DiscardingOversizedRecord = chunk.discardingOversizedRecord
	parsed := parseRecordsWithState(source, chunk.records, chunk.nextOffset, now, parserState)
	if parsed.err != nil {
		return i.retrySource(ctx, source.Source, domain.UsageErrorInvalidParserState, now, parsed.err)
	}
	sawConflict := parsed.Cursor.LastErrorCode == domain.UsageErrorSourceEventConflict
	if chunk.anomalies > 0 {
		parsed.Cursor.AnomalyCount += int64(chunk.anomalies)
		parsed.Cursor.LastErrorCode = chunk.errorCode
	}
	progressed := chunk.nextOffset > source.Source.ByteOffset
	if source.BindingState == domain.UsageBindingFinalizing && tailPending {
		settleAt := nextFinalizationRetry(now, i.finalizationWait, source.Source.NextRetryAt, restartQuietPeriod)
		parsed.Cursor.NextRetryAt = &settleAt
		result.RetryAt = &settleAt
	} else if source.BindingState == domain.UsageBindingFinalizing &&
		(chunk.atEOF || !progressed) {
		if finalizationSettled && chunk.atEOF && (!progressed || finalTailSettled) {
			parsed.Cursor.State = domain.UsageSourceComplete
			if parsed.pendingCodexSpawnCalls > 0 {
				parsed.Cursor.AnomalyCount++
				parsed.Cursor.LastErrorCode = domain.UsageErrorUnresolvedSpawnCall
			}
		} else {
			settleAt := nextFinalizationRetry(
				now,
				i.finalizationWait,
				source.Source.NextRetryAt,
				progressed,
			)
			parsed.Cursor.NextRetryAt = &settleAt
			result.RetryAt = &settleAt
		}
	}
	unchanged, err := transcriptSnapshotUnchanged(file, source.Source.ByteOffset, snapshot)
	if err != nil {
		return i.retrySource(ctx, source.Source, domain.UsageErrorSourceReadFailed, now, err)
	}
	if !unchanged {
		return i.retrySource(
			ctx,
			source.Source,
			domain.UsageErrorSourceReadFailed,
			now,
			errors.New("transcript changed during ingestion"),
		)
	}
	if isDisposable && sawConflict {
		if conflictErr := i.markDisposableConflict(ctx, source.Source.ID, now); conflictErr != nil {
			return result, conflictErr
		}
		disp.HadConflict = true
		disp.CleanupState = domain.UsageDisposableRetained
	}
	fileSnapshot := &conflictSnapshotV1{Size: snapshot.size, ModTime: snapshot.modTime}
	if done, err := i.applyParsedChunk(ctx, source, &parsed, fileSnapshot, &result, now); err != nil || done {
		return result, err
	}
	i.notifyLateRouteEvidence(ctx, source.Source.ID)
	result.Reconcile = parsed.newCodexChild
	if parsed.Cursor.State == domain.UsageSourceComplete {
		completed, err := i.completeBinding(ctx, source.Source.BindingID, now)
		if err != nil {
			return result, err
		}
		if isDisposable && disp.CleanupState == domain.UsageDisposablePending &&
			parsed.Cursor.LastErrorCode == domain.UsageErrorArtifactReplaced {
			_ = i.updateDisposableState(ctx, source.Source.ID, domain.UsageDisposableRetained, now)
		} else if completed && isDisposable && !disp.HadConflict &&
			disp.CleanupState == domain.UsageDisposablePending &&
			parsed.Cursor.LastErrorCode != domain.UsageErrorSourceEventConflict {
			closeFile()
			committed := transcriptSnapshot{
				identity:     snapshot.identity,
				size:         snapshot.size,
				modTime:      snapshot.modTime,
				cursorSample: parserCheckpointSample{checkpoint: checkpoint},
			}
			result.More, result.RetryAt = i.removeDisposableTranscript(ctx, now, source.Source, chunk.nextOffset, committed)
		}
		return result, nil
	}
	result.More = progressed && !chunk.atEOF && !chunk.readToEOF
	return result, nil
}

func (i *Ingestor) applyParsedChunk(
	ctx context.Context,
	source domain.UsageSourceContext,
	parsed *parseResult,
	conflict *conflictSnapshotV1,
	result *IngestResult,
	now time.Time,
) (done bool, err error) {
	apply := func() error {
		return i.store.ApplyUsageChunk(
			ctx,
			source.Source.ID,
			source.Source.ByteOffset,
			source.Source.UpdatedAt,
			parsed.Cursor,
			parsed.Events,
		)
	}
	if i.pricing != nil {
		apply = func() error {
			return i.pricing.WithSnapshot(ctx, func(snapshot *pricing.Snapshot) error {
				for index := range parsed.Events {
					if parsed.Events[index].Costs.EstimatedCostNanos != nil {
						continue
					}
					// Live ingestion prices only what the transcript or the
					// binding's route hint named outright. Resolving the model
					// against the catalog would turn "one catalog lists this
					// name" into a billed provider and a dollar amount in the
					// same write, for a session whose route may simply not have
					// been recorded yet. Deriving it is the legacy repairer's
					// job, once no hook is coming.
					estimate, estimateErr := snapshot.Estimate(parsed.Events[index])
					if estimateErr != nil {
						parsed.Events[index].Costs.PricingVersion = snapshot.ProviderVersion(parsed.Events[index].BillingProviderID)
						i.onPricingError(errors.Errorf("estimate usage event %q: %w", parsed.Events[index].SourceEventKey, estimateErr))
						continue
					}
					parsed.Events[index].Costs = domain.UsageEventCosts{
						InputCostNanos:       estimate.InputNanos,
						CachedInputCostNanos: estimate.CachedInputNanos,
						OutputCostNanos:      estimate.OutputNanos,
						EstimatedCostNanos:   estimate.TotalNanos,
						PricingVersion:       estimate.PricingVersion,
					}
				}
				return i.store.ApplyUsageChunk(
					ctx,
					source.Source.ID,
					source.Source.ByteOffset,
					source.Source.UpdatedAt,
					parsed.Cursor,
					parsed.Events,
				)
			})
		}
	}
	if err := apply(); err != nil {
		if errors.Is(err, domain.ErrUsageSourceEventConflict) {
			// The failed transaction did not advance the cursor or parser.
			// Persist the quarantine against that original state, with the
			// same revision check used for a successful chunk.
			conflictState, stateErr := decodeParserState(source.Source)
			if stateErr != nil {
				return true, errors.Join(err, stateErr)
			}
			conflictState.Integrity.ConflictSnapshot = conflict
			if conflictErr := i.markDisposableConflict(ctx, source.Source.ID, now); conflictErr != nil {
				return true, errors.Join(err, conflictErr)
			}
			encoded, stateErr := json.Marshal(conflictState)
			if stateErr != nil {
				return true, errors.Join(err, stateErr)
			}
			conflictCursor := cursorFromSource(source.Source, source.Source.ByteOffset, now)
			conflictCursor.State = domain.UsageSourceComplete
			conflictCursor.ParserStateJSON = string(encoded)
			conflictCursor.LastErrorCode = domain.UsageErrorSourceEventConflict
			if markErr := i.store.ApplyUsageChunk(
				ctx,
				source.Source.ID,
				source.Source.ByteOffset,
				source.Source.UpdatedAt,
				conflictCursor,
				nil,
			); markErr != nil {
				return true, errors.Join(err, markErr)
			}
			// Retrying cannot resolve a conflict, so drop any finalization
			// quiet-period retry scheduled above.
			result.RetryAt = nil
			if source.BindingState == domain.UsageBindingFinalizing {
				_, err := i.completeBinding(ctx, source.Source.BindingID, now)
				return true, err
			}
			return true, nil
		}
		return true, errors.Errorf("apply usage source %d: %w", source.Source.ID, err)
	}
	return false, nil
}

// notifyLateRouteEvidence asks for a repair pass when a chunk landed
// unattributed events on a binding that already knows its route.
//
// The hook that resolves a route fires the repair trigger exactly once. A chunk
// parsed before that hook but applied after it slips straight through the pass
// it fired: those rows did not exist yet when the pass read the table, and
// nothing fires again for this binding until the daemon restarts. Re-reading
// the source is the point — the context this chunk was parsed against is
// precisely the stale one.
func (i *Ingestor) notifyLateRouteEvidence(ctx context.Context, sourceID int64) {
	if i.requestRepair == nil {
		return
	}
	// A binding with no route yet leaves rows open on every chunk, and its own
	// hook will fire the trigger when one arrives; a route the hook could not
	// name is never going to produce one. Only a usable route is worth a pass.
	source, ok, err := i.store.GetUsageSourceForIngestion(ctx, sourceID)
	if err != nil || !ok {
		return
	}
	switch strings.TrimSpace(source.ProviderHint) {
	case "", pricing.UnidentifiedBillingRoute:
		return
	}
	// Asking the table rather than the parsed chunk catches the second way a
	// row is left open under a known route: a replaced transcript re-emits an
	// event, the replay deduplicates against the stored row and rehomes it, and
	// the parsed event carrying the route is discarded with the duplicate.
	open, err := i.store.HasOpenUsageAttribution(ctx, sourceID)
	if err != nil || !open {
		return
	}
	i.requestRepair()
}

func codexChunkAttributionMatches(
	source domain.UsageSourceRecord,
	state *codexParserStateV1,
	records []jsonlRecord,
) bool {
	if source.Kind != domain.UsageSourceCodexRollout || source.ByteOffset != 0 || state == nil {
		return true
	}
	requireAttribution := source.SubagentID != "" || state.NativeSessionID != ""
	if !requireAttribution || len(records) == 0 {
		return true
	}
	nativeSessionID, directParentID, ok := codexSessionMetaFromRecord(records[0].Data)
	if !ok || nativeSessionID != source.NativeSessionID {
		return false
	}
	if source.SubagentID == "" {
		return directParentID == ""
	}
	return source.SubagentID == source.NativeSessionID && directParentID == state.DirectParentID
}

func stableTailObservation(offset int64, tail []byte) *stableTailStateV1 {
	digest := sha256.Sum256(tail)
	return &stableTailStateV1{
		Offset:    offset,
		ByteCount: int64(len(tail)),
		SHA256:    fmt.Sprintf("%x", digest),
	}
}

func sameStableTail(left, right *stableTailStateV1) bool {
	return left != nil && right != nil &&
		left.Offset == right.Offset &&
		left.ByteCount == right.ByteCount &&
		left.SHA256 == right.SHA256
}

func nextFinalizationRetry(
	now time.Time,
	wait time.Duration,
	existing *time.Time,
	restart bool,
) time.Time {
	if !restart && existing != nil && existing.After(now) {
		return existing.UTC()
	}
	return now.Add(wait)
}

type transcriptSnapshot struct {
	identity     string
	size         int64
	modTime      time.Time
	cursorSample parserCheckpointSample
}

type parserCheckpointSample struct {
	checkpoint *parserCheckpointV1
	data       []byte
}

func parserCheckpointSampleAt(file *os.File, offset int64) (parserCheckpointSample, error) {
	if offset <= 0 {
		return parserCheckpointSample{}, nil
	}
	byteCount := min(offset, int64(integrityCheckpointBytes))
	data := make([]byte, byteCount)
	read, err := file.ReadAt(data, offset-byteCount)
	if err != nil && !errors.Is(err, io.EOF) {
		return parserCheckpointSample{}, err
	}
	if int64(read) != byteCount {
		return parserCheckpointSample{}, io.ErrUnexpectedEOF
	}
	digest := sha256.Sum256(data)
	return parserCheckpointSample{
		checkpoint: &parserCheckpointV1{
			EndOffset: offset,
			ByteCount: byteCount,
			SHA256:    fmt.Sprintf("%x", digest),
		},
		data: data,
	}, nil
}

func parserCheckpointsEqual(left, right *parserCheckpointV1) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return left.EndOffset == right.EndOffset &&
		left.ByteCount == right.ByteCount &&
		left.SHA256 == right.SHA256
}

func parserCheckpointAfterRead(
	before parserCheckpointSample,
	offset int64,
	nextOffset int64,
	read []byte,
) (*parserCheckpointV1, error) {
	consumed := nextOffset - offset
	if consumed < 0 || consumed > int64(len(read)) {
		return nil, io.ErrUnexpectedEOF
	}
	if nextOffset <= 0 {
		return nil, nil
	}
	window := make([]byte, 0, len(before.data)+int(consumed))
	window = append(window, before.data...)
	window = append(window, read[:consumed]...)
	byteCount := min(nextOffset, int64(integrityCheckpointBytes))
	if int64(len(window)) < byteCount {
		return nil, io.ErrUnexpectedEOF
	}
	window = window[len(window)-int(byteCount):]
	digest := sha256.Sum256(window)
	return &parserCheckpointV1{
		EndOffset: nextOffset,
		ByteCount: byteCount,
		SHA256:    fmt.Sprintf("%x", digest),
	}, nil
}

func transcriptSnapshotUnchanged(file *os.File, offset int64, before transcriptSnapshot) (bool, error) {
	info, err := file.Stat()
	if err != nil {
		return false, err
	}
	identity, err := usagesvc.SourceIdentityFromFile(file)
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() ||
		identity != before.identity ||
		info.Size() != before.size ||
		!info.ModTime().Equal(before.modTime) {
		return false, nil
	}
	afterCursor, err := parserCheckpointSampleAt(file, offset)
	if err != nil {
		return false, err
	}
	return parserCheckpointsEqual(afterCursor.checkpoint, before.cursorSample.checkpoint), nil
}

func (i *Ingestor) resetSourceGeneration(
	ctx context.Context,
	source domain.UsageSourceContext,
	identity string,
	now time.Time,
) (IngestResult, error) {
	if source.Source.Kind == domain.UsageSourceCodexRollout {
		return i.retireCodexSourceForReconciliation(ctx, source, now)
	}
	return i.replaceSource(ctx, source, identity, now)
}

func (i *Ingestor) retireCodexSourceForReconciliation(
	ctx context.Context,
	source domain.UsageSourceContext,
	now time.Time,
) (IngestResult, error) {
	result := IngestResult{
		Refresh:       true,
		Reconcile:     true,
		ReconcilePath: source.Source.ArtifactPath,
	}
	if _, err := i.store.MarkUsageSourceState(
		ctx,
		source.Source.ID,
		domain.UsageSourceComplete,
		domain.UsageErrorArtifactReplaced,
		nil,
		now,
	); err != nil {
		return result, err
	}
	if source.BindingState == domain.UsageBindingComplete || source.BindingState == domain.UsageBindingPartial {
		if _, err := i.store.UpdateUsageBindingState(
			ctx,
			source.Source.BindingID,
			domain.UsageBindingFinalizing,
			"",
			now,
		); err != nil {
			return result, err
		}
	}
	return result, nil
}

func (i *Ingestor) replaceSource(
	ctx context.Context,
	source domain.UsageSourceContext,
	identity string,
	now time.Time,
) (IngestResult, error) {
	result := IngestResult{Refresh: true}
	replacement, err := i.store.ReplaceUsageSource(
		ctx,
		source.Source.ID,
		domain.UsageErrorArtifactReplaced,
		domain.UsageSourceRecord{
			BindingID:       source.Source.BindingID,
			Kind:            source.Source.Kind,
			NativeSessionID: source.Source.NativeSessionID,
			SubagentID:      source.Source.SubagentID,
			ArtifactPath:    source.Source.ArtifactPath,
			FileIdentity:    identity,
			Generation:      source.Source.Generation + 1,
			State:           domain.UsageSourcePending,
			UpdatedAt:       now,
		},
		now,
	)
	if err != nil {
		return result, err
	}
	result.ReplacementSourceID = replacement.ID
	if source.BindingState == domain.UsageBindingComplete || source.BindingState == domain.UsageBindingPartial {
		if _, err := i.store.UpdateUsageBindingState(
			ctx,
			source.Source.BindingID,
			domain.UsageBindingFinalizing,
			"",
			now,
		); err != nil {
			return result, err
		}
	}
	return result, nil
}

func (i *Ingestor) retrySource(
	ctx context.Context,
	source domain.UsageSourceRecord,
	code string,
	now time.Time,
	cause error,
) (IngestResult, error) {
	failures := source.FailureCount + 1
	delay := retryDelay(failures)
	result := IngestResult{}
	if code == domain.UsageErrorArtifactMissing {
		delay = missingRetryDelay(failures, source.ID)
		result.Reconcile = true
	}
	next := now.Add(delay)
	result.RetryAt = &next
	if _, err := i.store.MarkUsageSourceFailure(ctx, source.ID, failures, code, next, now); err != nil {
		return result, err
	}
	if cause == nil {
		cause = errors.New(code)
	}
	return result, errors.Errorf("usage source %d: %w", source.ID, cause)
}

func (i *Ingestor) completeBinding(ctx context.Context, bindingID int64, now time.Time) (bool, error) {
	return i.store.CompleteUsageBindingIfSettled(ctx, bindingID, now)
}

func (i *Ingestor) disposableState(ctx context.Context, sourceID int64) (domain.UsageDisposableSource, bool, error) {
	ds, ok := i.store.(disposableIngestorStore)
	if !ok {
		return domain.UsageDisposableSource{}, false, nil
	}
	return ds.GetUsageDisposableSource(ctx, sourceID)
}

func (i *Ingestor) markDisposableConflict(ctx context.Context, sourceID int64, now time.Time) error {
	ds, ok := i.store.(disposableIngestorStore)
	if !ok {
		return nil
	}
	return ds.MarkUsageDisposableSourceConflict(ctx, sourceID, now)
}

func (i *Ingestor) updateDisposableState(ctx context.Context, sourceID int64, state domain.UsageDisposableCleanupState, now time.Time) error {
	ds, ok := i.store.(disposableIngestorStore)
	if !ok {
		return nil
	}
	return ds.UpdateUsageDisposableSourceState(ctx, sourceID, state, now)
}

func (i *Ingestor) restoreDisposableComplete(ctx context.Context, sourceID int64, now time.Time) error {
	ds, ok := i.store.(disposableIngestorStore)
	if !ok {
		return nil
	}
	return ds.RestoreUsageSourceComplete(ctx, sourceID, now)
}

func (i *Ingestor) disposableBindingSettled(ctx context.Context, source domain.UsageSourceContext) (bool, error) {
	if source.BindingState == domain.UsageBindingComplete {
		return true, nil
	}
	if source.BindingState != domain.UsageBindingPartial {
		return false, nil
	}
	ds, ok := i.store.(disposableIngestorStore)
	if !ok {
		return false, nil
	}
	sources, err := ds.ListUsageSourcesForBinding(ctx, source.Source.BindingID)
	if err != nil {
		return false, err
	}
	if len(sources) == 0 {
		return false, nil
	}
	for _, item := range sources {
		if item.State != domain.UsageSourceComplete {
			return false, nil
		}
	}
	return true, nil
}

const cleanupClaimFileName = "transcript.jsonl"

func cleanupClaimLocation(artifactPath string, sourceID int64) (claimDir, claimPath string) {
	claimDir = filepath.Join(filepath.Dir(artifactPath), fmt.Sprintf(".ao-cleanup-%d", sourceID))
	return claimDir, filepath.Join(claimDir, cleanupClaimFileName)
}

func restoreClaimedFile(claimDir, claimPath, artifactPath string) bool {
	if err := os.Link(claimPath, artifactPath); err != nil {
		return false
	}
	_ = os.Remove(claimPath)
	_ = removeEmptyDirOnly(filepath.Dir(claimDir), filepath.Base(claimDir))
	return true
}

func (i *Ingestor) finishDisposableDeleted(ctx context.Context, now time.Time, source domain.UsageSourceRecord) (bool, *time.Time) {
	retryLater := func() (bool, *time.Time) {
		at := now.Add(retryDelay(1))
		return false, &at
	}
	if i.removeEmptyClaudeProjectDir(source.ArtifactPath) {
		return retryLater()
	}
	if err := i.updateDisposableState(ctx, source.ID, domain.UsageDisposableDeleted, now); err != nil {
		return retryLater()
	}
	return false, nil
}

func (i *Ingestor) processClaimedTranscript(
	ctx context.Context,
	now time.Time,
	source domain.UsageSourceRecord,
	claimDir string,
	claimPath string,
	committedOffset int64,
	committed transcriptSnapshot,
	checkModTime bool,
	movedNow bool,
) (handled bool, more bool, retryAt *time.Time) {
	retryLater := func() (bool, bool, *time.Time) {
		at := now.Add(retryDelay(1))
		return true, false, &at
	}
	claim, err := i.openClaim(claimDir, cleanupClaimFileName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			rmErr := removeEmptyDirOnly(filepath.Dir(claimDir), filepath.Base(claimDir))
			if rmErr == nil || errors.Is(rmErr, os.ErrNotExist) {
				return false, false, nil
			}
			if errors.Is(rmErr, syscall.ENOTEMPTY) || errors.Is(rmErr, syscall.ENOTDIR) {
				_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
				return true, false, nil
			}
			return retryLater()
		}
		if errors.Is(err, os.ErrInvalid) {
			if movedNow {
				_ = restoreClaimedEntry(claimDir, claimPath, source.ArtifactPath)
			}
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		if movedNow && !restoreClaimedEntry(claimDir, claimPath, source.ArtifactPath) {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		return retryLater()
	}
	statInfo, statErr := claim.file.Stat()
	var (
		unchanged bool
		checkErr  error
	)
	if statErr == nil {
		if checkModTime {
			unchanged, checkErr = transcriptSnapshotUnchanged(claim.file, committedOffset, committed)
		} else {
			identity, idErr := usagesvc.SourceIdentityFromFile(claim.file)
			if idErr != nil {
				checkErr = idErr
			} else if !statInfo.Mode().IsRegular() || identity != committed.identity || statInfo.Size() != committed.size {
				unchanged = false
			} else {
				afterCursor, sampleErr := parserCheckpointSampleAt(claim.file, committedOffset)
				if sampleErr != nil {
					checkErr = sampleErr
				} else {
					unchanged = parserCheckpointsEqual(afterCursor.checkpoint, committed.cursorSample.checkpoint)
				}
			}
		}
	}
	if statErr != nil || checkErr != nil {
		claim.close()
		if !restoreClaimedFile(claimDir, claimPath, source.ArtifactPath) {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		return retryLater()
	}
	if !unchanged {
		claim.close()
		if !restoreClaimedFile(claimDir, claimPath, source.ArtifactPath) {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		if statInfo.Size() != committed.size {
			return true, true, nil
		}
		at := now.Add(i.finalizationWait)
		return true, false, &at
	}
	if err := claim.removeVerified(); err != nil && !errors.Is(err, os.ErrNotExist) {
		claim.close()
		if !restoreClaimedFile(claimDir, claimPath, source.ArtifactPath) {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		return retryLater()
	}
	claim.close()
	if rmErr := removeEmptyDirOnly(filepath.Dir(claimDir), filepath.Base(claimDir)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		if errors.Is(rmErr, syscall.ENOTEMPTY) || errors.Is(rmErr, syscall.ENOTDIR) {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return true, false, nil
		}
		return retryLater()
	}
	if !movedNow {
		if _, statErr := os.Lstat(source.ArtifactPath); statErr == nil {
			return false, false, nil
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return retryLater()
		}
	}
	more, retryAt = i.finishDisposableDeleted(ctx, now, source)
	return true, more, retryAt
}

func (i *Ingestor) removeDisposableTranscript(
	ctx context.Context,
	now time.Time,
	source domain.UsageSourceRecord,
	committedOffset int64,
	committed transcriptSnapshot,
) (more bool, retryAt *time.Time) {
	retryLater := func() (bool, *time.Time) {
		at := now.Add(retryDelay(1))
		return false, &at
	}
	claimDir, claimPath := cleanupClaimLocation(source.ArtifactPath, source.ID)
	if dirInfo, err := os.Lstat(claimDir); err == nil {
		if !dirInfo.Mode().IsDir() {
			_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
			return false, nil
		}
		if handled, claimMore, claimRetry := i.processClaimedTranscript(ctx, now, source, claimDir, claimPath, committedOffset, committed, false, false); handled {
			return claimMore, claimRetry
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return retryLater()
	}
	info, err := os.Lstat(source.ArtifactPath)
	if errors.Is(err, os.ErrNotExist) {
		return i.finishDisposableDeleted(ctx, now, source)
	}
	if err != nil {
		return retryLater()
	}
	if !info.Mode().IsRegular() {
		_ = i.updateDisposableState(ctx, source.ID, domain.UsageDisposableRetained, now)
		return false, nil
	}
	if err := os.Mkdir(claimDir, 0o700); err != nil {
		return retryLater()
	}
	if i.beforeCleanupRename != nil {
		i.beforeCleanupRename()
	}
	if err := os.Rename(source.ArtifactPath, claimPath); err != nil {
		_ = removeEmptyDirOnly(filepath.Dir(claimDir), filepath.Base(claimDir))
		if errors.Is(err, os.ErrNotExist) {
			return i.finishDisposableDeleted(ctx, now, source)
		}
		return retryLater()
	}
	_, more, retryAt = i.processClaimedTranscript(ctx, now, source, claimDir, claimPath, committedOffset, committed, true, true)
	return more, retryAt
}

func (i *Ingestor) removeEmptyClaudeProjectDir(transcriptPath string) (retry bool) {
	parent := filepath.Dir(transcriptPath)
	if !isDirectChildDir(i.claudeProjects, parent) {
		return false
	}
	err := removeEmptyDirOnly(filepath.Dir(parent), filepath.Base(parent))
	if err == nil || errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) || errors.Is(err, syscall.ENOTEMPTY) {
		return false
	}
	return true
}

func isDirectChildDir(root, dir string) bool {
	if root == "" {
		return false
	}
	parent := filepath.Clean(filepath.Dir(dir))
	cleanRoot := filepath.Clean(root)
	if parent == cleanRoot {
		return true
	}
	resolvedRoot, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return false
	}
	resolvedParent, err := filepath.EvalSymlinks(parent)
	return err == nil && filepath.Clean(resolvedParent) == filepath.Clean(resolvedRoot)
}

func retryDelay(failure int64) time.Duration {
	switch failure {
	case 1:
		return 30 * time.Second
	case 2:
		return time.Minute
	case 3:
		return 2 * time.Minute
	default:
		return 5 * time.Minute
	}
}

// missingRetryDelay is retryDelay for a transcript that is not there. A file
// that stays missing (a removed worktree, a settled session) is looked for
// ever less often, up to every 6 hours; one that returns is picked up by the
// watcher. Each source is offset by up to a fifth of the delay, so sources that
// went missing together do not keep retrying together (#12847).
func missingRetryDelay(failure, sourceID int64) time.Duration {
	var delay time.Duration
	switch {
	case failure <= 4:
		return retryDelay(failure)
	case failure == 5:
		delay = 15 * time.Minute
	case failure == 6:
		delay = time.Hour
	default:
		delay = 6 * time.Hour
	}
	if sourceID < 0 {
		sourceID = -sourceID
	}
	return delay + delay/5*time.Duration(sourceID%16)/16
}

type jsonlChunk struct {
	records                   []jsonlRecord
	data                      []byte
	nextOffset                int64
	atEOF                     bool
	readToEOF                 bool
	fileSize                  int64
	trailing                  []byte
	trailingOffset            int64
	anomalies                 int
	errorCode                 string
	discardingOversizedRecord bool
}

func readJSONLChunkFromSnapshot(
	ctx context.Context,
	file *os.File,
	fileSize int64,
	offset int64,
	maxBytes int64,
	maxRecord int,
	discardingOversizedRecord bool,
) (jsonlChunk, error) {
	if err := ctx.Err(); err != nil {
		return jsonlChunk{}, err
	}
	if offset < 0 || fileSize < offset {
		return jsonlChunk{}, io.ErrUnexpectedEOF
	}
	readSize := min(maxBytes, fileSize-offset)
	if readSize < 0 {
		readSize = 0
	}
	data, err := io.ReadAll(contextReader{ctx: ctx, reader: io.NewSectionReader(file, offset, readSize)})
	if err != nil {
		return jsonlChunk{}, err
	}
	if int64(len(data)) != readSize {
		return jsonlChunk{}, io.ErrUnexpectedEOF
	}
	chunk := jsonlChunk{
		nextOffset: offset,
		data:       data,
		fileSize:   fileSize,
		readToEOF:  offset+int64(len(data)) >= fileSize,
	}
	if len(data) == 0 {
		chunk.atEOF = offset >= fileSize
		return chunk, nil
	}

	start := 0
	if discardingOversizedRecord {
		newline := bytes.IndexByte(data, '\n')
		if newline < 0 {
			chunk.nextOffset += int64(len(data))
			chunk.errorCode = domain.UsageErrorRecordTooLarge
			chunk.discardingOversizedRecord = true
			return chunk, nil
		}
		start = newline + 1
		chunk.nextOffset += int64(start)
	}
	lastNewline := bytes.LastIndexByte(data[start:], '\n')
	if lastNewline < 0 {
		if len(data)-start > maxRecord {
			chunk.nextOffset += int64(len(data) - start)
			chunk.anomalies++
			chunk.errorCode = domain.UsageErrorRecordTooLarge
			chunk.discardingOversizedRecord = true
			chunk.atEOF = chunk.nextOffset >= fileSize
		} else {
			chunk.trailing = append([]byte(nil), data[start:]...)
			chunk.trailingOffset = offset + int64(start)
		}
		return chunk, nil
	}
	completeEnd := start + lastNewline + 1
	cursor := start
	for cursor < completeEnd {
		if err := ctx.Err(); err != nil {
			return jsonlChunk{}, err
		}
		relative := bytes.IndexByte(data[cursor:completeEnd], '\n')
		if relative < 0 {
			break
		}
		end := cursor + relative
		line := bytes.TrimSuffix(data[cursor:end], []byte{'\r'})
		lineOffset := offset + int64(cursor)
		if len(line) > maxRecord {
			chunk.anomalies++
			chunk.errorCode = domain.UsageErrorRecordTooLarge
		} else if len(bytes.TrimSpace(line)) > 0 {
			chunk.records = append(chunk.records, jsonlRecord{Data: append([]byte(nil), line...), Offset: lineOffset})
		}
		cursor = end + 1
	}
	chunk.nextOffset = offset + int64(completeEnd)
	chunk.atEOF = chunk.nextOffset >= fileSize
	if !chunk.atEOF && completeEnd < len(data) && len(data)-completeEnd <= maxRecord {
		chunk.trailing = append([]byte(nil), data[completeEnd:]...)
		chunk.trailingOffset = chunk.nextOffset
	}
	return chunk, nil
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(buffer)
}
