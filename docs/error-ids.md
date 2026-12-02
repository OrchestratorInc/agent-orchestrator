# Error IDs

The registry in [`contracts/errors/ids.json`](../contracts/errors/ids.json) is
the source of truth for every error ID: areas, places and causes. `npm run errid`
generates the Go and TypeScript constants from it. This page explains the
shared causes; read their numbers, names and meanings in the registry.

## Shared causes

Causes `01` to `19` are shared causes. A shared cause means the same
environmental failure in every area and every codebase: a cause ending in the
disk-full number is a full disk whether it happened while creating a worktree,
starting an agent or installing a tool, in Go or in TypeScript. Causes `20` to
`98` belong to each area. Cause `00` means nothing more specific matched.

Shared causes are permanent. They have no `status`, so they cannot be retired,
and the `codegen-drift` base check forbids removing or renaming one. Only the
one-line meaning can be sharpened. Add a new one only when it clearly belongs.

### Admission rules

A cause is shared only if all four hold. Anything else is an area cause.

1. **It is about the environment,** not AO's own logic: the OS, a child
   process, the network, or the user's account with an outside service.
2. **It happens in more than one area,** and in practice in more than one
   package or codebase.
3. **The user's fix is the same wherever it happens.** A full disk means "free
   space" in every area.
4. **Code can detect it from a typed error,** or from a fixed text pattern
   where the type has been lost (git output, a child process's stderr).

### When an error matches more than one cause

Use the first rule that applies:

1. **`Cancelled` and `Timeout` come first.** A deadline that ends an agent is
   the deadline's fault, whatever else failed.
2. **Then an area cause beats any other shared cause.** Git refusing because a
   branch exists is the area's `BranchExists`, not the shared `ExitedNonZero`.
3. **Among the other shared causes, take the first match in this order:**
   `Killed`, `DiskFull`, `ReadOnly`, `PermissionDenied`, `PathTooLong`,
   `BinaryMissing`, `DataCorrupt`, `Locked`, `InUse`, `AlreadyExists`,
   `NotFound`, `NotSignedIn`, `RateLimited`, `Network`, `ExitedNonZero`.
4. **Nothing matches:** cause `00`.

SQLite errors carry no errno, so `errid.SharedCause` reads their result code:
`FULL` is `DiskFull`, `READONLY` is `ReadOnly`, `PERM` and `AUTH` are
`PermissionDenied`, `CORRUPT` and `NOTADB` are `DataCorrupt`, `BUSY` and
`LOCKED` are `Locked`, and `CANTOPEN` is `NotFound`.

A stopped or timed-out operation often surfaces as a killed process or a
network error, so those come first. A missing program surfaces as `ENOENT`, so
`BinaryMissing` comes before `NotFound`. A child that exited with an error is
the least specific fact, so `ExitedNonZero` comes last.
