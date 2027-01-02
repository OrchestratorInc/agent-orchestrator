-- name: UpsertPR :exec
INSERT INTO pr (
    url, session_id, number, pr_state, review_decision, ci_state, mergeability, updated_at, state_changed_at,
    provider, host, repo, provider_id, source_branch, target_branch, head_sha, title,
    additions, deletions, changed_files, author, author_avatar_url, base_sha, merge_commit_sha,
    is_draft, is_merged, is_closed,
    provider_state, provider_mergeable, provider_merge_state_status, html_url,
    created_at_provider, updated_at_provider, merged_at_provider, closed_at_provider,
    metadata_hash, ci_hash, review_hash, observed_at, ci_observed_at, review_observed_at, review_partial,
    head_from_fork, head_is_default_branch, merge_queue_required, merge_queue_entry, auto_inject_ci, auto_inject_conflicts
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
    COALESCE((SELECT s.auto_inject_ci FROM sessions AS s WHERE s.id = ?), TRUE),
    COALESCE((SELECT c.auto_inject_conflicts FROM sessions AS c WHERE c.id = ?), TRUE))
ON CONFLICT (url) DO UPDATE SET
    number = excluded.number,
    -- A successful merge is authoritative and irreversible. A poll that
    -- fetched the old open state before that merge must not roll it back.
    state_changed_at = CASE
        WHEN pr.pr_state = 'merged' AND excluded.pr_state != 'merged' THEN pr.state_changed_at
        WHEN pr.pr_state != excluded.pr_state THEN
            CASE
                WHEN excluded.pr_state = 'merged' THEN COALESCE(excluded.merged_at_provider, excluded.updated_at_provider, excluded.observed_at, excluded.updated_at)
                WHEN excluded.pr_state = 'closed' THEN COALESCE(excluded.closed_at_provider, excluded.updated_at_provider, excluded.observed_at, excluded.updated_at)
                ELSE COALESCE(excluded.updated_at_provider, excluded.observed_at, excluded.updated_at)
            END
        WHEN pr.state_changed_at IS NULL THEN excluded.state_changed_at
        ELSE pr.state_changed_at
    END,
    pr_state = CASE WHEN pr.pr_state = 'merged' THEN 'merged' ELSE excluded.pr_state END,
    review_decision = excluded.review_decision,
    ci_state = excluded.ci_state,
    mergeability = excluded.mergeability,
    updated_at = CASE WHEN pr.pr_state = 'merged' AND excluded.pr_state != 'merged' THEN pr.updated_at ELSE excluded.updated_at END,
    provider = excluded.provider,
    host = excluded.host,
    repo = excluded.repo,
    provider_id = CASE WHEN excluded.provider_id != '' THEN excluded.provider_id ELSE pr.provider_id END,
    source_branch = excluded.source_branch,
    target_branch = excluded.target_branch,
    head_from_fork = excluded.head_from_fork,
    head_is_default_branch = excluded.head_is_default_branch,
    head_sha = excluded.head_sha,
    title = excluded.title,
    additions = excluded.additions,
    deletions = excluded.deletions,
    changed_files = excluded.changed_files,
    author = excluded.author,
    author_avatar_url = excluded.author_avatar_url,
    base_sha = excluded.base_sha,
    merge_commit_sha = CASE
        WHEN pr.pr_state = 'merged' AND excluded.merge_commit_sha = '' THEN pr.merge_commit_sha
        ELSE excluded.merge_commit_sha
    END,
    is_draft = CASE WHEN pr.pr_state = 'merged' THEN FALSE ELSE excluded.is_draft END,
    is_merged = CASE WHEN pr.pr_state = 'merged' THEN TRUE ELSE excluded.is_merged END,
    is_closed = CASE WHEN pr.pr_state = 'merged' THEN FALSE ELSE excluded.is_closed END,
    provider_state = excluded.provider_state,
    provider_mergeable = excluded.provider_mergeable,
    provider_merge_state_status = excluded.provider_merge_state_status,
    html_url = excluded.html_url,
    created_at_provider = excluded.created_at_provider,
    updated_at_provider = excluded.updated_at_provider,
    merged_at_provider = excluded.merged_at_provider,
    closed_at_provider = excluded.closed_at_provider,
    metadata_hash = excluded.metadata_hash,
    ci_hash = excluded.ci_hash,
    review_hash = excluded.review_hash,
    observed_at = CASE WHEN pr.pr_state = 'merged' AND excluded.pr_state != 'merged' THEN pr.observed_at ELSE excluded.observed_at END,
    ci_observed_at = excluded.ci_observed_at,
    -- The review completeness pair travels together: a writer that did not
    -- fetch review threads passes a NULL review_observed_at, and must keep the
    -- stored pair untouched instead of manufacturing a complete-looking
    -- observation (NULL timestamp, stale certainty kept).
    review_observed_at = COALESCE(excluded.review_observed_at, pr.review_observed_at),
    review_partial = CASE
        WHEN excluded.review_observed_at IS NULL THEN pr.review_partial
        ELSE excluded.review_partial
    END,
    merge_queue_required = excluded.merge_queue_required,
    -- A merged PR has left the queue, whatever an older poll read.
    merge_queue_entry = CASE WHEN pr.pr_state = 'merged' THEN '' ELSE excluded.merge_queue_entry END;

