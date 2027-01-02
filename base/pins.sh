# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the base initramfs (build.sh), sourced. Static busybox:
# Alpine's busybox-static package (armv8-a, what kwemu runs), from its own
# Alpine release, independent of the Alpine distro image's.
BUSYBOX_ALPINE=3.25
BUSYBOX_STATIC_APK="busybox-static-1.38.0-r13.apk"
BUSYBOX_STATIC_URL="https://dl-cdn.alpinelinux.org/alpine/v$BUSYBOX_ALPINE/main/aarch64/$BUSYBOX_STATIC_APK"
BUSYBOX_STATIC_SHA256=7b67f19e3bda637873475a1e7073c6f5e380ec34e12065865c58b9e308afdbcb
