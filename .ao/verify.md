# Testing this app with `ao verify`

`ao verify` starts the real desktop app in Docker from your change and the newest `main` (`.ao/verify.json`, helpers for your own steps in `.ao/desktop/desk.py`). You decide what to test. When the change touches Cloud and you can read the control plane repository (`OrchestratorInc/ao-control-plane`), also run `ao verify --repo app=<this checkout>` from a clone of it: the app then signs in to a control plane of its own and starts Cloud sessions there, with a test account. Without that access, say in the pull request that the Cloud part was not tested.