-- name: UpsertLegacyPR :exec
INSERT INTO pr (
    url, session_id, number, pr_state, review_decision, ci_state, mergeability, updated_at, state_changed_at,
    is_draft, is_merged, is_closed, review_observed_at, review_partial, auto_inject_ci, auto_inject_conflicts
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
    COALESCE((SELECT s.auto_inject_ci FROM sessions AS s WHERE s.id = ?), TRUE),
    COALESCE((SELECT c.auto_inject_conflicts FROM sessions AS c WHERE c.id = ?), TRUE))
ON CONFLICT (url) DO UPDATE SET
    number = excluded.number,
    -- Keep legacy writers from regressing the same irreversible transition.
    state_changed_at = CASE
        WHEN pr.pr_state = 'merged' AND excluded.pr_state != 'merged' THEN pr.state_changed_at
        WHEN pr.pr_state != excluded.pr_state THEN excluded.updated_at
        WHEN pr.state_changed_at IS NULL THEN excluded.state_changed_at
        ELSE pr.state_changed_at
    END,
    pr_state = CASE WHEN pr.pr_state = 'merged' THEN 'merged' ELSE excluded.pr_state END,
    review_decision = excluded.review_decision,
    ci_state = excluded.ci_state,
    mergeability = excluded.mergeability,
    updated_at = CASE WHEN pr.pr_state = 'merged' AND excluded.pr_state != 'merged' THEN pr.updated_at ELSE excluded.updated_at END,
    is_draft = CASE WHEN pr.pr_state = 'merged' THEN FALSE ELSE excluded.is_draft END,
    is_merged = CASE WHEN pr.pr_state = 'merged' THEN TRUE ELSE excluded.is_merged END,
    is_closed = CASE WHEN pr.pr_state = 'merged' THEN FALSE ELSE excluded.is_closed END,
    -- Same completeness-pair contract as UpsertPR: a writer without a review
    -- observation (NULL timestamp) keeps the stored pair.
    review_observed_at = COALESCE(excluded.review_observed_at, pr.review_observed_at),
    review_partial = CASE
        WHEN excluded.review_observed_at IS NULL THEN pr.review_partial
        ELSE excluded.review_partial
    END;

-- name: GetPR :one
SELECT * FROM pr WHERE url = ?;

-- name: GetPRByNumber :one
-- /prs/{id} carries the provider pull-request number. Numbers can repeat
-- across tracked repositories, so prefer an active row and then the newest
-- observation when choosing the path target.
SELECT * FROM pr
WHERE number = ?
ORDER BY
    CASE WHEN pr_state NOT IN ('merged', 'closed') THEN 0 ELSE 1 END,
    updated_at DESC
LIMIT 1;

-- name: CountActivePRsByNumber :one
SELECT COUNT(*)
FROM pr
WHERE number = ? AND pr_state NOT IN ('merged', 'closed');

-- name: GetPRByURLOrAlias :one
SELECT pr.*
FROM pr
WHERE pr.url = COALESCE(
    (SELECT canonical_url FROM pr_url_alias WHERE alias_url = sqlc.arg(url)),
    sqlc.arg(url)
);

-- name: GetPRByProviderIdentity :one
SELECT *
FROM pr
WHERE provider = sqlc.arg(provider)
  AND host = sqlc.arg(host)
  AND provider_id = sqlc.arg(provider_id)
  AND provider_id != '';

-- name: ClearPRProviderIdentity :exec
UPDATE pr SET provider_id = '' WHERE url = ?;

-- name: DeletePRByURL :exec
DELETE FROM pr WHERE url = ?;

-- name: DeletePRAlias :exec
DELETE FROM pr_url_alias WHERE alias_url = ?;

-- name: RepointPRAliases :exec
UPDATE pr_url_alias
SET canonical_url = sqlc.arg(canonical_url)
WHERE canonical_url = sqlc.arg(previous_url);

-- name: UpsertPRAlias :exec
INSERT INTO pr_url_alias(alias_url, canonical_url)
VALUES (sqlc.arg(alias_url), sqlc.arg(canonical_url))
ON CONFLICT(alias_url) DO UPDATE SET canonical_url = excluded.canonical_url;

-- name: UpsertRepositoryRename :exec
INSERT INTO repository_renames(host, old_name, name)
VALUES (sqlc.arg(host), sqlc.arg(old_name), sqlc.arg(name))
ON CONFLICT(host, old_name) DO UPDATE SET name = excluded.name;

-- name: ListRepositoryRenames :many
SELECT host, old_name, name FROM repository_renames;

