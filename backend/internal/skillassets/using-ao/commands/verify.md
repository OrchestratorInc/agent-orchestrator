# ao verify

Start the project's app, test it while the browser is recorded, stop it, and
keep a video and a one-page report as proof. It fails when the app does not
start or the test fails.

```bash
ao verify                                              # the recipe's own test
ao verify -- ./flow.sh                                 # your own steps for this change
ao verify --with feature/cart --with '#12'             # several branches or pull requests together
ao verify --with '#12' --with acme/shop-app#34         # with a change of another repository
ao verify --url http://127.0.0.1:41234/                # an app that already runs elsewhere
ao verify --on here                                    # on this computer, whatever is chosen
ao verify --base release-2                             # the pull request goes to another branch
ao verify --as-is                                      # this folder itself, without the newest main
ao verify --with-me -- ./approve.sh                    # a person does some of the steps
```

## What it tests

The change as it would land: a throwaway copy of this checkout, also what is not
committed, with the newest default branch of `origin` merged in. The same goes for a
folder of `--repo`. Your branches and files stay as they are. The report and the
bottom line of the video name the commits.

- **They conflict**: the run fails and names the files. Merge that branch into yours,
  then run again.
- **`--base <branch>`** when the pull request goes to another branch than the default
  one. A base branch chosen for the project is used by itself.
- **The copy lacks what Git ignores**, such as `.env` and installed packages, and
  submodules. So the recipe's `start` must work in a fresh clone.
- **`--as-is`** tests this folder itself, without the newest default branch. It is
  faster while you work on a fix; before you open the pull request, run without it.
- When `origin` cannot be reached, the run goes on without the newest branch and says so.

## Choose what to test

Nobody gives you a list. Read the change and decide:

- **Test** what it changes for a person, each way in which it can fail, and what else
  uses the code it touches. A change to stored data or to what two versions say to each
  other also has to work with what the last release left there.
- **Leave out** what the change cannot break, and what an automated test already proves.
- The app must start, whatever you test. `ao verify` checks that.
- The recipe's own test runs when you give no steps. Steps after `--` replace it: add a
  step of it only when your change could break that.
- **Say it in the pull request**, in two short lists: what you tested, and what you did
  not test and why. A reviewer then sees what is missing.

## Where it runs

It runs on the machine that the person chose for new agents in the app (Settings
> Remote hosts > New agents start on). When that is a remote host, `ao verify`
sends that copy there and brings the report,
the video and the logs back to this computer. The host needs no copy of the
project. `--on <machine>` and `--on here` choose for one run.

- A remote host first installs what it lacks: Docker with Compose, what the
  recipe `needs`, and the programs that record the video. That takes a few
  minutes, once. On a person's own computer, only `ao verify --install` installs
  anything, on Linux, after they agreed.
- A
  test script must be in the checkout and not ignored; it need not be committed.
- On every machine, the app and its test get only these of this shell's variables:
  `AO_VERIFY_...`, and those for Docker and a proxy. Do not put a secret in an
  `AO_VERIFY_...` one: the test's output is in the report.
- A run with `--url` stays on this computer. The folder of a `--repo` is sent too.
- **Exit code 77** means that nothing could be tested: Docker is not here and no
  remote host is chosen, or the chosen one is offline. It says which. That is no
  failed test. Outside Cloud sessions, the `test-suite-setup` skill beside this one
  sets up what is missing, and says when to ask the person first. When that is not
  possible, say in the pull request that the change was not tested and why, and go on.

## The recipe

`.ao/verify.json`, committed with the project, says how to start and test it. Notes for
writing your own steps can be beside it, in `.ao/verify.md`: read them first.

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

`"needs": ["docker", "python3"]` names the programs it uses. Leave Docker out
when `start`, `test` or `stop` calls `docker` itself: that is seen. Missing ones are
installed on a remote host, and elsewhere the run ends with exit code 77.

`start` may keep running or start the app in the background; when it ends with an
error during the test, the run fails. `stop` must end the app, and is checked.
`needs`, `test`, `stop`, `readyTimeoutSeconds` (300) and `testTimeoutSeconds`
(600) are optional.

### When the repository has no recipe

Write one before your first pull request there:

1. Find out how the app starts: the README, a compose file, the package scripts, CI.
2. Make `start` work in a fresh clone on another machine, without anything that only
   the person has. Use example settings, seed data and stand-ins for outside services.
   The file is committed: no key, no password, no person's data.
3. Let `test` be one quick check that the app starts and its main page works, or the
   project's own end-to-end test when that takes a few minutes at most.
4. Run `ao verify` until it passes, and commit the recipe with your change. Say in the
   pull request that it is new and what it starts.

Write none when there is no app to start, such as a library or documents, or when the app
cannot run without somebody's account. Say that in the pull request in one line. Do not
change the app only to make it testable, and use the recipe of another open pull request
when there is one.

## Show the change, not only a green test

After a change a person can see, write a short script of `ao browser` steps
that uses it as a person would, and pass it after `--`. The video is for people
who have not read the code, so present the change as in a demo: `ao verify say`
puts a subtitle under the picture for the steps that follow it.

```bash
#!/bin/sh
set -e
ao verify say "The shop now finds a product while you type"
ao verify say "Type \"blue shoes\": three results, no Enter needed"
ao browser fill "#search" "blue shoes"
ao browser wait --text "3 results"
ao verify cut                       # not worth watching: a second page load
ao browser open "$AO_VERIFY_URL"
ao verify say "A word that matches nothing offers the whole list"
ao browser fill "#search" "qqq"
ao browser wait --text "Show all products"
```

