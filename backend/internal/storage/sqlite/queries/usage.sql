-- name: UpsertUsageBinding :one
INSERT INTO usage_bindings (
    session_id, harness, native_root_id, initial_model_id, state,
    last_error_code, updated_at, provider_hint
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (session_id, harness, native_root_id) DO UPDATE SET
    initial_model_id = CASE
        WHEN excluded.initial_model_id <> '' THEN excluded.initial_model_id
        ELSE usage_bindings.initial_model_id
    END,
    provider_hint = CASE
        WHEN excluded.provider_hint <> '' THEN excluded.provider_hint
        ELSE usage_bindings.provider_hint
    END,
    state = CASE
        WHEN usage_bindings.state IN ('finalizing', 'complete', 'partial')
          AND excluded.state IN ('discovering', 'active')
        THEN usage_bindings.state
        ELSE excluded.state
    END,
    last_error_code = CASE
        WHEN usage_bindings.last_error_code = 'codex_source_budget_exceeded'
        THEN usage_bindings.last_error_code
        WHEN usage_bindings.state IN ('finalizing', 'complete', 'partial')
          AND excluded.state IN ('discovering', 'active')
        THEN usage_bindings.last_error_code
        ELSE excluded.last_error_code
    END,
    updated_at = excluded.updated_at
RETURNING *;

-- name: GetUsageBindingBySessionHarnessRoot :one
SELECT *
FROM usage_bindings
WHERE session_id = ? AND harness = ? AND native_root_id = ?;

-- name: ListUsageBindingsForSession :many
SELECT *
FROM usage_bindings
WHERE session_id = ?
ORDER BY updated_at, id;

-- name: FinalizeUsageBindingsForSessionLaunch :many
UPDATE usage_bindings
SET state = 'finalizing',
    last_error_code = CASE
        WHEN usage_bindings.last_error_code = 'codex_source_budget_exceeded'
        THEN usage_bindings.last_error_code
        ELSE ''
    END,
    updated_at = sqlc.arg(finalized_at)
WHERE usage_bindings.session_id = sqlc.arg(session_id)
  AND EXISTS (
      SELECT 1
      FROM sessions
      WHERE sessions.id = usage_bindings.session_id
        AND sessions.runtime_launch_id = sqlc.arg(expected_runtime_launch_id)
        AND sessions.revision = sqlc.arg(expected_session_revision)
        AND sessions.is_terminated = 0
  )
RETURNING *;

-- name: InsertUsageSource :one
INSERT INTO usage_sources (
    binding_id, kind, native_session_id, subagent_id, artifact_path,
    file_identity, generation, byte_offset, parser_state_json,
    state, failure_count, anomaly_count, next_retry_at, last_error_code,
    updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (binding_id, artifact_path, generation) DO UPDATE SET
    native_session_id = CASE
        WHEN excluded.native_session_id <> '' THEN excluded.native_session_id
        ELSE usage_sources.native_session_id
    END,
    subagent_id = CASE
        WHEN excluded.subagent_id <> '' THEN excluded.subagent_id
        ELSE usage_sources.subagent_id
    END,
    updated_at = excluded.updated_at
RETURNING *;

-- name: ListUsageSourcesForBinding :many
SELECT *
FROM usage_sources
WHERE binding_id = ?
ORDER BY generation, id;

-- name: ExistsUsageSourceByArtifactPath :one
SELECT CAST(EXISTS (
    SELECT 1
    FROM usage_sources
    WHERE artifact_path = sqlc.arg(artifact_path)
) AS INTEGER);

-- name: ListWatchableUsageSources :many
SELECT us.*
FROM usage_sources us
JOIN usage_bindings ub ON ub.id = us.binding_id
JOIN sessions s ON s.id = ub.session_id
WHERE (
    s.is_terminated = 0
    OR ub.state = 'finalizing'
    OR EXISTS (
        SELECT 1
        FROM usage_disposable_sources uds
        WHERE uds.source_id = us.id
          AND (
              (uds.cleanup_state = 'pending' AND uds.had_conflict = 0)
              OR (uds.cleanup_state = 'deleted' AND (us.state <> 'complete' OR us.last_error_code <> ''))
          )
    )
)
  AND NOT (
      us.state = 'complete'
      AND us.last_error_code = 'artifact_replaced'
  )
  AND us.id = (
      SELECT latest.id
      FROM usage_sources latest
      WHERE latest.binding_id = us.binding_id
        AND latest.artifact_path = us.artifact_path
      ORDER BY latest.generation DESC, latest.id DESC
      LIMIT 1
  )
ORDER BY us.artifact_path, us.generation, us.id;

-- name: ListFinalizingUsageSourceIDs :many
SELECT us.id
FROM usage_sources us
JOIN usage_bindings ub ON ub.id = us.binding_id
WHERE ub.state = 'finalizing'
ORDER BY us.id;

-- name: HasPendingUsageDiscovery :one
-- Only bindings that ListUsageDiscoveryBindings would revisit count. A settled
-- binding with a missing transcript is never rediscovered, so counting it kept
-- discovery pending, and retrying, for as long as its session lived.
SELECT CAST(EXISTS (
    SELECT 1
    FROM usage_bindings ub
    JOIN sessions s ON s.id = ub.session_id
    WHERE (s.is_terminated = 0 OR ub.state = 'finalizing')
      AND (
          ub.state IN ('discovering', 'active', 'finalizing')
          OR (ub.state = 'partial' AND ub.last_error_code = 'codex_source_budget_exceeded')
      )
      AND (
          ub.harness IN ('kimi', 'qwen')
          OR ub.state = 'discovering'
          OR ub.last_error_code = 'source_discovery_pending'
          OR (
              ub.harness = 'pi'
              AND NOT EXISTS (
                  SELECT 1
                  FROM usage_sources source
                  WHERE source.binding_id = ub.id
                    AND source.kind = 'pi_session'
              )
          )
          OR EXISTS (
              SELECT 1
              FROM usage_codex_pending_children pending
              WHERE pending.binding_id = ub.id
          )
          OR EXISTS (
              SELECT 1
              FROM usage_sources source
              WHERE source.binding_id = ub.id
                AND source.state = 'error'
                AND source.last_error_code IN ('artifact_missing', 'source_read_failed')
                AND source.id = (
                    SELECT latest.id
                    FROM usage_sources latest
                    WHERE latest.binding_id = source.binding_id
                      AND latest.artifact_path = source.artifact_path
                    ORDER BY latest.generation DESC, latest.id DESC
                    LIMIT 1
                )
          )
      )
) OR EXISTS (
    SELECT 1
    FROM sessions s
    WHERE s.is_terminated = 0
      AND s.activity_state <> 'exited'
      AND s.harness = 'pi'
      AND trim(s.agent_session_id) <> ''
      AND (
          trim(s.runtime_launch_id) = ''
          OR s.agent_session_id_launch_id = s.runtime_launch_id
      )
      AND NOT EXISTS (
          SELECT 1
          FROM usage_bindings ub
          WHERE ub.session_id = s.id
            AND ub.harness = 'pi'
      )
) AS INTEGER);

-- name: ListLatestRetiredCodexReplacementClaimsByPath :many
SELECT us.*
FROM usage_bindings ub
JOIN sessions s ON s.id = ub.session_id
JOIN usage_sources us ON us.id = (
    SELECT latest.id
    FROM usage_sources latest
    WHERE latest.binding_id = ub.id
      AND latest.artifact_path = sqlc.arg(artifact_path)
    ORDER BY latest.generation DESC, latest.id DESC
    LIMIT 1
)
WHERE us.kind = 'codex_rollout'
  AND us.state = 'complete'
  AND us.last_error_code = 'artifact_replaced'
  AND (s.is_terminated = 0 OR ub.state = 'finalizing')
ORDER BY us.binding_id, us.generation, us.id;

-- name: ListUsageDiscoveryBindings :many
SELECT ub.*
FROM usage_bindings ub
JOIN sessions s ON s.id = ub.session_id
WHERE (s.is_terminated = 0 OR ub.state = 'finalizing')
  AND (
      ub.state IN ('discovering', 'active', 'finalizing')
      OR (ub.state = 'partial' AND ub.last_error_code = 'codex_source_budget_exceeded')
  )
  AND (
      ub.harness IN ('claude-code', 'kimi', 'qwen')
      OR ub.state = 'discovering'
      OR ub.state = 'finalizing'
      OR ub.last_error_code = 'codex_source_budget_exceeded'
      OR ub.last_error_code = 'source_discovery_pending'
      OR (ub.harness = 'codex' AND NOT EXISTS (
          SELECT 1
          FROM usage_sources us
          WHERE us.binding_id = ub.id
            AND us.kind = 'codex_rollout'
      ))
      OR (ub.harness = 'pi' AND NOT EXISTS (
          SELECT 1
          FROM usage_sources us
          WHERE us.binding_id = ub.id
            AND us.kind = 'pi_session'
      ))
      OR EXISTS (
          SELECT 1
          FROM usage_sources us
          WHERE us.binding_id = ub.id
            AND (
                ub.harness = 'codex' AND us.kind = 'codex_rollout'
                OR ub.harness = 'pi' AND us.kind = 'pi_session'
            )
            AND us.state = 'error'
            AND us.last_error_code IN ('artifact_missing', 'source_read_failed')
      )
	  OR EXISTS (
	      SELECT 1
	      FROM usage_codex_pending_children
	      WHERE binding_id = ub.id
	  )
  )
  AND ub.id > sqlc.arg(after_id)
ORDER BY ub.id
LIMIT sqlc.arg(row_limit);

-- name: ListUsageBindingsForCodexParent :many
SELECT DISTINCT ub.*
FROM usage_bindings ub
JOIN sessions s ON s.id = ub.session_id
JOIN usage_sources parent ON parent.binding_id = ub.id
WHERE (s.is_terminated = 0 OR ub.state = 'finalizing')
  AND ub.harness = 'codex'
  AND (
      ub.state IN ('discovering', 'active', 'finalizing')
      OR (ub.state = 'partial' AND ub.last_error_code = 'codex_source_budget_exceeded')
  )
  AND parent.kind = 'codex_rollout'
  AND parent.native_session_id = sqlc.arg(parent_native_session_id)
  AND parent.id = (
      SELECT latest.id
      FROM usage_sources latest
      WHERE latest.binding_id = parent.binding_id
        AND latest.kind = 'codex_rollout'
        AND latest.native_session_id = parent.native_session_id
      ORDER BY latest.generation DESC, latest.id DESC
      LIMIT 1
  )
ORDER BY ub.updated_at, ub.id;

-- name: GetUsageSourceWithBindingAndSession :one
SELECT
    us.id AS source_id,
    us.binding_id,
    us.kind,
    us.native_session_id,
    us.subagent_id,
    us.artifact_path,
    us.file_identity,
    us.generation,
    us.byte_offset,
    us.parser_state_json,
    us.state AS source_state,
    us.failure_count,
    us.anomaly_count,
    us.next_retry_at,
    us.last_error_code AS source_last_error_code,
    us.updated_at AS source_updated_at,
    ub.session_id,
    ub.harness,
    ub.native_root_id,
    ub.initial_model_id,
    ub.provider_hint,
    ub.state AS binding_state
FROM usage_sources us
JOIN usage_bindings ub ON ub.id = us.binding_id
WHERE us.id = ?;

-- name: UpdateUsageSourceCursor :exec
UPDATE usage_sources SET
    byte_offset = ?,
    parser_state_json = ?,
    state = ?,
    failure_count = ?,
    anomaly_count = ?,
    next_retry_at = ?,
    last_error_code = ?,
    updated_at = ?
WHERE id = ?;

-- name: UpdateUsageSourceLifecycle :execrows
UPDATE usage_sources SET
    state = sqlc.arg(state),
    failure_count = COALESCE(sqlc.narg(failure_count), failure_count),
    last_error_code = sqlc.arg(last_error_code),
    next_retry_at = sqlc.narg(next_retry_at),
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id);

-- name: UpdateUsageBinding :execrows
-- Reconciliation re-asserts the same state on every pass, so a write that would
-- change neither the state nor the error code is skipped.
UPDATE usage_bindings SET
    state = CASE
        WHEN sqlc.arg(state) = '' THEN usage_bindings.state
        ELSE sqlc.arg(state)
    END,
    last_error_code = CASE
        WHEN usage_bindings.last_error_code = 'codex_source_budget_exceeded'
        THEN usage_bindings.last_error_code
        ELSE sqlc.arg(last_error_code)
    END,
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id)
  AND (
      (sqlc.arg(state) <> '' AND usage_bindings.state <> sqlc.arg(state))
      OR (usage_bindings.last_error_code <> 'codex_source_budget_exceeded'
          AND usage_bindings.last_error_code <> sqlc.arg(last_error_code))
  );

