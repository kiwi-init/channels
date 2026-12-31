#!/usr/bin/env bash
set -eu
printf throwaway | gnome-keyring-daemon --unlock --components=secrets > /dev/null
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.freedesktop.DBus.Properties.Set org.a11y.Status IsEnabled '<true>' > /dev/null
openbox > /dev/null 2>&1 &
export GTK_MODULES=gail:atk-bridge
exec "$@"
