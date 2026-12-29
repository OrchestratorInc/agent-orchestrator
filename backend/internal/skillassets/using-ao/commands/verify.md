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
  "url": "http://127.0.0.1:3000/",
  "test": "npm run test:e2e",
  "stop": "docker compose down -v"
}
```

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

## An app that already runs

`--url` skips `start` and `stop` and runs the same test against that address,
for example a preview of the branch on its own machine. Give your own test after
`--` when the repository has no recipe.

## The proof

In a Cloud session the report and the video are added to the session's
artifacts. After you open the pull request, also attach the video to it:
`gh pr edit <url> --attach '<path of video.mp4>#The change in use'`. Check
first that it shows no secret and no customer's data.

On a person's own computer the browser cannot record: the report then has the
steps and the test's output, and says there is no video.

## Several branches together

`--with` merges other branches into a throwaway checkout of this commit and
tests the result. Use it when parallel work is about to be merged. It changes
no branch. When two branches change the same lines it names the branch and the
files. The app must start from a fresh checkout, so `start` has to install what
it needs.