-- name: CompleteUsageBindingIfSettled :execrows
UPDATE usage_bindings
SET state = CASE
        WHEN usage_bindings.last_error_code = 'codex_source_budget_exceeded'
          OR EXISTS (
            SELECT 1
            FROM usage_sources
            WHERE usage_sources.binding_id = sqlc.arg(usage_binding_id)
              AND last_error_code <> 'artifact_replaced'
              AND (anomaly_count > 0 OR last_error_code <> '')
        ) THEN 'partial'
        ELSE 'complete'
    END,
    last_error_code = CASE
        WHEN usage_bindings.last_error_code = 'codex_source_budget_exceeded'
        THEN usage_bindings.last_error_code
        ELSE ''
    END,
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(usage_binding_id)
  AND state = 'finalizing'
  AND EXISTS (
      SELECT 1
      FROM usage_sources
      WHERE usage_sources.binding_id = sqlc.arg(usage_binding_id)
  )
  AND NOT EXISTS (
      SELECT 1
      FROM usage_sources
      WHERE usage_sources.binding_id = sqlc.arg(usage_binding_id)
        AND state <> 'complete'
	)
	AND (
	    usage_bindings.last_error_code = 'codex_source_budget_exceeded'
	    OR NOT EXISTS (
	        SELECT 1
	        FROM usage_codex_pending_children
	        WHERE binding_id = sqlc.arg(usage_binding_id)
	    )
	)
	AND NOT EXISTS (
	    SELECT 1
	    FROM usage_codex_source_discovery malformed
	    WHERE malformed.binding_id = sqlc.arg(usage_binding_id)
	      AND malformed.source_id = (
	          SELECT latest.id
	          FROM usage_sources latest
	          WHERE latest.binding_id = malformed.binding_id
	            AND latest.kind = 'codex_rollout'
	            AND latest.native_session_id = malformed.native_session_id
	          ORDER BY latest.generation DESC, latest.id DESC
	          LIMIT 1
	      )
	      AND malformed.has_mixed_child_types = 1
  );