-- name: MovePRAliasChecks :exec
UPDATE OR IGNORE pr_checks SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: DeletePRAliasChecks :exec
DELETE FROM pr_checks WHERE pr_url = ?;

-- name: MovePRAliasReviews :exec
UPDATE OR IGNORE pr_reviews SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: DeletePRAliasReviews :exec
DELETE FROM pr_reviews WHERE pr_url = ?;

-- name: MovePRAliasReviewThreads :exec
UPDATE OR IGNORE pr_review_threads SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: DeletePRAliasReviewThreads :exec
DELETE FROM pr_review_threads WHERE pr_url = ?;

-- name: MovePRAliasComments :exec
UPDATE OR IGNORE pr_comment SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: DeletePRAliasComments :exec
DELETE FROM pr_comment WHERE pr_url = ?;

-- Preserve both notification records when their open-dedupe keys collide:
-- the canonical notification stays open and the older alias notification
-- becomes resolved history before its URL is updated.
-- name: ResolveConflictingPRAliasNotifications :exec
UPDATE notifications
SET status = 'read', resolved_at = COALESCE(notifications.resolved_at, notifications.created_at)
WHERE notifications.pr_url = sqlc.arg(previous_url)
  AND (notifications.status = 'unread' OR notifications.resolved_at IS NULL)
  AND EXISTS (
      SELECT 1 FROM notifications AS current
      WHERE current.pr_url = sqlc.arg(canonical_url)
        AND current.session_id = notifications.session_id
        AND current.type = notifications.type
        AND (current.status = 'unread' OR current.resolved_at IS NULL)
  );

-- name: MovePRAliasNotifications :exec
UPDATE notifications SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: MovePRAliasReviewState :exec
UPDATE review SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: MovePRAliasReviewRuns :exec
UPDATE OR IGNORE review_run SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- Rows left on the previous URL collided with the canonical review-run
-- idempotency key and therefore represent the same logical review pass.
-- name: DeletePRAliasReviewRuns :exec
DELETE FROM review_run WHERE pr_url = ?;

-- name: ListPRsBySession :many
SELECT * FROM pr
WHERE pr.session_id = ?
ORDER BY updated_at DESC;

-- name: GetPRLastNudgeSignature :one
SELECT last_nudge_signature FROM pr WHERE url = ?;

-- name: UpdatePRLastNudgeSignature :exec
UPDATE pr SET last_nudge_signature = ? WHERE url = ?;

-- name: SetPRAutoFixBySession :exec
UPDATE pr SET
    auto_inject_ci = COALESCE(CAST(sqlc.narg(auto_inject_ci) AS BOOLEAN), auto_inject_ci),
    auto_inject_conflicts = COALESCE(CAST(sqlc.narg(auto_inject_conflicts) AS BOOLEAN), auto_inject_conflicts)
WHERE session_id = sqlc.arg(session_id);

-- name: GetDisplayPRFactsBySession :one
SELECT
    pr.url,
    pr.number,
    pr.pr_state,
    pr.review_decision,
    pr.ci_state,
    pr.mergeability,
    pr.head_sha,
    pr.updated_at,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
          AND NOT EXISTS (
              SELECT 1
              FROM review_run
              WHERE pr_comment.review_id != ''
                AND review_run.github_review_id != ''
                AND review_run.github_review_id = pr_comment.review_id
          )
    ) AS external_comments,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
    ) AS review_comments
FROM pr
WHERE pr.session_id = ?
ORDER BY
    CASE WHEN pr.pr_state NOT IN ('merged', 'closed') THEN 0 ELSE 1 END,
    pr.updated_at DESC
LIMIT 1;

