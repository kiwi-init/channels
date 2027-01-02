FROM ubuntu:26.04
RUN apt-get update -q \
  && apt-get install -y --no-install-recommends \
    kwallet6 libkf6wallet-data libqca-qt6-plugins qt6-qpa-plugins \
    gnome-keyring gcr libsecret-tools \
    dbus dbus-x11 xvfb openbox xdotool imagemagick procps \
    libnss3 libgtk-3-0t64 libgbm1 libasound2t64 ca-certificates \
  && rm -rf /var/lib/apt/lists/*
USER ubuntu
