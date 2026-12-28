-- name: UpsertPRCheck :exec
INSERT INTO pr_checks (pr_url, name, commit_hash, status, url, log_tail, created_at, conclusion, details)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (pr_url, name, commit_hash) DO UPDATE SET
    status = excluded.status,
    url = excluded.url,
    log_tail = excluded.log_tail,
    conclusion = excluded.conclusion,
    details = excluded.details;

-- name: ListChecksByPR :many
SELECT pr_url, name, commit_hash, status, url, log_tail, created_at, conclusion, details
FROM pr_checks WHERE pr_url = ? ORDER BY name, created_at;

-- name: CountHeadChecksByPRs :many
-- Checks of each PR's head commit by status, for a JSON array of PR urls.
SELECT pr_checks.pr_url, pr_checks.status, COUNT(*) AS total
FROM pr_checks
JOIN pr ON pr.url = pr_checks.pr_url
WHERE pr_checks.pr_url IN (SELECT CAST(j.value AS TEXT) FROM json_each(?) AS j)
  AND (pr.head_sha = '' OR pr_checks.commit_hash = '' OR pr_checks.commit_hash = pr.head_sha COLLATE NOCASE)
GROUP BY pr_checks.pr_url, pr_checks.status;
