#!/bin/bash
# Runs in the container. Installs and builds what changed, then starts the app and shows its screen on port 6080.
set -eu
OWNER=$(stat -c %u:%g /src)
if [ "$(id -u)" = 0 ] && [ "${OWNER%%:*}" != 0 ]; then
  mkdir -p /cache /home/desk; chown "$OWNER" /cache /home/desk /src/frontend/node_modules /src/packages/product-ui/node_modules
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
  exec setpriv --reuid "${OWNER%%:*}" --regid "${OWNER##*:}" --clear-groups bash "$0"
fi
export HOME=/home/desk; mkdir -p "$HOME"
step() { echo "[desktop] $(date +%T) $*"; }
export npm_config_cache=/cache/npm GOPATH=/cache/go GOCACHE=/cache/go-build AO_BUILD_CACHE_DIR=/cache/ao-build electron_config_cache=/cache/electron
# A checkout made by `ao verify` has no usable .git here; the build cache wants one to list source files.
export GIT_DIR=/tmp/git GIT_WORK_TREE=/src
git init -q; git -C /src add -A

# One run at a time installs packages that several share.
exec 9>/cache/install.lock; flock 9
for pkg in packages/product-ui frontend; do
  key=$(sha256sum "/src/$pkg/package-lock.json" | cut -d' ' -f1); mark="/src/$pkg/node_modules/.desktop-lock"
  if [ "$(cat "$mark" 2>/dev/null)" != "$key" ]; then step "npm ci in $pkg"; (cd "/src/$pkg" && npm ci --loglevel=error); echo "$key" > "$mark"; fi
done
cd /src/frontend
[ -x node_modules/electron/dist/electron ] || { step "download Electron"; node node_modules/electron/install.js; }
# Vite's cache belongs to one version of the code, so it stays in this container.
mkdir -p /tmp/vite; ln -sfn /tmp/vite node_modules/.vite
exec 9>&-
step "build the daemon and helpers"; node scripts/dev-prepare.mjs
# The app works on the repositories a person adds, not on this one.
unset GIT_DIR GIT_WORK_TREE

step "screen"
export DISPLAY=:9
Xvfb :9 -screen 0 "${AO_DESKTOP_SCREEN}x24" -nolisten tcp >/tmp/xvfb.log 2>&1 &
until xdotool getdisplaygeometry >/dev/null 2>&1; do sleep 0.2; done
mkdir -p ~/.config/openbox
echo '<openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application class="*" type="normal"><decor>no</decor><maximized>yes</maximized></application><application class="Chromium*" type="normal"><decor>yes</decor><maximized>no</maximized><position force="yes"><x>-24</x><y>40</y></position></application></applications></openbox_config>' > ~/.config/openbox/rc.xml
eval "$(dbus-launch --sh-syntax)"; export DBUS_SESSION_BUS_ADDRESS XDG_CURRENT_DESKTOP=GNOME
printf '\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null
openbox >/tmp/openbox.log 2>&1 &
x11vnc -display :9 -localhost -rfbport 5900 -forever -shared -nopw -noxdamage -quiet >/tmp/vnc.log 2>&1 &

# A server with a certificate of its own names its authority's file, for the browser. The app gets it in NODE_EXTRA_CA_CERTS.
if [ -n "${AO_DESKTOP_CA:-}" ]; then
  mkdir -p ~/.pki/nssdb; certutil -d "sql:$HOME/.pki/nssdb" -N --empty-password
  certutil -d "sql:$HOME/.pki/nssdb" -A -t C,, -n test -i "$AO_DESKTOP_CA"
fi

export AO_TELEMETRY_RENDERER=off AO_TELEMETRY_EVENTS=off AO_TELEMETRY_REMOTE=off
# Skips the first-run tour.
export AO_DEV_SKIP_INTRO=1
# A development build reads Wrapped from the installed app's data, which a new home doesn't have.
export AO_WRAPPED_DB=$HOME/.ao/dev/data/ao.db
# The app signs in with an email and a password only when its Cloud is at 127.0.0.1.
for forward in ${AO_DESKTOP_FORWARD:-}; do socat "TCP-LISTEN:${forward%%=*},bind=127.0.0.1,fork,reuseaddr" "TCP:${forward#*=}" & done
settings=${AO_DESKTOP_SETTINGS:-}; unset AO_DESKTOP_SETTINGS
env > /tmp/desk.env
desk() { node /src/.ao/desktop/desk.mjs "$@"; }
step "start the app"; desk start

# A project to work with. Nobody's real one is in the video.
mkdir -p ~/sample-shop; cd ~/sample-shop
echo '# Sample shop' > README.md
echo '<!doctype html><title>Sample shop</title><h1>Sample shop</h1><ul id="cart"></ul><script src="cart.js"></script>' > index.html
printf '%s\n' 'const prices = [12, 30];' 'const total = (items) => items.reduce((sum, item) => sum + item, 0);' 'document.querySelector("#cart").innerHTML = `<li>Total: ${total(prices)}</li>`;' > cart.js
git init -q -b main; git add -A; git -c user.name=Sample -c user.email=sample@localhost commit -q -m "Sample shop"
ao() { AO_RUN_FILE=$HOME/.ao/dev/running.json /src/frontend/daemon/ao "$@"; }
ao project add --path "$PWD" --name "Sample shop" --default-branch main >/dev/null
if [ -n "$settings" ]; then
  step "copy the settings of this computer's Orchestrator"
  printf '%s' "$settings" | AO_TEST_SUITE=1 ao config import - || step "not all settings were copied"
fi
desk reload
mkdir -p /tmp/page; cp /src/.ao/desktop/screen.html /tmp/page/index.html; ln -sfn /usr/share/novnc/core /tmp/page/core; ln -sfn /usr/share/novnc/vendor /tmp/page/vendor
step "ready"
exec websockify --web /tmp/page 6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1