-- name: ListPRFactsBySession :many
-- All PR snapshots for a session (every state), with source/target branch for
-- stack derivation, the unresolved-comment flag, and the human review verdicts
-- AO did not author. The status aggregator filters open vs merged/closed in Go
-- and derives stacks from the branches; the Kanban reducer needs the
-- AO/external split because the aggregate review_decision mixes both sources.
WITH current_pr AS (
    SELECT url, head_sha
    FROM pr
    WHERE pr.session_id = sqlc.arg(session_id)
),
effective_changes_request AS (
    -- A later submitted verdict from the same author supersedes a request,
    -- including when the author is a bot or the later verdict targets a new head.
    SELECT r.pr_url, r.target_sha
    FROM pr_reviews r
    JOIN current_pr ON current_pr.url = r.pr_url
    WHERE r.state = 'changes_requested'
      AND NOT EXISTS (
          SELECT 1 FROM pr_reviews newer
          WHERE newer.pr_url = r.pr_url
            AND newer.author = r.author
            AND newer.state IN ('approved', 'changes_requested')
            AND (newer.submitted_at > r.submitted_at
                 OR (newer.submitted_at = r.submitted_at AND newer.review_id > r.review_id))
      )
),
eligible_external_review AS (
    -- Each human reviewer's CURRENT verdict on the PR's current head. Reviews
    -- for an older explicit target_sha are stale and must not drive current
    -- readiness. Empty target_sha is kept as a compatibility fallback for
    -- older provider rows that did not record which head they reviewed.
    SELECT pr_reviews.pr_url, pr_reviews.author, pr_reviews.review_id, pr_reviews.state, pr_reviews.submitted_at
    FROM pr_reviews
    JOIN current_pr ON current_pr.url = pr_reviews.pr_url
    WHERE pr_reviews.is_bot = 0
      AND pr_reviews.state IN ('approved', 'changes_requested')
      AND (pr_reviews.target_sha = '' OR pr_reviews.target_sha = current_pr.head_sha)
      AND NOT EXISTS (
          SELECT 1
          FROM review_run
          WHERE review_run.github_review_id != ''
            AND review_run.github_review_id = pr_reviews.review_id
      )
),
external_review AS (
    -- Keep this query body ASCII. A multi-byte character anywhere in it makes
    -- sqlc 1.31 truncate the tail of the generated SQL by the extra byte count
    -- (an em dash here silently cut `DESC` to `DE`), the same class of parser
    -- bug documented in queries/sessions.sql and queries/changelog.sql.
    SELECT eligible_external_review.pr_url, eligible_external_review.state
    FROM eligible_external_review
    WHERE NOT EXISTS (
        SELECT 1
        FROM eligible_external_review newer
        WHERE newer.pr_url = eligible_external_review.pr_url
          AND newer.author = eligible_external_review.author
          AND (
              newer.submitted_at > eligible_external_review.submitted_at
              OR (newer.submitted_at = eligible_external_review.submitted_at AND newer.review_id > eligible_external_review.review_id)
          )
    )
)
SELECT
    pr.session_id,
    pr.url,
    pr.number,
    pr.pr_state,
    pr.review_decision,
    pr.ci_state,
    pr.mergeability,
    pr.source_branch,
    pr.target_branch,
    pr.host,
    pr.repo,
    pr.head_sha,
    pr.updated_at,
    pr.state_changed_at,
    pr.ci_observed_at,
    last_review.submitted_at AS last_review_at,
    pr.title,
    pr.additions,
    pr.deletions,
    pr.changed_files,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
          AND NOT EXISTS (
              SELECT 1
              FROM review_run
              WHERE pr_comment.review_id != ''
                AND review_run.github_review_id != ''
                AND review_run.github_review_id = pr_comment.review_id
          )
    ) AS external_comments,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
    ) AS review_comments,
    -- Any unresolved review thread, whoever wrote it: a bot's open thread
    -- still blocks the merge and still needs a decision.
    EXISTS (
        SELECT 1
        FROM pr_review_threads
        WHERE pr_review_threads.pr_url = pr.url
          AND pr_review_threads.resolved = 0
    ) AS unresolved_threads,
    -- An unresolved review thread the agent has not answered: its newest
    -- comment is not the PR author's, the account the agent posts with.
    EXISTS (
        SELECT 1
        FROM pr_review_threads t
        WHERE t.pr_url = pr.url
          AND t.resolved = 0
          AND NOT EXISTS (
              SELECT 1
              FROM pr_comment c
              WHERE c.pr_url = t.pr_url
                AND c.thread_id = t.thread_id
                AND pr.author != ''
                AND lower(c.author) = lower(pr.author)
                AND NOT EXISTS (
                    SELECT 1
                    FROM pr_comment later
                    WHERE later.pr_url = c.pr_url
                      AND later.thread_id = c.thread_id
                      AND later.created_at > c.created_at
                )
          )
    ) AS threads_awaiting_agent,
    -- A check is recorded for the PR's current head. Without one the rollup
    -- is empty, which is how a repository with no checks reads; a cancelled
    -- run still lists its checks. Checks of earlier heads are kept, so they
    -- are left out here, as the merge action reads only the head's.
    EXISTS (
        SELECT 1
        FROM pr_checks
        WHERE pr_checks.pr_url = pr.url
          AND (pr.head_sha = '' OR pr_checks.commit_hash = pr.head_sha)
    ) AS has_checks,
    -- Lifecycle's nudge record (domain.NudgeLog): when the agent was told
    -- about the conflict on the current head.
    pr.last_nudge_signature,
    EXISTS (
        SELECT 1
        FROM external_review
        WHERE external_review.pr_url = pr.url
          AND external_review.state = 'approved'
    ) AS external_approved,
    EXISTS (
        SELECT 1
        FROM external_review
        WHERE external_review.pr_url = pr.url
          AND external_review.state = 'changes_requested'
    ) AS external_changes_requested,
    -- Clear an aggregate GitHub request only with proof on an older head.
    -- Bot and unknown-SHA current requests make that proof inconclusive.
    CAST((pr.provider = 'github' AND pr.head_sha != ''
      AND (EXISTS (
          SELECT 1 FROM effective_changes_request old_request
          WHERE old_request.pr_url = pr.url
            AND old_request.target_sha != ''
            AND old_request.target_sha != pr.head_sha
      ) OR EXISTS (
          SELECT 1 FROM review_run old_request
          WHERE old_request.pr_url = pr.url
            AND old_request.verdict = 'changes_requested'
            AND old_request.github_review_id != ''
            AND old_request.target_sha != ''
            AND old_request.target_sha != pr.head_sha
            AND NOT EXISTS (
                SELECT 1 FROM review_run newer
                WHERE newer.pr_url = old_request.pr_url
                  AND newer.harness = old_request.harness
                  AND newer.verdict IN ('approved', 'changes_requested')
                  AND (newer.created_at > old_request.created_at
                       OR (newer.created_at = old_request.created_at AND newer.id > old_request.id))
            )
      ))
      AND NOT EXISTS (
          SELECT 1 FROM effective_changes_request current_request
          WHERE current_request.pr_url = pr.url
            AND (current_request.target_sha = '' OR current_request.target_sha = pr.head_sha)
      )) AS INTEGER) AS stale_changes_requested,
    -- The open PR whose source branch this PR targets, in any session, as
    -- {"number","url","session"} JSON ('' when none), so a PR stacked on it is
    -- not read as ready to merge and its card can link the PR and its session. A PR whose source and
    -- target branch are the same (a fork PR opened from its own main) can
    -- never be a parent, and neither can one whose head is a fork's branch
    -- (its name says nothing about this repository's branches) or the
    -- repository's default branch (a main -> release sync PR would otherwise
    -- parent every PR into main). Only a parent the SCM observer still polls
    -- counts: an archived session's or project's PR keeps whatever state it
    -- had when polling stopped, so its "open" may be long stale.
    CAST(COALESCE((
        SELECT json_object('number', parent.number, 'url', parent.url, 'session', parent.session_id)
        FROM pr parent
        JOIN sessions parent_session ON parent_session.id = parent.session_id
        JOIN projects parent_project ON parent_project.id = parent_session.project_id
        WHERE parent.source_branch = pr.target_branch
          AND parent.repo = pr.repo COLLATE NOCASE
          AND parent.host = pr.host
          AND pr.target_branch != ''
          AND pr.repo != ''
          AND parent.source_branch != parent.target_branch
          AND parent.head_from_fork = FALSE
          AND parent.head_is_default_branch = FALSE
          AND parent.url != pr.url
          AND parent.pr_state IN ('open', 'draft')
          AND parent_session.is_terminated = 0
          AND parent_project.archived_at IS NULL
        ORDER BY parent.updated_at DESC
        LIMIT 1
    ), '') AS TEXT) AS stack_parent,
    -- An open PR's head-commit checks by where they stand.
    CAST((
        SELECT json_object(
            'passed', COUNT(CASE WHEN pr_checks.status = 'passed' THEN 1 END),
            'failed', COUNT(CASE WHEN pr_checks.status = 'failed' THEN 1 END),
            'running', COUNT(CASE WHEN pr_checks.status IN ('unknown', 'queued', 'in_progress') THEN 1 END),
            'skipped', COUNT(CASE WHEN pr_checks.status = 'skipped' THEN 1 END),
            'cancelled', COUNT(CASE WHEN pr_checks.status = 'cancelled' THEN 1 END)
        )
        FROM pr_checks
        WHERE pr.pr_state = 'open'
          AND pr_checks.pr_url = pr.url
          AND (pr.head_sha = '' OR pr_checks.commit_hash = '' OR pr_checks.commit_hash = pr.head_sha COLLATE NOCASE)
    ) AS TEXT) AS head_checks
