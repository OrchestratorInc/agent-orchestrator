# Live check results, 067d8ce871

`desktop UI` = read from the rendered Electron window. `live daemon` = HTTP reply from the daemon that app started. `disk` = the saved push-devices.json.

## Launch 1: refresh, legacy compatibility, rejected updates

| Layer | Check | Result |
|---|---|---|
| desktop UI | seeded roster shows 5 devices | pass |
| disk | legacy row without install ID got a synthesized legacy- ID | pass |
| disk | old muted/removed keys dropped on migration, mode 0600 | pass |
| live daemon | new registration accepted | pass |
| desktop UI | new device appears without reload | pass |
| live daemon | token refresh replaces token, keeps one row and createdAt | pass |
| desktop UI | refreshed device stays one row and shows its new name | pass |
| live daemon | tokenless announce keeps the working token | pass |
| live daemon | old app without install ID refreshes by token, no duplicate | pass |
| live daemon | upgraded app announces real ID first (second row) | pass |
| live daemon | then registers its token: rows merge, pairing date kept | pass |
| desktop UI | merged phone shows once, legacy row gone | pass |
| live daemon | unchanged oversized legacy row refreshes | pass |
| live daemon | reject changed oversized name -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | changed oversized name: file bytes and mtime unchanged | pass |
| live daemon | reject rotated oversized token -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | rotated oversized token: file bytes and mtime unchanged | pass |
| live daemon | reject merge oversized token into a device that has its own token -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | merge oversized token into a device that has its own token: file bytes and mtime unchanged | pass |
| live daemon | reject merge oversized token into an announced, tokenless device -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | merge oversized token into an announced, tokenless device: file bytes and mtime unchanged | pass |
| live daemon | oversized legacy row can rotate to a normal token | pass |
| live daemon | reject malformed token -> 400 INVALID_PUSH_TOKEN | pass |
| disk | malformed token: file bytes and mtime unchanged | pass |
| live daemon | reject invalid JSON -> 400 INVALID_JSON | pass |
| disk | invalid JSON: file bytes and mtime unchanged | pass |
| live daemon | reject trailing data after JSON -> 400 INVALID_JSON | pass |
| disk | trailing data after JSON: file bytes and mtime unchanged | pass |
| live daemon | reject no identity -> 400 MISSING_DEVICE_IDENTITY | pass |
| disk | no identity: file bytes and mtime unchanged | pass |
| live daemon | reject platform 33 bytes -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | platform 33 bytes: file bytes and mtime unchanged | pass |
| live daemon | reject device name 257 bytes -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | device name 257 bytes: file bytes and mtime unchanged | pass |
| live daemon | reject device name 129 x 2-byte chars -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | device name 129 x 2-byte chars: file bytes and mtime unchanged | pass |
| live daemon | reject host name 257 bytes -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | host name 257 bytes: file bytes and mtime unchanged | pass |
| live daemon | reject install ID 257 bytes -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | install ID 257 bytes: file bytes and mtime unchanged | pass |
| live daemon | reject token 513 bytes -> 400 PUSH_FIELD_TOO_LONG | pass |
| disk | token 513 bytes: file bytes and mtime unchanged | pass |
| live daemon | reject body 4097 bytes -> 413 PUSH_BODY_TOO_LARGE | pass |
| disk | body 4097 bytes: file bytes and mtime unchanged | pass |
| desktop UI | roster unchanged after the rejected updates (one full poll later) | pass |
| live daemon | body of exactly 4096 bytes accepted | pass |

## Launch 2: same data after restart, Remove and Undo

| Layer | Check | Result |
|---|---|---|
| desktop UI | same devices shown after full app restart | pass |
| disk | file byte-identical across restart | pass |
| live daemon | roster API identical across restart | pass |
| live daemon | token refresh works after restart | pass |
| desktop UI | Undo keeps the device | pass |
| desktop UI | Remove button deletes the device | pass |

## Launch 3: 62 seeded devices, 64-device limit

| Layer | Check | Result |
|---|---|---|
| desktop UI | 62 seeded devices listed | pass |
| live daemon | 63rd device accepted | pass |
| live daemon | 64th device accepted | pass |
| desktop UI | window shows 64 devices at capacity | pass |
| live daemon | reject 65th device -> 409 PUSH_REGISTRY_FULL | pass |
| disk | 65th device: file bytes and mtime unchanged | pass |
| live daemon | reject 65th, old app without install ID -> 409 PUSH_REGISTRY_FULL | pass |
| disk | 65th, old app without install ID: file bytes and mtime unchanged | pass |
| desktop UI | rejected 65th device never appears | pass |
| live daemon | token refresh at capacity | pass |
| live daemon | re-key by token at capacity | pass |
| live daemon | merge at capacity frees a slot | pass |
| live daemon | freed slot accepts a new device | pass |
| desktop UI | window follows merge and new device | pass |
| live daemon | slot freed by the Remove button accepts a device | pass |
| desktop UI | replacement device appears at capacity | pass |

## Launch 4: full roster after restart

| Layer | Check | Result |
|---|---|---|
| desktop UI | full roster of 64 survives app restart | pass |
| disk | file byte-identical across restart | pass |
| live daemon | reject new device still refused after restart -> 409 PUSH_REGISTRY_FULL | pass |
| disk | new device still refused after restart: file bytes and mtime unchanged | pass |

## Launch 5: existing file with 66 devices

| Layer | Check | Result |
|---|---|---|
| desktop UI | existing 66-device file loads in full, nothing evicted | pass |
| live daemon | reject new device while over the limit -> 409 PUSH_REGISTRY_FULL | pass |
| disk | new device while over the limit: file bytes and mtime unchanged | pass |
| live daemon | refresh works while over the limit | pass |
| live daemon | oversized legacy row refreshes while over the limit | pass |
| live daemon | same row refreshed by token only (no install ID) | pass |
| live daemon | oversized-token row re-keys to a brand-new install ID | pass |
