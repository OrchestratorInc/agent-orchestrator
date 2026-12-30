# The real desktop app on a virtual screen: Node, Go, Xvfb, a small window manager, VNC and a keyring.
FROM golang:1.27.5 AS go
FROM node:24-bookworm
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    gh xvfb openbox x11vnc novnc websockify xdotool socat dbus-x11 gnome-keyring libglib2.0-bin \
    libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libsecret-1-0 libnotify4 xdg-utils fonts-noto-core >/dev/null \
  && rm -rf /var/lib/apt/lists/* && npm config -g set fund false audit false update-notifier false
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