FROM pr
LEFT JOIN pr_reviews last_review ON last_review.pr_url = pr.url
    -- The newest review by provider submission time, so re-fetching a review
    -- does not move it.
    AND NOT EXISTS (
        SELECT 1
        FROM pr_reviews newer_review
        WHERE newer_review.pr_url = last_review.pr_url
          AND (
              newer_review.submitted_at > last_review.submitted_at
              OR (newer_review.submitted_at = last_review.submitted_at AND newer_review.review_id > last_review.review_id)
          )
    )
WHERE pr.session_id = sqlc.arg(session_id)
ORDER BY pr.updated_at DESC;

-- name: ListPRFactsBySessions :many
-- Batch form of ListPRFactsBySession for board/session-list reads. The JSON
-- array of session ids keeps the list path bounded instead of issuing one PR
-- query per card.
WITH wanted_session AS (
    SELECT CAST(j.value AS TEXT) AS session_id
    FROM json_each(?) AS j
),
current_pr AS (
    SELECT pr.session_id, pr.url, pr.head_sha
    FROM pr
    JOIN wanted_session ON wanted_session.session_id = pr.session_id
),
effective_changes_request AS (
    SELECT r.pr_url, r.target_sha
    FROM pr_reviews r
    JOIN current_pr ON current_pr.url = r.pr_url
    WHERE r.state = 'changes_requested'
      AND NOT EXISTS (
          SELECT 1 FROM pr_reviews newer
          WHERE newer.pr_url = r.pr_url
            AND newer.author = r.author
            AND newer.state IN ('approved', 'changes_requested')
            AND (newer.submitted_at > r.submitted_at
                 OR (newer.submitted_at = r.submitted_at AND newer.review_id > r.review_id))
      )
),
eligible_external_review AS (
    -- Each human reviewer's CURRENT verdict on the PR's current head. Reviews
    -- for an older explicit target_sha are stale and must not drive current
    -- readiness. Empty target_sha is kept as a compatibility fallback for
    -- older provider rows that did not record which head they reviewed.
    SELECT current_pr.session_id, pr_reviews.pr_url, pr_reviews.author, pr_reviews.review_id, pr_reviews.state, pr_reviews.submitted_at
    FROM pr_reviews
    JOIN current_pr ON current_pr.url = pr_reviews.pr_url
    WHERE pr_reviews.is_bot = 0
      AND pr_reviews.state IN ('approved', 'changes_requested')
      AND (pr_reviews.target_sha = '' OR pr_reviews.target_sha = current_pr.head_sha)
      AND NOT EXISTS (
          SELECT 1
          FROM review_run
          WHERE review_run.github_review_id != ''
            AND review_run.github_review_id = pr_reviews.review_id
      )
),
external_review AS (
    -- Keep this query body ASCII. A multi-byte character anywhere in it makes
    -- sqlc 1.31 truncate the tail of the generated SQL by the extra byte count
    -- (an em dash here silently cut `DESC` to `DE`), the same class of parser
    -- bug documented in queries/sessions.sql and queries/changelog.sql.
    SELECT
        eligible_external_review.session_id,
        eligible_external_review.pr_url,
        eligible_external_review.state
    FROM eligible_external_review
    WHERE NOT EXISTS (
        SELECT 1
        FROM eligible_external_review newer
        WHERE newer.pr_url = eligible_external_review.pr_url
          AND newer.author = eligible_external_review.author
          AND (
              newer.submitted_at > eligible_external_review.submitted_at
              OR (newer.submitted_at = eligible_external_review.submitted_at AND newer.review_id > eligible_external_review.review_id)
          )
    )
)
SELECT
    pr.session_id,
    pr.url,
    pr.number,
    pr.pr_state,
    pr.review_decision,
    pr.ci_state,
    pr.mergeability,
    pr.source_branch,
    pr.target_branch,
    pr.host,
    pr.repo,
    pr.head_sha,
    pr.updated_at,
    pr.state_changed_at,
    pr.ci_observed_at,
    last_review.submitted_at AS last_review_at,
    pr.title,
    pr.additions,
    pr.deletions,
    pr.changed_files,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
          AND NOT EXISTS (
              SELECT 1
              FROM review_run
              WHERE pr_comment.review_id != ''
                AND review_run.github_review_id != ''
                AND review_run.github_review_id = pr_comment.review_id
          )
    ) AS external_comments,
    EXISTS (
        SELECT 1
        FROM pr_comment
        WHERE pr_comment.pr_url = pr.url
          AND pr_comment.resolved = 0
          AND pr_comment.is_bot = 0
    ) AS review_comments,
    -- Any unresolved review thread, whoever wrote it: a bot's open thread
    -- still blocks the merge and still needs a decision.
    EXISTS (
        SELECT 1
        FROM pr_review_threads
        WHERE pr_review_threads.pr_url = pr.url
          AND pr_review_threads.resolved = 0
    ) AS unresolved_threads,
    -- An unresolved review thread the agent has not answered: its newest
    -- comment is not the PR author's, the account the agent posts with.
    EXISTS (
        SELECT 1
        FROM pr_review_threads t
        WHERE t.pr_url = pr.url
          AND t.resolved = 0
          AND NOT EXISTS (
              SELECT 1
              FROM pr_comment c
              WHERE c.pr_url = t.pr_url
                AND c.thread_id = t.thread_id
                AND pr.author != ''
                AND lower(c.author) = lower(pr.author)
                AND NOT EXISTS (
                    SELECT 1
                    FROM pr_comment later
                    WHERE later.pr_url = c.pr_url
                      AND later.thread_id = c.thread_id
                      AND later.created_at > c.created_at
                )
          )
    ) AS threads_awaiting_agent,
    -- A check is recorded for the PR's current head. Without one the rollup
    -- is empty, which is how a repository with no checks reads; a cancelled
    -- run still lists its checks. Checks of earlier heads are kept, so they
    -- are left out here, as the merge action reads only the head's.
    EXISTS (
        SELECT 1
        FROM pr_checks
        WHERE pr_checks.pr_url = pr.url
          AND (pr.head_sha = '' OR pr_checks.commit_hash = pr.head_sha)
    ) AS has_checks,
    -- Lifecycle's nudge record (domain.NudgeLog): when the agent was told
    -- about the conflict on the current head.
    pr.last_nudge_signature,
    EXISTS (
        SELECT 1
        FROM external_review
        WHERE external_review.pr_url = pr.url
          AND external_review.session_id = pr.session_id
          AND external_review.state = 'approved'
    ) AS external_approved,
    EXISTS (
        SELECT 1
        FROM external_review
        WHERE external_review.pr_url = pr.url
          AND external_review.session_id = pr.session_id
          AND external_review.state = 'changes_requested'
    ) AS external_changes_requested,
    -- The batch read uses the same positive stale-head proof as the detail read.
    CAST((pr.provider = 'github' AND pr.head_sha != ''
      AND (EXISTS (
          SELECT 1 FROM effective_changes_request old_request
          WHERE old_request.pr_url = pr.url
            AND old_request.target_sha != ''
            AND old_request.target_sha != pr.head_sha
      ) OR EXISTS (
          SELECT 1 FROM review_run old_request
          WHERE old_request.pr_url = pr.url
            AND old_request.verdict = 'changes_requested'
            AND old_request.github_review_id != ''
            AND old_request.target_sha != ''
            AND old_request.target_sha != pr.head_sha
            AND NOT EXISTS (
                SELECT 1 FROM review_run newer
                WHERE newer.pr_url = old_request.pr_url
                  AND newer.harness = old_request.harness
                  AND newer.verdict IN ('approved', 'changes_requested')
                  AND (newer.created_at > old_request.created_at
                       OR (newer.created_at = old_request.created_at AND newer.id > old_request.id))
            )
      ))
      AND NOT EXISTS (
          SELECT 1 FROM effective_changes_request current_request
          WHERE current_request.pr_url = pr.url
            AND (current_request.target_sha = '' OR current_request.target_sha = pr.head_sha)
      )) AS INTEGER) AS stale_changes_requested,
    -- The open PR whose source branch this PR targets, in any session, as
    -- {"number","url","session"} JSON ('' when none), so a PR stacked on it is
    -- not read as ready to merge and its card can link the PR and its session. A PR whose source and
    -- target branch are the same (a fork PR opened from its own main) can
    -- never be a parent, and neither can one whose head is a fork's branch
    -- (its name says nothing about this repository's branches) or the
    -- repository's default branch (a main -> release sync PR would otherwise
    -- parent every PR into main). Only a parent the SCM observer still polls
    -- counts: an archived session's or project's PR keeps whatever state it
    -- had when polling stopped, so its "open" may be long stale.
    CAST(COALESCE((
        SELECT json_object('number', parent.number, 'url', parent.url, 'session', parent.session_id)
        FROM pr parent
        JOIN sessions parent_session ON parent_session.id = parent.session_id
        JOIN projects parent_project ON parent_project.id = parent_session.project_id
        WHERE parent.source_branch = pr.target_branch
          AND parent.repo = pr.repo COLLATE NOCASE
          AND parent.host = pr.host
          AND pr.target_branch != ''
          AND pr.repo != ''
          AND parent.source_branch != parent.target_branch
          AND parent.head_from_fork = FALSE
          AND parent.head_is_default_branch = FALSE
          AND parent.url != pr.url
          AND parent.pr_state IN ('open', 'draft')
          AND parent_session.is_terminated = 0
          AND parent_project.archived_at IS NULL
        ORDER BY parent.updated_at DESC
        LIMIT 1
    ), '') AS TEXT) AS stack_parent,
    -- An open PR's head-commit checks by where they stand.
    CAST((
        SELECT json_object(
            'passed', COUNT(CASE WHEN pr_checks.status = 'passed' THEN 1 END),
            'failed', COUNT(CASE WHEN pr_checks.status = 'failed' THEN 1 END),
            'running', COUNT(CASE WHEN pr_checks.status IN ('unknown', 'queued', 'in_progress') THEN 1 END),
            'skipped', COUNT(CASE WHEN pr_checks.status = 'skipped' THEN 1 END),
            'cancelled', COUNT(CASE WHEN pr_checks.status = 'cancelled' THEN 1 END)
        )
        FROM pr_checks
        WHERE pr.pr_state = 'open'
          AND pr_checks.pr_url = pr.url
          AND (pr.head_sha = '' OR pr_checks.commit_hash = '' OR pr_checks.commit_hash = pr.head_sha COLLATE NOCASE)
    ) AS TEXT) AS head_checks