-- name: GetModelUsageEventByKey :one
SELECT
    event.id, event.usage_source_id, event.provider_id, event.billing_provider_id,
    event.billing_provider_source, event.model_id, event.usage_measurement_kind,
    event.input_tokens, event.cached_input_tokens,
    event.uncached_input_tokens, event.output_tokens,
    event.provider_usage_json, event.created_at
FROM model_usage_events event
WHERE event.binding_id = ? AND event.source_event_key = ?;

-- name: InsertModelUsageEvent :one
INSERT INTO model_usage_events (
    binding_id, usage_source_id, provider_id, billing_provider_id,
    billing_provider_source, model_id, usage_measurement_kind,
    input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
    provider_usage_json, service_tier, provider_message_id,
    input_cost_nanos, cached_input_cost_nanos, output_cost_nanos,
    estimated_cost_nanos, pricing_version,
    source_event_key, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT DO NOTHING
RETURNING id;

-- name: RehomeOpenUsageEventToReplacementSource :execrows
-- A physically replaced transcript re-emits the same logical event under the
-- same stable key, so the replay deduplicates against the row the retired
-- generation left behind and the row keeps pointing at that generation. Repair
-- skips a source retired as artifact_replaced, and the replacement owns no row
-- for the event, so an attribution that never landed can never land.
--
-- Only an open attribution moves, and open means the same thing here as
-- everywhere else: unattributed, or attributed by inference and therefore still
-- replaceable. Leaving an inferred row on the retired generation would strand a
-- guess exactly where no observation can reach it. A row attributed by
-- observation stays put: it was collected under the generation it names, and
-- that is a fact about how it was observed rather than a stale pointer.
UPDATE model_usage_events
SET usage_source_id = sqlc.arg(usage_source_id)
WHERE model_usage_events.id = sqlc.arg(id)
  AND model_usage_events.usage_source_id = sqlc.arg(expected_usage_source_id)
  AND (model_usage_events.billing_provider_id IS NULL
       OR model_usage_events.billing_provider_source = 'inferred')
  AND EXISTS (
      SELECT 1
      FROM usage_sources replacement
      WHERE replacement.id = sqlc.arg(usage_source_id)
        AND replacement.binding_id = model_usage_events.binding_id
  );

-- name: PromoteInferredUsageEventToObserved :execrows
-- A later observation supersedes an inferred billing provider and every cost
-- derived from that inference. ApplyUsageChunk rehomes replacement-generation
-- rows before this statement, so the source guard also prevents promotion on a
UPDATE model_usage_events
SET billing_provider_id = sqlc.arg(billing_provider_id),
    billing_provider_source = 'observed',
    service_tier = COALESCE(service_tier, sqlc.narg(service_tier)),
    input_cost_nanos = sqlc.narg(input_cost_nanos),
    cached_input_cost_nanos = sqlc.narg(cached_input_cost_nanos),
    output_cost_nanos = sqlc.narg(output_cost_nanos),
    estimated_cost_nanos = sqlc.narg(estimated_cost_nanos),
    pricing_version = sqlc.arg(pricing_version)
WHERE id = sqlc.arg(id)
  AND usage_source_id = sqlc.arg(expected_usage_source_id)
  AND billing_provider_id = sqlc.arg(expected_billing_provider_id)
  AND billing_provider_source = 'inferred';

-- name: HasOpenUsageAttribution :one
-- Whether this source still owns an event a repair pass could finish. Cheaper
-- than listing them, and it is asked once per applied chunk on a routed
-- binding.
SELECT CAST(EXISTS (
    SELECT 1
    FROM model_usage_events
    WHERE model_usage_events.usage_source_id = ?
      AND (model_usage_events.billing_provider_id IS NULL
           OR model_usage_events.billing_provider_source = 'inferred')
) AS INTEGER);

-- name: EnrichModelUsageEventProviderUsage :execrows
-- Replaying a durable prefix can supply the bounded provider object for an event
-- stored before the capture existed. A captured object is never overwritten.
UPDATE model_usage_events
SET provider_usage_json = sqlc.arg(provider_usage_json)
WHERE id = sqlc.arg(id)
  AND provider_usage_json IS NULL;

-- name: TouchUsageBinding :exec
UPDATE usage_bindings SET updated_at = ? WHERE id = ?;

-- name: ListUsageCostCandidates :many
SELECT
    event.id,
    event.binding_id,
    event.provider_id,
    event.billing_provider_id,
    event.model_id,
    event.usage_measurement_kind,
    event.input_tokens,
    event.cached_input_tokens,
    event.uncached_input_tokens,
    event.output_tokens,
    event.provider_usage_json,
    event.service_tier,
    event.pricing_version,
    event.source_event_key
FROM model_usage_events event
WHERE event.billing_provider_id IS NOT NULL
  AND CASE lower(trim(event.billing_provider_id))
        WHEN 'z.ai' THEN 'zai'
        ELSE lower(trim(event.billing_provider_id))
  END = sqlc.arg(billing_provider_id)
  AND event.estimated_cost_nanos IS NULL
  AND event.pricing_version <> sqlc.arg(pricing_version)
  AND event.id > sqlc.arg(after_id)
ORDER BY event.id
LIMIT 256;

-- name: UpdateUsageCostCandidate :one
UPDATE model_usage_events
SET input_cost_nanos = sqlc.narg(input_cost_nanos),
    cached_input_cost_nanos = sqlc.narg(cached_input_cost_nanos),
    output_cost_nanos = sqlc.narg(output_cost_nanos),
    estimated_cost_nanos = sqlc.narg(estimated_cost_nanos),
    pricing_version = sqlc.arg(attempted_pricing_version)
WHERE id = sqlc.arg(id)
  AND binding_id = sqlc.arg(binding_id)
  AND billing_provider_id = sqlc.arg(expected_billing_provider_id)
  AND model_id = sqlc.arg(expected_model_id)
  AND usage_measurement_kind = sqlc.arg(expected_usage_measurement_kind)
  AND input_tokens IS sqlc.narg(expected_input_tokens)
  AND cached_input_tokens IS sqlc.narg(expected_cached_input_tokens)
  AND uncached_input_tokens IS sqlc.narg(expected_uncached_input_tokens)
  AND output_tokens IS sqlc.narg(expected_output_tokens)
  AND provider_usage_json IS sqlc.narg(expected_provider_usage_json)
  AND service_tier IS sqlc.narg(expected_service_tier)
  AND source_event_key = sqlc.arg(expected_source_event_key)
  AND pricing_version = sqlc.arg(expected_pricing_version)
  AND estimated_cost_nanos IS sqlc.narg(expected_estimated_cost_nanos)
  AND (estimated_cost_nanos IS NULL
       OR pricing_version LIKE 'ao-catalog:%'
       OR pricing_version LIKE 'ao-override:%')
RETURNING binding_id;

-- name: ListUsagePricedVersions :many
SELECT DISTINCT pricing_version
FROM model_usage_events
WHERE estimated_cost_nanos IS NOT NULL
  AND pricing_version >= sqlc.arg(version_from)
  AND pricing_version < sqlc.arg(version_to)
ORDER BY pricing_version;

-- name: ListUsageRepriceCandidates :many
SELECT sqlc.embed(event)
FROM model_usage_events event
WHERE event.pricing_version = sqlc.arg(pricing_version)
  AND event.estimated_cost_nanos IS NOT NULL
  AND event.id > sqlc.arg(after_id)
ORDER BY event.id
LIMIT 256;

-- name: ListUsageModelCostCandidates :many
SELECT sqlc.embed(event)
FROM model_usage_events event
WHERE event.model_id = sqlc.arg(model_id)
  AND (event.estimated_cost_nanos IS NULL
       OR event.pricing_version LIKE 'ao-catalog:%'
       OR event.pricing_version LIKE 'ao-override:%')
  AND event.id > sqlc.arg(after_id)
ORDER BY event.id
LIMIT 256;

-- name: ListUsageTierRepairSourceIDs :many
SELECT usage_source_id FROM usage_tier_repairs ORDER BY usage_source_id;

-- name: DeleteUsageTierRepair :exec
DELETE FROM usage_tier_repairs WHERE usage_source_id = ?;

-- name: SetUntieredUsageEventTier :execrows
UPDATE model_usage_events
SET service_tier = sqlc.arg(service_tier),
    input_cost_nanos = NULL,
    cached_input_cost_nanos = NULL,
    output_cost_nanos = NULL,
    estimated_cost_nanos = NULL,
    pricing_version = ''
WHERE binding_id = sqlc.arg(binding_id)
  AND source_event_key = sqlc.arg(source_event_key)
  AND service_tier IS NULL
  AND (estimated_cost_nanos IS NULL
       OR pricing_version LIKE 'ao-catalog:%'
       OR pricing_version LIKE 'ao-override:%');

-- name: ListUsagePriceOverrides :many
SELECT * FROM usage_price_overrides ORDER BY model_id;

-- name: DeleteUsagePriceOverrides :exec
DELETE FROM usage_price_overrides;

-- name: InsertUsagePriceOverride :exec
INSERT INTO usage_price_overrides (
    model_id, input_usd_per_mtok, output_usd_per_mtok,
    cache_read_usd_per_mtok, cache_write_usd_per_mtok, price_as, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?);

-- name: ListLegacyUsageSourceIDs :many
-- Open attribution: never attributed, or attributed only by inference and so
-- still replaceable by an observation. This is exactly what the partial index
-- idx_model_usage_events_open_attribution holds, so the sources are read from
-- that index alone. Every event's usage_source_id references usage_sources, so
-- no join is needed; with the join the planner left the partial index for the
-- full usage_source index once sqlite_stat1 existed.
SELECT DISTINCT mue.usage_source_id
FROM model_usage_events mue
WHERE mue.billing_provider_id IS NULL
   OR mue.billing_provider_source = 'inferred'
ORDER BY mue.usage_source_id;

-- name: ListUntimedUsageSourceIDs :many
SELECT DISTINCT usage_source_id
FROM model_usage_events
WHERE created_at IS NULL
ORDER BY usage_source_id;

-- name: SetUntimedUsageEventTime :execrows
UPDATE model_usage_events
SET created_at = sqlc.arg(created_at)
WHERE binding_id = sqlc.arg(binding_id)
  AND source_event_key = sqlc.arg(source_event_key)
  AND created_at IS NULL;

-- name: ListLegacyUsageEvents :many
SELECT
    event.id,
    event.binding_id,
    event.usage_source_id,
    event.provider_id,
    event.billing_provider_id,
    event.billing_provider_source,
    event.model_id,
    event.usage_measurement_kind,
    event.input_tokens,
    event.cached_input_tokens,
    event.uncached_input_tokens,
    event.output_tokens,
    event.provider_usage_json,
    event.pricing_version,
    event.source_event_key
FROM model_usage_events event
WHERE event.usage_source_id = sqlc.arg(usage_source_id)
  AND (event.billing_provider_id IS NULL OR event.billing_provider_source = 'inferred')
ORDER BY event.id;

-- name: UpdateLegacyUsageEvent :one
UPDATE model_usage_events
SET model_id = COALESCE(sqlc.narg(repaired_model_id), model_id),
    billing_provider_id = sqlc.arg(billing_provider_id),
    billing_provider_source = sqlc.arg(billing_provider_source),
    -- The reparse is the only way a pre-capture event can ever gain its bounded
    -- provider object, and it is exactly what makes the event priceable.
    provider_usage_json = sqlc.narg(provider_usage_json),
    service_tier = COALESCE(service_tier, sqlc.narg(service_tier)),
    input_cost_nanos = sqlc.narg(input_cost_nanos),
    cached_input_cost_nanos = sqlc.narg(cached_input_cost_nanos),
    output_cost_nanos = sqlc.narg(output_cost_nanos),
    estimated_cost_nanos = sqlc.narg(estimated_cost_nanos),
    pricing_version = sqlc.arg(pricing_version)
WHERE model_usage_events.id = sqlc.arg(id)
  AND model_usage_events.binding_id = sqlc.arg(binding_id)
  AND model_usage_events.usage_source_id = sqlc.arg(usage_source_id)
  -- Writable while the attribution is still open. An observation is final, so
  -- this can promote an inference exactly once and never revise an observation.
  AND (model_usage_events.billing_provider_id IS NULL
       OR model_usage_events.billing_provider_source = 'inferred')
  AND model_usage_events.billing_provider_id IS sqlc.narg(expected_billing_provider_id)
  AND model_usage_events.billing_provider_source IS sqlc.narg(expected_billing_provider_source)
  AND model_usage_events.provider_id = sqlc.arg(expected_provider_id)
  AND model_usage_events.model_id = sqlc.arg(expected_model_id)
  AND model_usage_events.usage_measurement_kind = sqlc.arg(expected_usage_measurement_kind)
  AND model_usage_events.input_tokens IS sqlc.narg(expected_input_tokens)
  AND model_usage_events.cached_input_tokens IS sqlc.narg(expected_cached_input_tokens)
  AND model_usage_events.uncached_input_tokens IS sqlc.narg(expected_uncached_input_tokens)
  AND model_usage_events.output_tokens IS sqlc.narg(expected_output_tokens)
  AND model_usage_events.provider_usage_json IS sqlc.narg(expected_provider_usage_json)
  AND model_usage_events.source_event_key = sqlc.arg(expected_source_event_key)
  AND model_usage_events.pricing_version = sqlc.arg(expected_pricing_version)
  AND EXISTS (
      SELECT 1
      FROM usage_sources source
      WHERE source.id = model_usage_events.usage_source_id
        AND source.file_identity = sqlc.arg(expected_file_identity)
        AND source.byte_offset = sqlc.arg(expected_byte_offset)
        AND source.parser_state_json = sqlc.arg(expected_parser_state_json)
        AND source.updated_at = sqlc.arg(expected_source_updated_at)
        AND (source.kind = 'agy_conversation'
             OR source.state <> 'complete'
             OR source.last_error_code <> 'artifact_replaced')
  )
RETURNING binding_id;

-- name: AggregateUsageBySessionHarnessModel :many
SELECT
    ub.harness,
    mue.model_id,
    CAST(COUNT(*) AS INTEGER) AS event_count,
    CAST(COALESCE(SUM(mue.input_tokens), 0) AS INTEGER) AS input_tokens,
    CAST(COUNT(mue.input_tokens) AS INTEGER) AS known_input_token_count,
    CAST(COALESCE(SUM(mue.cached_input_tokens), 0) AS INTEGER) AS cached_input_tokens,
    CAST(COUNT(mue.cached_input_tokens) AS INTEGER) AS known_cached_input_token_count,
    CAST(COALESCE(SUM(mue.uncached_input_tokens), 0) AS INTEGER) AS uncached_input_tokens,
    CAST(COUNT(mue.uncached_input_tokens) AS INTEGER) AS known_uncached_input_token_count,
    CAST(COALESCE(SUM(mue.output_tokens), 0) AS INTEGER) AS output_tokens,
    CAST(COUNT(mue.output_tokens) AS INTEGER) AS known_output_token_count,
    CAST(COUNT(mue.estimated_cost_nanos) AS INTEGER) AS priced_event_count,
    CAST(COALESCE(SUM(mue.estimated_cost_nanos), 0) AS INTEGER) AS priced_total_nanos,
    CAST(COUNT(CASE WHEN mue.billing_provider_source = 'observed' AND (
        mue.estimated_cost_nanos IS NOT NULL OR mue.input_cost_nanos IS NOT NULL OR
        mue.cached_input_cost_nanos IS NOT NULL OR mue.output_cost_nanos IS NOT NULL
    ) THEN 1 END) AS INTEGER) AS observed_cost_event_count,
    CAST(COUNT(CASE WHEN mue.billing_provider_source = 'inferred' AND (
        mue.estimated_cost_nanos IS NOT NULL OR mue.input_cost_nanos IS NOT NULL OR
        mue.cached_input_cost_nanos IS NOT NULL OR mue.output_cost_nanos IS NOT NULL
    ) THEN 1 END) AS INTEGER) AS inferred_cost_event_count,
    CAST(COUNT(mue.input_cost_nanos) AS INTEGER) AS known_input_count,
    CAST(COALESCE(SUM(mue.input_cost_nanos), 0) AS INTEGER) AS known_input_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.input_cost_nanos END), 0) AS INTEGER) AS unpriced_known_input_nanos,
    CAST(COUNT(mue.cached_input_cost_nanos) AS INTEGER) AS known_cached_input_count,
    CAST(COALESCE(SUM(mue.cached_input_cost_nanos), 0) AS INTEGER) AS known_cached_input_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.cached_input_cost_nanos END), 0) AS INTEGER) AS unpriced_known_cached_input_nanos,
    CAST(COUNT(mue.output_cost_nanos) AS INTEGER) AS known_output_count,
    CAST(COALESCE(SUM(mue.output_cost_nanos), 0) AS INTEGER) AS known_output_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.output_cost_nanos END), 0) AS INTEGER) AS unpriced_known_output_nanos
