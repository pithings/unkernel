# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the Alpine image (build.sh), sourced: the aarch64
# minirootfs, and the packages the build adds (ALPINE_APKS: "FILE SHA256"
# per line, from main of the same release: doas, and doas-sudo-shim, its
# `sudo` command). ALPINE_TARBALL=file overrides the download.
ALPINE_VERSION=3.25.1
ALPINE_TARBALL_NAME="alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz"
ALPINE_URL="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/releases/aarch64/$ALPINE_TARBALL_NAME"
ALPINE_SHA256=ec3045bc27d4fdb0a6f4405f7f8a71058477832225c03f853f062e949d442964
ALPINE_APKS_URL="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/main/aarch64"
ALPINE_APKS="
doas-6.8.2-r8.apk 795c25d595ff2eb8b1deda42eea0a58660fe3e2c0f7bf8b56587060ae4e44805
doas-sudo-shim-0.2.0-r0.apk 5005ffa7c146e53e70388dfa69f8b029ec76c6ed10aba73a4ef7d15ad6066ea2
"