FROM pr
JOIN wanted_session ON wanted_session.session_id = pr.session_id
LEFT JOIN pr_reviews last_review ON last_review.pr_url = pr.url
    -- The newest review by provider submission time, so re-fetching a review
    -- does not move it.
    AND NOT EXISTS (
        SELECT 1
        FROM pr_reviews newer_review
        WHERE newer_review.pr_url = last_review.pr_url
          AND (
              newer_review.submitted_at > last_review.submitted_at
              OR (newer_review.submitted_at = last_review.submitted_at AND newer_review.review_id > last_review.review_id)
          )
    )
ORDER BY pr.session_id, pr.updated_at DESC;

-- name: ClaimPRForSession :exec
INSERT INTO pr (url, session_id, number, pr_state, review_decision, ci_state, mergeability, updated_at, state_changed_at, auto_inject_ci, auto_inject_conflicts)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?,
    COALESCE((SELECT s.auto_inject_ci FROM sessions AS s WHERE s.id = ?), TRUE),
    COALESCE((SELECT c.auto_inject_conflicts FROM sessions AS c WHERE c.id = ?), TRUE))
ON CONFLICT (url) DO UPDATE SET
    session_id = excluded.session_id,
    -- The PR follows its new owner's switches, not the previous owner's.
    auto_inject_ci = excluded.auto_inject_ci,
    auto_inject_conflicts = excluded.auto_inject_conflicts,
    state_changed_at = CASE
        WHEN pr.pr_state != excluded.pr_state THEN excluded.updated_at
        WHEN pr.state_changed_at IS NULL THEN excluded.state_changed_at
        ELSE pr.state_changed_at
    END,
    review_decision = excluded.review_decision,
    updated_at = excluded.updated_at;

