# Recorded scans

`<scan>-<what it shows>.json` holds what a scan is run with and what GitHub answers; the `.golden` file beside it holds the report, as text and as JSON.

```json
{
 "scan": "prs",
 "now": "2026-03-02T09:00:00Z",
 "login": "ada",
 "repos": [{"name": "web", "gitHub": "acme/web"}],
 "answers": [
  {"on": "ScanRepos", "owner": "acme", "with": "name: \"web\"", "body": {"data": {}}},
  {"on": "GET /repos/acme/web/branches?per_page=100", "status": 403, "headers": {"X-RateLimit-Remaining": "0"}, "body": {}}
 ]
}
```

`on` is the name of a GraphQL query, or the method, path and query of a REST request. For a query, `owner` is the owner it is run for and `with` is text it must have. Without a `login`, the scan first asks `GET /user`; with an `app` instead, the login of AO's GitHub App, nobody has linked an account. Each answer is given once, in order, and every one must be asked for. With an `inbox`, steps as in the cases under `inbox`, the scan is recorded after them, as `--record` does. Use made-up owners, repositories and people.
