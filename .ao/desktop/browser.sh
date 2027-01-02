#!/bin/sh
# The person's web browser on the test screen. The container has no user namespaces for Chromium's own sandbox.
exec chromium --no-sandbox --test-type --disable-gpu --no-first-run --no-default-browser-check --password-store=basic --disable-features=Translate \
  --user-data-dir=/home/desk/browser --remote-debugging-port=9223 --force-device-scale-factor="${AO_DESKTOP_SCALE:-1}" --window-size=860,600 "$@"