- Open with one line on what the change does for a person. Then one idea for
  each `say`, in the order a person meets it, and end on the result.
- Say it before the step it is about, in plain words, on one line where you can
  (about 60 characters): what to look at, not selectors, files or code. The
  subtitles have Latin, Greek and Cyrillic letters, no emoji.
- The picture stops until the subtitle is read and holds each result, so add no
  pauses for the viewer. Waiting is cut. `ao verify cut` leaves out what follows
  up to the next `say`: sign-ins, page loads, preparing data. What comes before
  the first `say` is left out too.
- To compare with the old behaviour, show it first and say "Before".
- `--size 960x540` makes everything larger when the change is small on the page;
  a phone page is `--size 390x844`. Do not change the page's size inside the
  test: that squeezes the picture.
- Watch it before you share it: look at `video.contact-sheet.png`, one picture
  for each subtitle. If someone who never read the pull request would not
  understand it, change the script and run it again.
- A failed test ends the video with "The test failed here.", without the picture
  when that part was left out. `recording.mp4` beside it is everything, also
  what you cut: do not attach it to a pull request.
- `AO_VERIFY_URL` is the app's address. Files the test puts in `AO_VERIFY_DIR`,
  such as a test runner's own videos, stay with the proof.
- End the script on a check that fails when the change is broken.
- Read the report before you say it works.
- Run it in the background when your shell tool has a short time limit. An
  interrupted run stops the app.

## A person does a step

Some steps are a person's in real use: a sign-in on another page, an approval.
Without anybody there the test does them, with a stand-in for the outside
service. With `--with-me` the person does them:

```bash
ao verify say "Orchestrator asks before anything runs"
ao verify ask "Approve the request" || ao browser click "#approve"
until ao browser wait --text "Approved"; do sleep 1; done
```

- `ao verify ask` says what to do and returns at once. The next line waits for
  the result, as long as the person needs: `--with-me` adds an hour to the test's
  time limit. Without it `ask` fails, so what follows `||` runs instead.
- `--with-me` opens the app in this session's Browser tab, also when it runs on
  another machine. Use it when the person wants to take part. Tell them first
  what they will be asked and to open the Browser tab, then run it in the
  background and pass on each `YOUR TURN` line.
- Two such runs of one session take turns: it has one Browser tab.
- The person has a browser of their own. The video shows the test's browser, so
  their clicks are in it only when the recipe's page is a shared screen, such as
  a desktop app's.
- Never ask for a real password or a real account of another service: the test
  is recorded. Use a stand-in or a test account.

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
request is merged or closed, beside any later `ao verify`. Leave it out when the
test ran on another machine. See
[preview.md](preview.md#show-a-pull-requests-version).

## The proof

In a Cloud session the report and the video are added to the session's
artifacts. After you open the pull request, also attach the video to it:
`gh pr edit <url> --attach '<path of video.mp4>#The change in use'`. Check
first that it shows no secret and no customer's data, and for a public
repository no name of a private repository or branch: the video names all that
were tested. GitHub takes it only from a person's connected account. When it
answers that attaching needs write access, do not try again: say in the pull
request that the video is in the session's artifacts.

When the run says that the change edits files of `.ao/`, say that in the pull
request too.

The video comes from the machine's browser service (`AO_AGENT_BROWSER_URL` is
set, as in Cloud sessions). Without one, a machine that has `agent-browser`,
Google Chrome and `ffmpeg` records too: each run gets a headless browser of its
own, closed at the end. The test's `ao browser` commands reach it, in the forms
of [browser-remote.md](browser-remote.md). On any other machine the report has
the steps and the test's output, and says why there is no video. There `ao browser`
drives the session's Browser tab, which takes no CSS selectors: set up the programs
above with the `test-suite-setup` skill first.

## Several branches together

`--with` merges other branches or pull requests (`'#12'`, quoted, or its
address) into a throwaway checkout of this commit and tests the result. Use it
when parallel work is about to be merged. It changes no branch, and the report names
the commit of each. Origin's version of a branch is taken; one that is only here
is used too, and the report says so. When two branches change the same lines it
names the branch and the files. The app must start from a fresh checkout, so `start` has to install what
it needs.

The code of a pull request runs with this machine's sign-ins, files and Docker, so test
somebody else's fork only when the person asked for that pull request. Then add `--trust '#12'`
to `--with '#12'`; without it the run ends with exit code 77. The same rule holds for a
pull request that you checked out in this folder: `ao verify` does not see whose code that is.

## An app in more than one repository

A server and its client can live apart and still be tested as one. Name the
other repositories in the recipe, on the same host as this one:

```json
"repos": { "app": "acme/shop-app" }
```

Every run then has a throwaway checkout of each, its newest default branch, and
`start`, `test` and `stop` get the path in `AO_VERIFY_REPO_APP`. `--with
acme/shop-app#34` merges that repository's pull request into it, and
`acme/shop-app@feature/cart` a branch. This checkout stays as it is when no
`--with` is its own. To test a folder as it is, also what is not committed, use
`--repo app=../shop-app`. The report names every repository's commit and what was
merged. The first run clones the repository; the next ones only fetch what is new.
