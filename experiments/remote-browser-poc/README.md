# Shared remote browser experiment

These launchers run a Chromium profile that AO workers and a human viewer can control together. Everyone with the browser token can access its tabs and signed-in sites. Use a dedicated profile for this experiment.

Run the commands below from `experiments/remote-browser-poc`. The launchers build `rbhost` from the last publicly available AO Cloud source, identified by commit and archive checksum in `rbhost-source.json`. The Windows build applies the process and browser startup changes in `windows/`. Both launchers use AO's pinned `agent-browser` binary.

## Linux containers

With a Linux Docker engine, Go, Node.js, Bash, curl, tar and OpenSSL installed:

```bash
./linux/up.sh
export RB_URL=http://127.0.0.1:8080
export RB_TOKEN="$(cat /tmp/rbpoc-token)"
./linux/browser get title
```

`PORT` and `NAME` override the port and container name. The launcher can also share a containerized AO daemon's network namespace through `NETNS`. The default profile volume is `rbpoc-profile`.

## Windows containers

Use a local Windows x64 Docker Engine compatible with the Windows Server 2022 container image, PowerShell 7.4 or later, Go 1.27.1 or later, Git, tar and Node.js. In PowerShell, generate a browser token once and keep it in your secret store for future starts. Start the launcher with that token in the environment.

```powershell
$env:RB_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
./windows/up.ps1
```

The launcher downloads Chrome for Testing on the Windows host, caches the archive in `windows/dist`, and verifies its pinned SHA-256 before extracting it for Docker. To reuse an existing copy across checkouts, pass `-ChromeArchive <path-to-chrome-win64.zip>`. Once the base image is available locally, the Docker build uses only staged files.

Supply the same token to AO and to any shell running `./windows/browser.ps1 get title`. Keep the launcher running while using the browser. It listens on Windows loopback. For each viewer or agent connection, the launcher uses the local Docker engine to run a fixed relay program inside the browser container. The browser service listens on container loopback, and the container uses its NAT network for outbound browsing. Ctrl+C stops the launcher and container. Start the launcher again with the same `-Name` (default `rbpoc`) and browser token to resume the same container with its signed-in profile. A normal start skips the image build. `-Port` selects the host loopback port and can change between runs.

The Windows launcher creates a local Docker volume named `<Name>-profile` and labels it for that instance. On first use, a temporary offline container creates a private directory in the empty volume and grants `ContainerUser` access. The browser always runs as `ContainerUser`. If an older or unrelated volume already uses the name, choose a different `-Name` to keep the existing data.

To upgrade the browser image, stop the launcher with Ctrl+C and update your checkout. Remove the stopped container by name, then run the launcher again. For the default name, run the following commands.

```powershell
docker rm rbpoc
./windows/up.ps1
```

This keeps the named profile volume and builds a new container. Expect to sign in to sites again after replacement. Use the same procedure to rotate `RB_TOKEN` or change `RB_LANG`, `RB_TZ`, `RB_SCHEME` or `RB_CHROME_LOG`. Update the token in AO when rotating it.

## Windows without Docker

Use Windows x64, PowerShell 7.4 or later, Go 1.27.1 or later, Git, tar and Node.js. Prepare the pinned binaries once, then run the browser as a standard Windows user.

```powershell
./windows/Prepare-Host.ps1
$env:RB_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
./windows/up-host.ps1
```

Preparation verifies the same pinned downloads as the container setup and grants Chrome's sandbox read and execute access to its own binaries. Keep the launcher running while using the browser. The AO connection listens on `127.0.0.1:8080` by default and the Chromium control port listens on `127.0.0.1:9222`. Use `-Port` and `-CdpPort` to select two different free ports. Chromium does not authenticate its control port. Use a trusted host and keep both ports on loopback.

The profile persists in `$env:LOCALAPPDATA\AO\remote-browser-poc`. Use `-DataDir` for a different directory. Keep that directory accessible only to the browser's Windows account and run each restart under the same account so Chromium can reuse its saved sign-in. A launcher can read the token from a private file supplied with `-TokenFile`. Give AO the same token. To update the browser binaries, stop the launcher, update the checkout, and rerun `Prepare-Host.ps1` before starting it again.

## Connect AO

Set `AO_AGENT_BROWSER_URL` to the launcher's loopback HTTP URL and `AO_AGENT_BROWSER_TOKEN` to its token in the environment of the self-hosted AO daemon. Restart that daemon to pick up the settings. An AO worker can then run `ao browser snapshot` against the profile shown in the remote Browser panel.

To exercise a disposable profile, set `RB_TOKEN` and run `node smoke.mjs` with Node.js 22.4 or later. Set `RB_URL` when using a port other than 8080. The test opens a synthetic page, clicks its button, reads its title, and receives a Chromium frame through the viewer WebSocket.