-- name: GetPRClaimAndOwner :one
-- Returns the current owner of a PR URL plus whether that owner is
-- terminated. Used by the takeover guard inside the claim tx.
SELECT pr.session_id, sessions.is_terminated
FROM pr
JOIN sessions ON sessions.id = pr.session_id
WHERE pr.url = ?;
-- name: CountRecentPRReviewUse :one
-- Reviews an agent started do not count: they say nothing about what the user does.
SELECT COUNT(*) AS prs, COUNT(reviewed.pr_url) AS reviewed
FROM pr
JOIN sessions ON sessions.id = pr.session_id
LEFT JOIN (
    SELECT DISTINCT review_run.pr_url FROM review_run
    WHERE review_run.trigger_source IN ('manual', 'auto') AND review_run.created_at >= sqlc.arg(since)
) AS reviewed ON reviewed.pr_url = pr.url
WHERE sessions.kind = 'worker'
  AND pr.url != sqlc.arg(except_url)
  AND COALESCE(pr.created_at_provider, pr.updated_at) >= sqlc.arg(since);

-- name: RecordWorkerPRUsage :exec
-- While export is not allowed, every outcome observed (association, merge,
-- close) is consumed here, so a later opt-in never exports the off interval.
INSERT INTO usage_pr_measurement (pr_key, project_id, associated_reported, merged_reported, closed_reported)
SELECT CASE WHEN pr.provider_id <> '' AND pr.provider <> ''
        THEN pr.provider || ':' || pr.host || ':' || pr.provider_id
        ELSE pr.url END,
    sessions.project_id,
    CASE WHEN sqlc.arg(export_allowed) = 0 THEN 1 ELSE 0 END,
    CASE WHEN sqlc.arg(export_allowed) = 0 AND pr.pr_state = 'merged' THEN 1 ELSE 0 END,
    CASE WHEN sqlc.arg(export_allowed) = 0 AND pr.pr_state = 'closed' THEN 1 ELSE 0 END
