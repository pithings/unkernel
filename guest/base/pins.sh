# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the base initramfs (build.sh), sourced. Static busybox:
# Alpine's busybox-static package (armv8-a, what kwemu runs), from its own
# Alpine release, independent of the Alpine distro image's.
BUSYBOX_ALPINE=3.24
BUSYBOX_STATIC_APK="busybox-static-1.37.0-r32.apk"
BUSYBOX_STATIC_URL="https://dl-cdn.alpinelinux.org/alpine/v$BUSYBOX_ALPINE/main/aarch64/$BUSYBOX_STATIC_APK"
BUSYBOX_STATIC_SHA256=677be92640c267bb276d96701dbda9c771fcfea7a08a8b7b43d3b2c67e520834
# RAF: standalone BusyBox applets from pkgforge-dev, wget with TLS support
BUSYBOX_AARCH_ARCHIVE="busybox-singlebin-aarch64-linux.tar.xz"
BUSYBOX_AARCH_URL="https://github.com/robang74/busybox-static/releases/download/1.38.0/$BUSYBOX_AARCH_ARCHIVE"
BUSYBOX_AARCH_SHA256=40fdc7c349b4e4091f7eb7d610054621e0f93744d7d18db01be1f4855ddee3ef
CA_BUNDLE_FILE="cacert.pem"
CA_BUNDLE_URL="https://curl.se/ca/cacert.pem"
CA_BUNDLE_SHA256=e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12
