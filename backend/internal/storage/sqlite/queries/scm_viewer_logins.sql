-- name: RecordSCMViewerLogin :exec
INSERT INTO scm_viewer_logins (scope, login) VALUES (?, ?)
ON CONFLICT DO NOTHING;