FROM pr JOIN sessions ON sessions.id = pr.session_id
WHERE pr.url = sqlc.arg(pr_url) AND sessions.kind = 'worker' AND sessions.project_id IS NOT NULL
ON CONFLICT(pr_key) DO UPDATE SET
    associated_reported = CASE WHEN ?1 = 0 THEN 1 ELSE usage_pr_measurement.associated_reported END,
    merged_reported = CASE WHEN ?1 = 0 AND
        (SELECT pr_state FROM pr WHERE url = ?2) = 'merged'
        THEN 1 ELSE usage_pr_measurement.merged_reported END,
    closed_reported = CASE WHEN ?1 = 0 AND
        (SELECT pr_state FROM pr WHERE url = ?2) = 'closed'
        THEN 1 ELSE usage_pr_measurement.closed_reported END;

-- name: UpgradeWorkerPRUsageIdentity :exec
UPDATE OR IGNORE usage_pr_measurement
SET pr_key = (SELECT pr.provider || ':' || pr.host || ':' || pr.provider_id FROM pr WHERE pr.url = sqlc.arg(pr_url))
WHERE pr_key IN (
    SELECT alias_url FROM pr_url_alias WHERE canonical_url = sqlc.arg(pr_url)
    UNION SELECT sqlc.arg(pr_url)
)
AND EXISTS (SELECT 1 FROM pr WHERE pr.url = sqlc.arg(pr_url)
    AND pr.provider <> '' AND pr.provider_id <> '');

-- name: ListPRStateTimes :many
-- Which sessions own a PR in one state, and when each PR reached it, for the
-- session list's PR-state filter. Narrow on purpose: the filter runs over the
-- whole archive on every page, so it must not load the card facts.
SELECT session_id, state_changed_at, updated_at
FROM pr
WHERE pr_state = ?;
