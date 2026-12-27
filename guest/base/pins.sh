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
BUSYBOX_AARCH_ARCHIVE="busybox-aarch64-linux-musl-1.38.0.tar.gz"
BUSYBOX_AARCH_URL="https://github.com/robang74/busybox-zig/releases/download/1_38_0/$BUSYBOX_AARCH_ARCHIVE"
BUSYBOX_AARCH_SHA256=732adebb94c461dd572723b457a527e2f06b2588681b1221743d548717fde7ba
CA_BUNDLE_FILE="cacert.pem"
CA_BUNDLE_URL="https://curl.se/ca/cacert.pem"
CA_BUNDLE_SHA256=e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12
