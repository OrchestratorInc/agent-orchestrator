# ao verify

Start the project's app, test it while the browser is recorded, stop it, and
keep a video and a one-page report as proof. It fails when the app does not
start or the test fails.

```bash
ao verify                                              # the recipe's own test
ao verify -- ./flow.sh                                 # your own steps for this change
ao verify --with feature/cart --with feature/search    # several branches together
ao verify --url http://127.0.0.1:41234/                # an app that already runs elsewhere
```

## The recipe

`.ao/verify.json`, committed with the project, says how to start and test it:

```json
{
  "version": 1,
  "start": "docker compose up --build",
  "url": "http://127.0.0.1:${AO_VERIFY_PORT}/",
  "test": "npm run test:e2e",
  "stop": "docker compose down -v"
}
```

Each run gets a free port in `AO_VERIFY_PORT`, so the app must listen on it. In
`compose.yaml`: `"127.0.0.1:${AO_VERIFY_PORT:-3000}:3000"`. Without Docker, for
example: `npm run dev -- --port $AO_VERIFY_PORT`.

Keep every port to the machine, also a database's: `"5432:5432"` without
`127.0.0.1:` lets other computers in, past the machine's firewall. `ao verify`
warns of such a port, and `ao preview start` does not keep the app running.

`start` may keep running or start the app in the background. `test`, `stop`,
`readyTimeoutSeconds` (300) and `testTimeoutSeconds` (600) are optional. When
the repository has no recipe and you worked out how to run the app, offer to
add one; do not add it unasked.

## Show the change, not only a green test

After a change a person can see, write a short script of `ao browser` steps
that uses it as a person would, and pass it after `--`:

```bash
#!/bin/sh
set -e
ao browser fill "#search" "blue shoes"
ao browser click "#go"
ao browser wait --text "3 results"
ao browser get text "#total"
```

- `AO_VERIFY_URL` is the app's address. Files the test puts in `AO_VERIFY_DIR`,
  such as a test runner's own videos, stay with the proof.
- End the script on a check that fails when the change is broken.
- Read the report before you say it works. A video of a page that never changed
  proves nothing.
- Run it in the background when your shell tool has a short time limit. An
  interrupted run stops the app.

## Several runs on one machine

Sessions on the same machine can test at the same time:

- Publish only the app's own port and set no `container_name`: a fixed port or
  name still clashes. The app reaches its database over the Compose network.
- `COMPOSE_PROJECT_NAME` is set for each checkout, so a run never touches
  another run's containers and volumes, or the person's own copy of the app. Use
  `docker compose exec db`, not a container's full name.
- Runs take turns when the recipe has a fixed port, when they are in the same
  checkout, and while they record in a browser that a remote host's sessions
  share. A run that waits says what it waits for. Let it wait.

## An app that already runs

`--url` skips `start` and `stop` and runs the same test against that address,
for example a preview of the branch on its own machine. Give your own test after
`--` when the repository has no recipe.

## Keep the app running for the pull request

`ao verify` stops the app when it is done. After the pull request is open, run
`ao preview start`: it keeps the app running from the same recipe until the pull
request is merged or closed, beside any later `ao verify`. See
[preview.md](preview.md#show-a-pull-requests-version).

## The proof

In a Cloud session the report and the video are added to the session's
artifacts. After you open the pull request, also attach the video to it:
`gh pr edit <url> --attach '<path of video.mp4>#The change in use'`. Check
first that it shows no secret and no customer's data.
GitHub takes it only from a person's connected account. When it answers that
attaching needs write access, do not try again: say in the pull request that
the video is in the session's artifacts.

The video comes from the machine's browser service (`AO_AGENT_BROWSER_URL` is
set, as in Cloud sessions). Without one, a machine that has `agent-browser`,
Google Chrome and `ffmpeg` records too: each run gets a headless browser of its
own, closed at the end. The test's `ao browser` commands reach it, in the forms
of [browser-remote.md](browser-remote.md). On any other machine the report has
the steps and the test's output, and says why there is no video.

## Several branches together

`--with` merges other branches into a throwaway checkout of this commit and
tests the result. Use it when parallel work is about to be merged. It changes
no branch. When two branches change the same lines it names the branch and the
files. The app must start from a fresh checkout, so `start` has to install what
it needs.
