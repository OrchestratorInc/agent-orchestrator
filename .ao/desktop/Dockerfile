# The real desktop app on a virtual screen: Node, Go, Xvfb, a small window manager, VNC, a keyring and a web browser.
FROM golang:1.27.5 AS go
FROM node:24-bookworm
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    gh xvfb openbox x11vnc novnc websockify xdotool socat dbus-x11 gnome-keyring libglib2.0-bin \
    libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libsecret-1-0 libnotify4 xdg-utils fonts-noto-core \
    chromium libnss3-tools >/dev/null \
  && rm -rf /var/lib/apt/lists/* && npm config -g set fund false audit false update-notifier false
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
# What the app opens in the person's browser, such as a sign-in page, opens on the same screen.
COPY browser.sh /usr/local/bin/desk-browser
RUN printf '[Desktop Entry]\nType=Application\nName=Browser\nExec=desk-browser %%U\nMimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;\n' > /usr/share/applications/desk-browser.desktop \
  && printf '[Default Applications]\nx-scheme-handler/http=desk-browser.desktop\nx-scheme-handler/https=desk-browser.desktop\ntext/html=desk-browser.desktop\n' > /etc/xdg/mimeapps.list