FROM model_usage_events mue
JOIN usage_bindings ub ON ub.id = mue.binding_id
WHERE ub.session_id = ?
-- Grouped by model alone. The billing provider is a pricing input, not a
-- product distinction: each event was already costed against its own provider's
-- rates, so summing across them is exact. Splitting on it only ever surfaced
-- AO's own attribution gaps as duplicate rows for one model.
GROUP BY ub.harness, mue.model_id
ORDER BY SUM(mue.input_tokens + mue.output_tokens) DESC, ub.harness, mue.model_id;

-- name: ListCompactSessionUsage :many
SELECT
    ub.session_id,
    CAST(COALESCE(SUM(mue.input_tokens) + SUM(mue.output_tokens), 0) AS INTEGER) AS processed_tokens,
    CAST(COUNT(mue.input_tokens) = COUNT(*) AND COUNT(mue.output_tokens) = COUNT(*) AS INTEGER) AS processed_tokens_known,
    CAST(COALESCE(integrity.incomplete, 0) AS INTEGER) AS incomplete,
    CAST(COUNT(*) AS INTEGER) AS event_count,
    CAST(COUNT(mue.estimated_cost_nanos) AS INTEGER) AS priced_event_count,
    CAST(COALESCE(SUM(mue.estimated_cost_nanos), 0) AS INTEGER) AS priced_total_nanos,
    CAST(COUNT(CASE WHEN mue.billing_provider_source = 'observed' AND (
        mue.estimated_cost_nanos IS NOT NULL OR mue.input_cost_nanos IS NOT NULL OR
        mue.cached_input_cost_nanos IS NOT NULL OR mue.output_cost_nanos IS NOT NULL
    ) THEN 1 END) AS INTEGER) AS observed_cost_event_count,
    CAST(COUNT(CASE WHEN mue.billing_provider_source = 'inferred' AND (
        mue.estimated_cost_nanos IS NOT NULL OR mue.input_cost_nanos IS NOT NULL OR
        mue.cached_input_cost_nanos IS NOT NULL OR mue.output_cost_nanos IS NOT NULL
    ) THEN 1 END) AS INTEGER) AS inferred_cost_event_count,
    CAST(COUNT(mue.input_cost_nanos) AS INTEGER) AS known_input_count,
    CAST(COALESCE(SUM(mue.input_cost_nanos), 0) AS INTEGER) AS known_input_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.input_cost_nanos END), 0) AS INTEGER) AS unpriced_known_input_nanos,
    CAST(COUNT(mue.cached_input_cost_nanos) AS INTEGER) AS known_cached_input_count,
    CAST(COALESCE(SUM(mue.cached_input_cost_nanos), 0) AS INTEGER) AS known_cached_input_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.cached_input_cost_nanos END), 0) AS INTEGER) AS unpriced_known_cached_input_nanos,
    CAST(COUNT(mue.output_cost_nanos) AS INTEGER) AS known_output_count,
    CAST(COALESCE(SUM(mue.output_cost_nanos), 0) AS INTEGER) AS known_output_nanos,
    CAST(COALESCE(SUM(CASE WHEN mue.estimated_cost_nanos IS NULL THEN mue.output_cost_nanos END), 0) AS INTEGER) AS unpriced_known_output_nanos
