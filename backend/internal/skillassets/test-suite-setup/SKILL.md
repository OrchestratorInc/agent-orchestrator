---
name: test-suite-setup
description: Set up what `ao verify` needs and this project or computer lacks - Docker, a browser that records, a remote machine for tests, the sign-ins and the project's .ao/verify.json. Use it when `ao verify` ends with exit code 77 or makes no video, or when the person asks to set up testing.
---

# Set up testing with `ao verify`

Check each part below, set up what is missing, and end with a test that runs. Leave
what is there as it is: do not update it, and do not install a second Docker.

## Who has to agree

- **The person's own computer:** say in one message what is missing, what you would
  install and how, and wait for one yes. When the person asked you to set up testing,
  that is the yes. Without an answer, or after a no, go on with your task and say in
  the pull request that the change was not tested and why.
- **A remote host:** install what is missing. `ao verify` does that by itself there.
- **A refusal is final.** When an administrator's password, a company's rules or a
  security program stops an installation, do not look for a way around it. Offer a
  remote machine.
- Never type a password or a code for the person, and never ask for one in the chat.

A Cloud session needs none of this: go to step 4.

## 1. Where tests run

`ao verify` runs on the machine chosen in **Settings > Remote hosts > New agents start
on**, and says `Testing on <machine>` when that is another one. Then skip step 2.

## 2. This computer

```bash
docker info --format '{{.ServerVersion}}' && docker compose version --short
command -v agent-browser ffmpeg
```

Docker is needed when the project's commands use it. The other two give each test a
browser of its own and a video. The Browser tab of the session cannot record, and takes
no CSS selectors, so a script of `ao browser` steps needs them too.

- **Docker is installed but does not answer:** start it (`open -a Docker`,
  `colima start` or `sudo systemctl start docker`).
- **Linux:** run `ao verify --install` in the project. It installs what the test lacks,
  with Ubuntu's, Debian's, Fedora's or Amazon Linux's own tools, and then tests. It needs
  `sudo` without a password. Otherwise ask the person to run
  `sudo true && ao verify --install` in their own terminal. It adds them to the `docker`
  group, which equals root on that computer: say so when you ask.
- **macOS with Homebrew:** Colima runs Docker without Docker Desktop, whose license
  larger companies have to pay for.

  ```bash
  brew install colima docker docker-compose
  colima start --cpu 4 --memory 8
  brew install agent-browser ffmpeg
  agent-browser install                # downloads its own Chrome
  ```

  Compose is a plugin there. Add
  `"cliPluginsExtraDirs": ["<brew --prefix>/lib/docker/cli-plugins"]` to
  `~/.docker/config.json`, and keep everything else in that file.
- **Anything else:** install nothing. Offer a remote machine, or the person installs
  Docker from its own site.

## 3. A remote machine

When the person names a Linux machine, or this computer cannot run the tests:

```bash
ao remote setup USER@HOST            # -i <path of the key file> when ssh needs one
```

Before you start, tell the person what this means: all sessions, tests and projects on
that machine share one user. Whatever runs there, also the code of a pull request under
test, can use its GitHub and agent sign-ins and, through Docker, the whole machine. So
they test only code there that they trust, use another machine for work that has to stay
apart, and keep passwords and keys of live systems off it.

Run it in the background and pass on each link with its code: the person approves the
Orchestrator and the GitHub sign-in in a browser. Without a terminal it prints them and
exits 10; run it again once they are approved. It installs Docker, the browser that
records and Orchestrator, adds the project and copies the settings. At its end, do what
it lists under "Left for you" as far as you can, and pass on the rest.

Then the person chooses the machine in **Settings > Remote hosts > New agents start on**.
A coding agent has to be signed in there only when agents should live on that machine:
**Settings > Agents**, then select the machine. Tests need no agent there.

## 4. GitHub

`gh auth status` must show an account before you can open the pull request and attach the
video. Otherwise the person signs in: `gh auth login --web`, then `gh auth setup-git`.

## 5. The project

Without `.ao/verify.json`, write it as `commands/verify.md` of the using-ao skill says
under "When the repository has no recipe".

## 6. Prove it

Run `ao verify`. Then tell the person in one short list what was there, what you
installed, and what is left for them.
