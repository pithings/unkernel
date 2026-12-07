# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the base initramfs (build.sh), sourced. Static busybox:
# Alpine's busybox-static package (armv8-a, what kwemu runs), from its own
# Alpine release, independent of the Alpine distro image's.
BUSYBOX_ALPINE=3.24
BUSYBOX_STATIC_APK="busybox-static-1.37.0-r31.apk"
BUSYBOX_STATIC_URL="https://dl-cdn.alpinelinux.org/alpine/v$BUSYBOX_ALPINE/main/aarch64/$BUSYBOX_STATIC_APK"
BUSYBOX_STATIC_SHA256=965777e06b94bf11981d5f4ecdfcd577879f4b0dda544294d1dd3f72b217bc75
# RAF: standalone BusyBox applets from pkgforge-dev, wget with TLS support
BUSYBOX_WGET_ARCHIVE="busybox-aarch64-linux.tar.xz"
BUSYBOX_WGET_URL="https://github.com/pkgforge-dev/busybox-static/releases/download/1.38.0/busybox-aarch64-linux.tar.xz"
BUSYBOX_WGET_SHA256=073731479e894d78c44c5fd37d2fcb7915d36fb4c31b370d08b85ceed142453b
CA_BUNDLE_FILE="cacert.pem"
CA_BUNDLE_URL="https://curl.se/ca/cacert.pem"
CA_BUNDLE_SHA256=e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12