FROM model_usage_events mue
JOIN usage_bindings ub ON ub.id = mue.binding_id
JOIN sessions s ON s.id = ub.session_id
LEFT JOIN usage_session_integrity integrity ON integrity.session_id = ub.session_id
WHERE (sqlc.arg(project_id) = '' OR s.project_id = sqlc.arg(project_id))
GROUP BY ub.session_id, s.project_id, s.num, integrity.incomplete
ORDER BY s.project_id, s.num;

-- name: ListUsageReportEvents :many
SELECT
    model_usage_events.created_at,
    model_usage_events.provider_id,
    model_usage_events.billing_provider_id,
    model_usage_events.model_id,
    model_usage_events.service_tier,
    model_usage_events.cached_input_tokens,
    model_usage_events.uncached_input_tokens,
    model_usage_events.output_tokens,
    model_usage_events.input_cost_nanos,
    model_usage_events.cached_input_cost_nanos,
    model_usage_events.output_cost_nanos,
    model_usage_events.estimated_cost_nanos,
    CAST(COALESCE(CASE WHEN json_valid(model_usage_events.provider_usage_json) THEN
        CASE model_usage_events.provider_id
            WHEN 'anthropic' THEN COALESCE(
                json_extract(model_usage_events.provider_usage_json, '$.cache_creation_input_tokens'),
                json_extract(model_usage_events.provider_usage_json, '$.ao_derived_cache_write_input_tokens'))
            ELSE COALESCE(
                json_extract(model_usage_events.provider_usage_json, '$.last_token_usage.cache_write_input_tokens'),
                json_extract(model_usage_events.provider_usage_json, '$.ao_derived_cache_write_input_tokens'))
        END
    END, -1) AS INTEGER) AS cache_write_tokens,
    CAST(COALESCE(CASE WHEN model_usage_events.provider_id = 'anthropic' AND json_valid(model_usage_events.provider_usage_json)
        THEN COALESCE(
            json_extract(model_usage_events.provider_usage_json, '$.cache_creation.ephemeral_1h_input_tokens'),
            json_extract(model_usage_events.provider_usage_json, '$.ao_derived_cache_write_1h_input_tokens')) END, -1) AS INTEGER) AS cache_write_1h_tokens,
    usage_bindings.harness,
    usage_bindings.session_id,
    sessions.project_id,
    CAST(COALESCE(NULLIF(trim(sessions.display_name), ''), NULLIF(trim(sessions.issue_id), ''), sessions.id) AS TEXT) AS session_title
FROM model_usage_events
JOIN usage_bindings ON usage_bindings.id = model_usage_events.binding_id
JOIN sessions ON sessions.id = usage_bindings.session_id
WHERE model_usage_events.created_at IS NOT NULL
  AND model_usage_events.created_at >= sqlc.arg(since_utc)
  AND model_usage_events.created_at < sqlc.arg(until_utc)
ORDER BY model_usage_events.id;

-- name: InsertUsageDisposableSource :exec
INSERT OR IGNORE INTO usage_disposable_sources (
    source_id, had_conflict, cleanup_state, updated_at
) VALUES (?, 0, 'pending', ?);

-- name: GetUsageDisposableSource :one
SELECT source_id, had_conflict, cleanup_state, updated_at
FROM usage_disposable_sources
WHERE source_id = ?;

-- name: MarkUsageDisposableSourceConflict :execrows
UPDATE usage_disposable_sources
SET had_conflict = 1, cleanup_state = 'retained', updated_at = ?
WHERE source_id = ?;

-- name: UpdateUsageDisposableSourceState :execrows
UPDATE usage_disposable_sources
SET cleanup_state = ?, updated_at = ?
WHERE source_id = ? AND had_conflict = 0;

-- name: RestoreUsageSourceComplete :execrows
UPDATE usage_sources
SET state = 'complete', failure_count = 0, last_error_code = '', next_retry_at = NULL, updated_at = ?
WHERE id = ? AND (state <> 'complete' OR last_error_code <> '' OR failure_count <> 0 OR next_retry_at IS NOT NULL);

-- name: RetainDisposableUsageSourcesByPath :execrows
UPDATE usage_disposable_sources
SET cleanup_state = 'retained', updated_at = ?
WHERE cleanup_state = 'pending'
  AND had_conflict = 0
  AND source_id IN (
      SELECT id FROM usage_sources WHERE artifact_path = ?
  );

-- name: InsertUsageDisposableRetainedPath :exec
INSERT OR IGNORE INTO usage_disposable_retained_paths (artifact_path, updated_at)
VALUES (?, ?);

-- name: RetainDisposableUsageSourcesByNativeID :execrows
UPDATE usage_disposable_sources
SET cleanup_state = 'retained', updated_at = ?
WHERE cleanup_state = 'pending'
  AND had_conflict = 0
  AND source_id IN (
      SELECT us.id
      FROM usage_sources us
      JOIN usage_bindings ub ON ub.id = us.binding_id
      WHERE ub.harness = ? AND us.native_session_id = ?
  );

-- name: InsertUsageDisposableRetainedNativeID :exec
INSERT OR IGNORE INTO usage_disposable_retained_native_ids (harness, native_session_id, updated_at)
VALUES (?, ?, ?);

-- name: IsDisposableUsageBlocked :one
SELECT CAST(
    EXISTS (
        SELECT 1
        FROM usage_disposable_retained_paths r
        WHERE r.artifact_path = sqlc.arg(artifact_path)
    )
    OR EXISTS (
        SELECT 1
        FROM usage_disposable_retained_native_ids n
        WHERE n.harness = sqlc.arg(harness)
          AND n.native_session_id = sqlc.arg(native_session_id)
    )
    OR EXISTS (
        SELECT 1
        FROM usage_sources other
        WHERE other.artifact_path = sqlc.arg(artifact_path)
          AND other.id <> sqlc.arg(source_id)
    ) AS INTEGER
);

-- name: CanDeleteUsageDisposableSource :one
SELECT CAST(EXISTS (
    SELECT 1
    FROM usage_disposable_sources uds
    JOIN usage_sources us ON us.id = uds.source_id
    WHERE uds.source_id = sqlc.arg(source_id)
      AND us.artifact_path = sqlc.arg(artifact_path)
      AND uds.cleanup_state = 'pending'
      AND uds.had_conflict = 0
      AND NOT EXISTS (
          SELECT 1
          FROM usage_sources other
          WHERE other.artifact_path = sqlc.arg(artifact_path)
            AND other.id <> sqlc.arg(source_id)
      )
      AND NOT EXISTS (
          SELECT 1
          FROM usage_disposable_retained_paths r
          WHERE r.artifact_path = sqlc.arg(artifact_path)
      )
      AND NOT EXISTS (
          SELECT 1
          FROM usage_disposable_retained_native_ids n
          WHERE n.harness = 'claude-code'
            AND n.native_session_id = us.native_session_id
      )
) AS INTEGER);
